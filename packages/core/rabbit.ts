import amqp, { type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { decodeEvent, type EventEnvelope } from './events';
import { logger } from './logger';
import { withTrace } from './trace';

export const EVENTS_EXCHANGE = 'ph.events';

/** Retry tiers: a failed message waits in <queue>.retry.<n> then returns. */
export const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
export const MAX_PRIORITY = 10;

export async function connectRabbit(url: string): Promise<amqp.ChannelModel> {
  for (let attempt = 1; ; attempt++) {
    try {
      const conn = await amqp.connect(url);
      conn.on('error', (err) => logger.error({ err }, 'rabbit connection error'));
      conn.on('close', () => {
        // Let the orchestrator restart us: simplest correct recovery.
        logger.fatal('rabbit connection closed, exiting');
        process.exit(1);
      });
      return conn;
    } catch (err) {
      if (attempt >= 60) throw err;
      logger.warn({ attempt }, 'rabbit not ready, retrying');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Declares a work queue with its retry tiers and dead-letter queue. Idempotent. */
export async function declareQueue(ch: amqp.Channel, queue: string): Promise<{ dlq: string; retries: string[] }> {
  await ch.assertQueue(queue, { durable: true, arguments: { 'x-max-priority': MAX_PRIORITY } });
  const dlq = `${queue}.dlq`;
  await ch.assertQueue(dlq, { durable: true });
  const retries: string[] = [];
  for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
    const name = `${queue}.retry.${i + 1}`;
    await ch.assertQueue(name, {
      durable: true,
      arguments: { 'x-message-ttl': RETRY_DELAYS_MS[i], 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
    });
    retries.push(name);
  }
  return { dlq, retries };
}

export async function openPublisher(conn: amqp.ChannelModel): Promise<ConfirmChannel> {
  const ch = await conn.createConfirmChannel();
  await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
  return ch;
}

const declared = new Set<string>();

/** Publish an envelope: to the events exchange, or straight to a work queue. */
export async function publishEnvelope(ch: ConfirmChannel, env: EventEnvelope, queue?: string | null, priority = 0): Promise<void> {
  const body = Buffer.from(JSON.stringify(env));
  const props = {
    persistent: true,
    messageId: env.id,
    type: env.type,
    contentType: 'application/json',
    priority,
    headers: { 'x-trace-id': env.traceId, 'x-event-version': env.version },
  };
  if (queue) {
    if (!declared.has(queue)) {
      await declareQueue(ch, queue);
      declared.add(queue);
    }
    ch.sendToQueue(queue, body, props);
  } else {
    ch.publish(EVENTS_EXCHANGE, env.type, body, props);
  }
}

export interface ConsumeOptions {
  queue: string;
  /** event types to bind from the events exchange; omit for a pure work queue */
  bindings?: string[];
  prefetch?: number;
}

/**
 * Consume messages with at-least-once delivery.
 * - handler errors: retried with back-off through TTL retry queues
 * - after the last tier, or for messages that cannot be decoded: dead-letter
 *   queue <queue>.dlq and an ALERT log line
 * Handlers must be idempotent (use the inbox, or natural keys).
 * prefetch bounds in-flight work: back-pressure when downstream slows.
 */
export async function consume(
  conn: amqp.ChannelModel,
  opts: ConsumeOptions,
  handler: (env: EventEnvelope, meta: { priority: number; attempt: number }) => Promise<void>,
): Promise<void> {
  const ch = await conn.createConfirmChannel();
  await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
  const { dlq, retries } = await declareQueue(ch, opts.queue);
  for (const key of opts.bindings ?? []) await ch.bindQueue(opts.queue, EVENTS_EXCHANGE, key);
  await ch.prefetch(opts.prefetch ?? 20);

  await ch.consume(opts.queue, async (msg: ConsumeMessage | null) => {
    if (!msg) return;
    const attempt = Number(msg.properties.headers?.['x-attempt'] ?? 0);
    const traceId = String(msg.properties.headers?.['x-trace-id'] ?? '') || undefined;
    await withTrace(traceId, async () => {
      let env: EventEnvelope;
      try {
        env = decodeEvent(JSON.parse(msg.content.toString()));
      } catch (err) {
        logger.error({ err: String(err), queue: opts.queue }, 'ALERT undecodable message sent to DLQ');
        ch.sendToQueue(dlq, msg.content, { ...msg.properties, headers: { ...msg.properties.headers, 'x-error': String(err) } });
        await ch.waitForConfirms();
        ch.ack(msg);
        return;
      }
      try {
        await handler(env, { priority: msg.properties.priority ?? 0, attempt });
        ch.ack(msg);
      } catch (err) {
        const next = retries[attempt];
        const target = next ?? dlq;
        if (!next) logger.error({ err: String(err), eventId: env.id, type: env.type, queue: opts.queue }, 'ALERT message exhausted retries, sent to DLQ');
        else logger.warn({ err: String(err), eventId: env.id, attempt: attempt + 1 }, 'handler failed, scheduling retry');
        ch.sendToQueue(target, msg.content, {
          ...msg.properties,
          headers: { ...msg.properties.headers, 'x-attempt': attempt + 1, 'x-error': String(err) },
        });
        await ch.waitForConfirms();
        ch.ack(msg);
      }
    });
  });
  logger.info({ queue: opts.queue, bindings: opts.bindings }, 'consuming');
}

/** Kept for existing callers. */
export const consumeEvents = consume;
