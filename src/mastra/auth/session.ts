import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Factory sessions: compact HS256 JWTs signed with a key derived from
 * FACTORY_SECRET. Issued after GitLab sign-in; carried in an HttpOnly cookie
 * (browser) or an Authorization header (API clients).
 */

export type FactoryUser = {
  /** Stable ID, e.g. "gitlab:12345". Keys are stored under it. */
  id: string;
  username: string;
  name: string;
};

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

export function signSession(user: FactoryUser, key: Buffer, ttlSeconds: number, now = Date.now()): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const iat = Math.floor(now / 1000);
  // sid identifies the session, so signing out can revoke it (see revocations.ts).
  const sid = randomBytes(12).toString('base64url');
  const payload = b64url(JSON.stringify({ sub: user.id, username: user.username, name: user.name, sid, iat, exp: iat + ttlSeconds }));
  const signature = createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export type SessionClaims = { user: FactoryUser; sid: string; exp: number };

/** Returns the user for a valid, unexpired session, otherwise null. Never throws on bad input. */
export function verifySession(token: string, key: Buffer, now = Date.now()): FactoryUser | null {
  return verifySessionClaims(token, key, now)?.user ?? null;
}

export function verifySessionClaims(token: string, key: Buffer, now = Date.now()): SessionClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  try {
    if (JSON.parse(Buffer.from(header, 'base64url').toString()).alg !== 'HS256') return null;
    const expected = createHmac('sha256', key).update(`${header}.${payload}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return null;
    if (typeof claims.sub !== 'string' || typeof claims.username !== 'string' || typeof claims.sid !== 'string') return null;
    return {
      user: { id: claims.sub, username: claims.username, name: typeof claims.name === 'string' ? claims.name : claims.username },
      sid: claims.sid,
      exp: claims.exp,
    };
  } catch {
    return null;
  }
}

/** Reads one cookie from a Cookie header. */
export function readCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}
