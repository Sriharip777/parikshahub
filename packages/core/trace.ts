import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * One trace ID follows a request through HTTP calls, outbox rows,
 * broker messages and worker jobs. It lives in AsyncLocalStorage so
 * nothing has to pass it by hand.
 */
const store = new AsyncLocalStorage<{ traceId: string }>();

export const TRACE_HEADER = 'x-trace-id';

export function currentTraceId(): string | undefined {
  return store.getStore()?.traceId;
}

export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return store.run({ traceId: traceId ?? randomUUID() }, fn);
}

export function traceMiddleware(req: Request, res: Response, next: NextFunction): void {
  const traceId = req.header(TRACE_HEADER) ?? randomUUID();
  res.setHeader(TRACE_HEADER, traceId);
  store.run({ traceId }, next);
}

/** Headers to forward on outgoing HTTP calls. */
export function traceHeaders(): Record<string, string> {
  const id = currentTraceId();
  return id ? { [TRACE_HEADER]: id } : {};
}
