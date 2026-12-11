import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { authenticate, login, readPassword, register } from './auth.ts';
import { authClientAddress } from './auth-rate-limit.ts';
import type { AuthRateLimiter } from './auth-rate-limit.ts';
import { billingOperations } from './billing.ts';
import type { StripeBilling } from './stripe.ts';
import { acceptInvitation, accessProjects, createInvitation, createOrganization, HttpError, isUuid, manageMemberships } from './store.ts';
import type { Database } from './store.ts';
import { tokenFormat } from './tokens.ts';

export const routes = [
  ['register', 'POST', '/auth/register'],
  ['login', 'POST', '/auth/login'],
  ['createOrganization', 'POST', '/organizations'],
  ['createInvitation', 'POST', '/organizations/{orgId}/invitations'],
  ['acceptInvitation', 'POST', '/organizations/{orgId}/invitations/accept'],
  ['listMembers', 'GET', '/organizations/{orgId}/members'],
  ['changeMemberRole', 'PATCH', '/organizations/{orgId}/members/{userId}'],
  ['removeMember', 'DELETE', '/organizations/{orgId}/members/{userId}'],
  ['createCheckout', 'POST', '/organizations/{orgId}/billing/checkout'],
  ['readBilling', 'GET', '/organizations/{orgId}/billing'],
  ['stripeWebhook', 'POST', '/billing/stripe/webhook'],
  ['createProject', 'POST', '/organizations/{orgId}/projects'],
  ['listProjects', 'GET', '/organizations/{orgId}/projects'],
  ['readProject', 'GET', '/organizations/{orgId}/projects/{projectId}'],
] as const;

const routeMatchers = routes.map(([operation, method, template]) => {
  const pattern = template.split('/').map((segment) =>
    segment.startsWith('{') ? '([^/]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ).join('/');
  return { operation, method, pattern: new RegExp(`^${pattern}$`) };
});

function matchRoute(method: string | undefined, path: string) {
  const routePath = path.startsWith('/v1/') ? path.slice('/v1'.length) : path;
  for (const route of routeMatchers) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(routePath);
    if (match) return { operation: route.operation, params: match.slice(1) };
  }
  throw new HttpError(404, 'Route not found');
}

const emailLocalPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const emailDomainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readRawJson(request: IncomingMessage, limit: number) {
  const mediaType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') throw new HttpError(415, 'Expected application/json');

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function readBody(request: IncomingMessage, allowedKeys: string[]) {
  const rawBody = await readRawJson(request, 16_384);
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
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
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 200 || name.includes('\0')) {
    throw new HttpError(400, 'Name must contain 1 to 200 characters');
  }
  return name;
}

function readEmail(email: unknown, requireRegistrationFormat: boolean) {
  if (typeof email !== 'string' || !email || !email.isWellFormed() || email.includes('\0')) {
    throw new HttpError(400, 'Expected a valid email address');
  }
  const address = email.trim().toLowerCase();
  const [local, domain, extra] = address.split('@');
  const domainLabels = domain?.split('.') ?? [];
  const validAddress = address.length <= 254 && local.length <= 64 && emailLocalPart.test(local) &&
    extra === undefined && domainLabels.length >= 2 && domainLabels.every((label) => emailDomainLabel.test(label));
  if (requireRegistrationFormat && !validAddress) throw new HttpError(400, 'Expected a valid email address');

  // Milestone 1 allowed existing accounts with addresses outside the registration rules.
  return validAddress ? address : email;
}

async function readCredentials(request: IncomingMessage, registration: boolean) {
  const { email, password } = await readBody(request, ['email', 'password']);
  return { email: readEmail(email, registration), password: readPassword(password, registration ? 15 : 1) };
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

export function createApi(database: Database, {
  authRateLimiter,
  trustedProxyIps = [],
  stripe,
  stagingReleaseId,
}: { authRateLimiter: AuthRateLimiter; trustedProxyIps?: readonly string[]; stripe?: StripeBilling; stagingReleaseId?: string }) {
  const runAuthRequest = limitAuthRequests();
  const clientAddress = authClientAddress(trustedProxyIps);
  const billing = billingOperations(database, stripe);
  return createServer(async (request, response) => {
    try {
      const path = (request.url ?? '').split('?')[0];
      const { operation, params: [organizationId, resourceId] } = matchRoute(request.method, path);
      const orgId = organizationId?.toLowerCase();
      if (operation === 'stripeWebhook') {
        const signature = request.headers['stripe-signature'];
        if (typeof signature !== 'string') {
          if (stagingReleaseId) {
            response.setHeader('X-Staging-Release', stagingReleaseId);
            response.setHeader('Cache-Control', 'no-store');
          }
          throw new HttpError(400, 'Stripe-Signature is required');
        }
        await billing.webhook(await readRawJson(request, 256 * 1024), signature);
        response.writeHead(204).end();
        return;
      }
      if (operation === 'register' || operation === 'login') {
        const registration = operation === 'register';
        response.setHeader('cache-control', 'no-store');
        const { email, password } = await readCredentials(request, registration);
        let retryAfterMs: number;
        try {
          retryAfterMs = await authRateLimiter(operation, clientAddress(request));
        } catch {
          throw new HttpError(503, 'Authentication rate limit is unavailable. Please retry.');
        }
        if (retryAfterMs > 0) {
          response.setHeader('retry-after', String(Math.ceil(retryAfterMs / 1000)));
          throw new HttpError(429, 'Too many authentication attempts. Please retry.');
        }
        await runAuthRequest(async () => {
          if (response.destroyed) return;
          if (registration) send(response, 201, await register(database, email, password));
          else send(response, 200, await login(database, email, password));
        });
        return;
      }

      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const userId = token && await authenticate(database, token);
      if (!userId) throw new HttpError(401, 'Authentication required');

      if (operation === 'createOrganization') {
        const { name } = await readBody(request, ['name']);
        send(response, 201, await createOrganization(database, userId, readName(name)));
        return;
      }

      if (operation === 'createCheckout' || operation === 'readBilling') {
        response.setHeader('cache-control', 'no-store');
        if (!isUuid(orgId)) throw new HttpError(404, 'Organization not found');
        if (operation === 'createCheckout') send(response, 200, await billing.checkout(userId, orgId));
        else send(response, 200, await billing.status(userId, orgId));
        return;
      }

      if (operation === 'createInvitation' || operation === 'acceptInvitation') {
        response.setHeader('cache-control', 'no-store');
        if (!isUuid(orgId)) throw new HttpError(404, 'Organization not found');
        if (operation === 'acceptInvitation') {
          const { token: invitationToken } = await readBody(request, ['token']);
          if (typeof invitationToken !== 'string' || invitationToken.length !== 43 || !tokenFormat.test(invitationToken)) {
            throw new HttpError(400, 'Expected a valid invitation token');
          }
          send(response, 200, await acceptInvitation(database, userId, orgId, invitationToken));
        } else {
          const { email, role } = await readBody(request, ['email', 'role']);
          if (role !== 'admin' && role !== 'member') throw new HttpError(400, 'Role must be admin or member');
          send(response, 201, await createInvitation(database, userId, orgId, readEmail(email, false), role));
        }
        return;
      }

      if (operation === 'listMembers' || operation === 'changeMemberRole' || operation === 'removeMember') {
        response.setHeader('cache-control', 'no-store');
        const memberId = resourceId;
        if (!isUuid(orgId)) throw new HttpError(404, 'Organization not found');
        if (operation === 'listMembers') {
          send(response, 200, await manageMemberships(database, userId, orgId, { kind: 'list' }));
        } else {
          if (!isUuid(memberId)) throw new HttpError(404, 'Member not found');
          if (operation === 'changeMemberRole') {
            const { role } = await readBody(request, ['role']);
            if (role !== 'admin' && role !== 'member') throw new HttpError(400, 'Role must be admin or member');
            send(response, 200, await manageMemberships(database, userId, orgId, { kind: 'changeRole', memberId, role }));
          } else {
            await manageMemberships(database, userId, orgId, { kind: 'remove', memberId });
            response.writeHead(204).end();
          }
        }
        return;
      }

      const projectId = resourceId;
      if (!isUuid(orgId)) throw new HttpError(404, 'Organization not found');
      if (projectId && !isUuid(projectId)) throw new HttpError(404, 'Project not found');
      if (operation === 'listProjects' || operation === 'readProject') {
        const action = operation === 'readProject' ? { kind: 'read' as const, projectId } : { kind: 'list' as const };
        send(response, 200, await accessProjects(database, userId, orgId, action, billing.hasPro));
        return;
      }

      const { name, description = '' } = await readBody(request, ['name', 'description']);
      if (typeof description !== 'string' || [...description].length > 2000 || description.includes('\0')) {
        throw new HttpError(400, 'Description must contain at most 2000 characters');
      }
      const action = { kind: 'create' as const, name: readName(name), description };
      send(response, 201, await accessProjects(database, userId, orgId, action, billing.hasPro));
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
