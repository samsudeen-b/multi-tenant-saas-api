import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { accessProjects, createOrganization, HttpError, isUuid } from './store.ts';
import type { Database } from './store.ts';

const projectPath = /^\/organizations\/([^/]+)\/projects(?:\/([^/]+))?$/;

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

export function createApi(database: Database, usersByTokenHash: ReadonlyMap<string, string>) {
  return createServer(async (request, response) => {
    try {
      const path = (request.url ?? '').split('?')[0];
      const method = request.method;
      const organizationCreation = method === 'POST' && path === '/organizations';
      const projectRoute = projectPath.exec(path);
      if (!organizationCreation && (!projectRoute ||
          (method !== 'GET' && (method !== 'POST' || projectRoute[2])))) {
        throw new HttpError(404, 'Route not found');
      }

      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const userId = token && usersByTokenHash.get(createHash('sha256').update(token).digest('hex'));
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
        send(response, error.status, { error: error.message });
      } else {
        send(response, 500, { error: 'Internal server error' });
      }
    }
  });
}
