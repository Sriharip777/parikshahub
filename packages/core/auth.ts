import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Minimal signed tokens (HS256 JWT). Roles:
 *   candidate  - sub = applicant id; sees only their own data
 *   board      - examination controller / operator
 *   helpdesk   - read-only lookups for support calls
 *   department - sub = department id; sees only its own selections
 */
export type Role = 'candidate' | 'board' | 'helpdesk' | 'department';
export interface Claims {
  sub: string;
  role: Role;
  exp: number;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signToken(secret: string, claims: Omit<Claims, 'exp'>, ttlSec = 12 * 3600): string {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const sig = b64(createHmac('sha256', secret).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

export function verifyToken(secret: string, token: string): Claims | null {
  const [head, body, sig] = token.split('.');
  if (!head || !body || !sig) return null;
  const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Claims;
  if (claims.exp * 1000 < Date.now()) return null;
  return claims;
}

export function requireRole(secret: string, ...roles: Role[]): RequestHandler {
  return (req, res, next) => {
    const token = (req.header('authorization') ?? '').replace(/^Bearer /, '');
    const claims = token ? verifyToken(secret, token) : null;
    if (!claims) return next(new HttpError(401, 'login required'));
    if (!roles.includes(claims.role)) return next(new HttpError(403, 'not allowed for this role'));
    res.locals.claims = claims;
    next();
  };
}
