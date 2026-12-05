import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { verifyToken } from './auth';
import { logger } from './logger';
import { traceHeaders, traceMiddleware } from './trace';

export function createApp(): express.Express {
  const app = express();
  // keep the raw bytes: webhook signatures are computed over them
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(traceMiddleware);
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

/** Wrap async handlers so rejections reach the error middleware. */
export const ah =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  const status = (err as { status?: number }).status ?? 500;
  if (status >= 500) logger.error({ err }, 'request failed');
  res.status(status).json({ error: (err as Error).message ?? 'internal error' });
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Operator endpoints: the internal admin token (scenario runner, simulators)
 * or a signed-in board user.
 */
export function requireAdmin(token: string): RequestHandler {
  const secret = process.env.AUTH_SECRET;
  return (req, _res, next) => {
    if (req.header('x-admin-token') === token) return next();
    const bearer = (req.header('authorization') ?? '').replace(/^Bearer /, '');
    const claims = bearer && secret ? verifyToken(secret, bearer) : null;
    if (claims?.role === 'board') return next();
    next(new HttpError(401, 'board login or admin token required'));
  };
}

export function listen(app: express.Express, port: number): void {
  app.use(errorHandler);
  app.listen(port, () => logger.info({ port }, 'listening'));
}

/** fetch with a hard timeout and the current trace id. */
export async function fetchJson<T>(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...traceHeaders(), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 5000),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

export function hmacSign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function hmacVerify(secret: string, body: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = Buffer.from(hmacSign(secret, body), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
