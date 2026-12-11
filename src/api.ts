import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { authenticate, login, readPassword, register } from './auth.ts';
import { accessProjects, createOrganization, HttpError, isUuid } from './store.ts';
import type { Database } from './store.ts';

const projectPath = /^\/organizations\/([^/]+)\/projects(?:\/([^/]+))?$/;
const emailLocalPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const emailDomainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, allowedKeys: string[]) {
  const mediaType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') throw new HttpError(415, 'Expected application/json');

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16_384) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => !allowedKeys.includes(key))) {
    throw new HttpError(400, 'Unexpected request fields');
  }
  return body as Record<string, unknown>;
}

function readName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200 || value.includes('\0')) {
    throw new HttpError(400, 'Name must contain 1 to 200 characters');
  }
  return value.trim();
}

async function readCredentials(request: IncomingMessage, registration: boolean) {
  const { email, password } = await readBody(request, ['email', 'password']);
  if (typeof email !== 'string' || !email || !email.isWellFormed() || email.includes('\0')) {
    throw new HttpError(400, 'Expected a valid email address');
  }
  const address = email.trim().toLowerCase();
  const [local, domain, extra] = address.split('@');
  const domainLabels = domain?.split('.') ?? [];
  const validAddress = address.length <= 254 && local.length <= 64 && emailLocalPart.test(local) &&
    extra === undefined && domainLabels.length >= 2 && domainLabels.every((label) => emailDomainLabel.test(label));
  if (registration && !validAddress) throw new HttpError(400, 'Expected a valid email address');

  // Milestone 1 allowed existing accounts with addresses outside the registration rules.
  return { email: validAddress ? address : email, password: readPassword(password, registration ? 15 : 1) };
}

function limitAuthRequests() {
  const maxActive = 2;
  const maxWaiting = 8;
  let active = 0;
  const waiting: Array<() => void> = [];

  return async (work: () => Promise<void>) => {
    if (active === maxActive) {
      if (waiting.length >= maxWaiting) throw new HttpError(503, 'Authentication is busy. Please retry.');
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active++;
    }
    try {
      await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createApi(database: Database) {
  const runAuthRequest = limitAuthRequests();
  return createServer(async (request, response) => {
    try {
      const path = (request.url ?? '').split('?')[0];
      const method = request.method;
      if (method === 'POST' && (path === '/auth/register' || path === '/auth/login')) {
        const registration = path === '/auth/register';
        response.setHeader('cache-control', 'no-store');
        const { email, password } = await readCredentials(request, registration);
        await runAuthRequest(async () => {
          if (response.destroyed) return;
          if (registration) send(response, 201, await register(database, email, password));
          else send(response, 200, await login(database, email, password));
        });
        return;
      }

      const organizationCreation = method === 'POST' && path === '/organizations';
      const projectRoute = projectPath.exec(path);
      if (!organizationCreation && (!projectRoute ||
          (method !== 'GET' && (method !== 'POST' || projectRoute[2])))) {
        throw new HttpError(404, 'Route not found');
      }

      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const userId = token && await authenticate(database, token);
      if (!userId) throw new HttpError(401, 'Authentication required');

      if (organizationCreation) {
        const { name } = await readBody(request, ['name']);
        send(response, 201, await createOrganization(database, userId, readName(name)));
        return;
      }

      const [, orgId, projectId] = projectRoute!;
      if (!isUuid(orgId)) throw new HttpError(404, 'Organization not found');
      if (projectId && !isUuid(projectId)) throw new HttpError(404, 'Project not found');
      if (method === 'GET') {
        const action = projectId ? { kind: 'read' as const, projectId } : { kind: 'list' as const };
        send(response, 200, await accessProjects(database, userId, orgId, action));
        return;
      }

      const { name, description = '' } = await readBody(request, ['name', 'description']);
      if (typeof description !== 'string' || description.length > 2000 || description.includes('\0')) {
        throw new HttpError(400, 'Description must contain at most 2000 characters');
      }
      const action = { kind: 'create' as const, name: readName(name), description };
      send(response, 201, await accessProjects(database, userId, orgId, action));
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) response.setHeader('www-authenticate', 'Bearer');
        if (error.status === 413) response.setHeader('connection', 'close');
        if (error.status === 503) response.setHeader('retry-after', '1');
        send(response, error.status, { error: error.message });
      } else {
        send(response, 500, { error: 'Internal server error' });
      }
    }
  });
}
