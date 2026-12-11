import { createHash, randomBytes } from 'node:crypto';

export const tokenFormat = /^[A-Za-z0-9_-]{43}$/;

export function randomToken() {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}
