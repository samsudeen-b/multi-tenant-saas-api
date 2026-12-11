import { once } from 'node:events';
import { createApi } from '../src/api.ts';
import type { Database } from '../src/store.ts';

export async function startApi(database: Database, options: Parameters<typeof createApi>[1] = {
  authRateLimiter: async () => 0,
}) {
  const server = createApi(database, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');

  const send = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}${path}`, init);
  return {
    fetch: send,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
    async request<ResponseBody = unknown>(token: string | undefined, path: string, method = 'GET', body?: object) {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (body) headers['content-type'] = 'application/json';
      const response = await send(path, {
        method, headers, body: body && JSON.stringify(body),
      });
      const bodyText = await response.text();
      return { status: response.status, body: (bodyText ? JSON.parse(bodyText) : undefined) as ResponseBody };
    },
  };
}
