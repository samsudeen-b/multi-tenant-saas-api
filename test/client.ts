import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createApi } from '../src/api.ts';
import type { Database } from '../src/store.ts';

export async function startApi(database: Database, userIds: string[]) {
  const tokens = new Map(userIds.map((id) => [id, randomBytes(32).toString('base64url')]));
  const hashes = new Map(Array.from(tokens, ([id, token]) => [createHash('sha256').update(token).digest('hex'), id]));
  const server = createApi(database, hashes);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');

  return {
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
    async request<ResponseBody = unknown>(userId: string | undefined, path: string, method = 'GET', body?: object) {
      const headers: Record<string, string> = {};
      if (userId) headers.authorization = `Bearer ${tokens.get(userId) ?? randomBytes(32).toString('base64url')}`;
      if (body) headers['content-type'] = 'application/json';
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method, headers, body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as ResponseBody };
    },
  };
}
