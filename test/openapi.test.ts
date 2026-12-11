import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { routes } from '../src/api.ts';
import type { Connection } from '../src/store.ts';
import { startApi } from './client.ts';

type Reference = { $ref: string };
type PathParameter = { name: string; in: string; required: boolean; schema: { format: string } };
type ResponseDescription = { content?: Record<string, { schema: unknown }>; headers?: Record<string, Reference> };
type Operation = {
  operationId: string;
  security?: Array<Record<string, string[]>>;
  requestBody?: { content: { 'application/json': { schema: Reference } } };
  responses: Record<string, ResponseDescription | Reference>;
};
type StringSchema = { type: 'string'; minLength?: number; maxLength?: number; pattern?: string };

const spec = JSON.parse(await readFile(new URL('../openapi.json', import.meta.url), 'utf8')) as {
  openapi: string;
  security: Array<Record<string, string[]>>;
  paths: Record<string, { parameters?: Reference[] } & Partial<Record<'get' | 'post' | 'patch' | 'delete', Operation>>>;
  components: { securitySchemes: Record<string, { type: string; scheme: string }> };
};

function resolve<T>({ $ref }: Reference) {
  assert.match($ref, /^#\//);
  let value: unknown = spec;
  for (const key of $ref.slice(2).split('/')) {
    assert.ok(value && typeof value === 'object' && Object.hasOwn(value, key), `Unresolved reference ${$ref}`);
    value = (value as Record<string, unknown>)[key];
  }
  return value as T;
}

test('OpenAPI documents every implemented operation and its authentication boundary', async (t) => {
  assert.match(spec.openapi, /^3\.1\./);
  assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
  assert.equal(spec.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(spec.components.securitySchemes.bearerAuth.scheme, 'bearer');

  function checkReferences(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    if ('$ref' in value) {
      assert.equal(typeof value.$ref, 'string');
      resolve(value as Reference);
    }
    for (const child of Object.values(value)) checkReferences(child);
  }
  checkReferences(spec);

  const documented = Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.keys(item).filter((key) => key !== 'parameters').map((method) => `${method.toUpperCase()} ${path}`)
  );
  assert.deepEqual(documented.sort(), routes.map(([, method, path]) => `${method} /v1${path}`).sort());

  const api = await startApi({
    async connect() { throw new Error('These requests must finish before querying the database'); },
  });
  t.after(api.close);

  for (const [operationId, method, template] of routes) {
    const path = `/v1${template}`;
    const item = spec.paths[path];
    const operation = item[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'];
    assert.ok(operation);
    assert.equal(operation.operationId, operationId);

    const parameters = item.parameters?.map(resolve<PathParameter>) ?? [];
    assert.deepEqual(parameters.map(({ name }) => name).sort(),
      [...template.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort());
    for (const parameter of parameters) {
      assert.equal(parameter.in, 'path');
      assert.equal(parameter.required, true);
      assert.equal(parameter.schema.format, 'uuid');
    }

    const isAuth = template.startsWith('/auth/');
    const isPublic = isAuth || operationId === 'stripeWebhook';
    assert.deepEqual(operation.security ?? spec.security, isPublic ? [] : spec.security);
    if (isAuth) {
      const limited = operation.responses['429'];
      assert.ok(limited && '$ref' in limited);
      const { content, headers } = resolve<ResponseDescription>(limited);
      assert.deepEqual(content?.['application/json'].schema, { $ref: '#/components/schemas/Error' });
      assert.deepEqual(headers?.['Retry-After'], { $ref: '#/components/headers/AuthRateRetryAfter' });
      const unavailable = operation.responses['503'];
      assert.ok(unavailable && !('$ref' in unavailable));
      assert.deepEqual(unavailable.headers?.['Retry-After'], { $ref: '#/components/headers/RetryAfter' });
    }
    const requestPath = template.replace(/\{\w+\}/g, () => randomUUID());
    const result = await api.request(undefined, `/v1${requestPath}`, method, isPublic ? {} : undefined);
    assert.equal(result.status, isPublic ? 400 : 401, `${method} ${path}`);
    assert.deepEqual(await api.request(undefined, requestPath, method, isPublic ? {} : undefined), result);

    const response = operation.responses[result.status];
    assert.ok(response, `Undocumented status ${result.status} for ${method} ${path}`);
    const resolved = '$ref' in response ? resolve<Exclude<typeof response, Reference>>(response) : response;
    assert.deepEqual(resolved.content?.['application/json'].schema, { $ref: '#/components/schemas/Error' });
    assert.equal(typeof (result.body as { error: unknown }).error, 'string');
  }

  for (const [method, path] of [
    ['POST', '/v2/auth/login'],
    ['POST', '/v1/v1/auth/login'],
    ['GET', '/v1/auth/login'],
  ]) {
    assert.deepEqual(await api.request(undefined, path, method), {
      status: 404, body: { error: 'Route not found' },
    });
  }
});

test('OpenAPI field constraints agree with the versioned API at validation boundaries', async (t) => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const token = 'a'.repeat(43);
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values: string[] = []) {
      let rows: Record<string, unknown>[] = [];
      if (sql.startsWith('INSERT INTO users')) rows = [{ id: userId, email: values[0] }];
      else if (sql.startsWith('SELECT user_id FROM auth_tokens')) rows = [{ user_id: userId }];
      else if (sql.startsWith('SELECT id FROM users')) rows = [{ id: userId }];
      else if (sql.startsWith('INSERT INTO organizations')) rows = [{ id: orgId, name: values[0] }];
      else if (sql.startsWith('SELECT role FROM memberships')) rows = [{ role: 'owner' }];
      else if (sql.startsWith('SELECT id FROM organizations')) rows = [{ id: orgId }];
      else if (sql.startsWith('SELECT count(*)')) rows = [{ count: 0 }];
      else if (sql.startsWith('INSERT INTO projects')) {
        rows = [{ id: projectId, organization_id: values[0], name: values[1], description: values[2] }];
      } else {
        assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT set_config|INSERT INTO memberships)/);
      }
      return { rows: rows as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  async function checkField(path: string, field: string, value: string, expected?: string, body = {}) {
    const request = spec.paths[path].post?.requestBody;
    assert.ok(request);
    const { properties } = resolve<{ properties: Record<string, StringSchema | Reference> }>(
      request.content['application/json'].schema,
    );
    const property = properties[field];
    const schema = '$ref' in property ? resolve<StringSchema>(property) : property;
    assert.equal(schema.type, 'string');
    const length = [...value].length;
    const matches = length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity) &&
      (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value));
    const label = `${path} ${field} (${length} code points, ${JSON.stringify(value.slice(0, 30))})`;
    assert.equal(matches, expected !== undefined, `Schema: ${label}`);

    const result = await api.request<Record<string, string>>(
      field === 'email' ? undefined : token, path.replace('{orgId}', orgId), 'POST', { ...body, [field]: value },
    );
    assert.equal(result.status, expected === undefined ? 400 : 201, `API: ${label}`);
    if (expected !== undefined) assert.equal(result.body[field], expected, label);
  }

  const registration = '/v1/auth/register';
  const credentials = { password: 'A long test passphrase' };
  const longestAddress = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  for (const [email, normalized] of [
    ['not-an-email', undefined],
    ['a..b@example.test', undefined],
    ['a@-example.test', undefined],
    ['a@example', undefined],
    [`${'a'.repeat(65)}@example.test`, undefined],
    [`a@${'b'.repeat(64)}.test`, undefined],
    [`${longestAddress}d`, undefined],
    [`  ${longestAddress}  `, longestAddress],
    [' \tK.User+TAG@Example.TEST\r\n', 'k.user+tag@example.test'],
  ] as const) {
    await checkField(registration, 'email', email, normalized, credentials);
  }

  const projects = '/v1/organizations/{orgId}/projects';
  for (const path of ['/v1/organizations', projects]) {
    for (const length of [199, 200, 201]) {
      const name = 'a'.repeat(length);
      await checkField(path, 'name', ` \t${name}\u00a0 `, length <= 200 ? name : undefined);
    }
    await checkField(path, 'name', '  \t  ');
    await checkField(path, 'name', 'before\0after');
    const name = '😀'.repeat(200);
    await checkField(path, 'name', ` ${name} `, name);
    await checkField(path, 'name', ` ${name}😀 `);
  }

  for (const length of [1001, 1999, 2000, 2001]) {
    const description = '😀'.repeat(length);
    await checkField(projects, 'description', description, length <= 2000 ? description : undefined, { name: 'Example' });
  }
  await checkField(projects, 'description', '  😀\n', '  😀\n', { name: 'Example' });
  await checkField(projects, 'description', 'before\0after', undefined, { name: 'Example' });
});
