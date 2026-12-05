import pino from 'pino';
import { currentTraceId } from './trace';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { svc: process.env.SERVICE_NAME ?? 'unknown' },
  mixin() {
    const traceId = currentTraceId();
    return traceId ? { traceId } : {};
  },
});
