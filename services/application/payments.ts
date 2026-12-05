import { randomUUID } from 'node:crypto';
import { and, eq, inArray, lt } from 'drizzle-orm';
import type { Clock } from '../../packages/core/clock';
import type { Db, Tx } from '../../packages/core/db';
import { EVENTS, type FeePaidV1, type FeeRefundedV1 } from '../../packages/core/events';
import { fetchJson, HttpError } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';
import { enqueueEvent } from '../../packages/core/outbox';
import { currentTraceId, withTrace } from '../../packages/core/trace';
import { applicants, feeOrders, objections } from './schema';

export const FEE_PAISE = 500_00;
export const OBJECTION_PAISE = 100_00;
const ACTIVE = ['CREATED', 'PENDING', 'PAID'];

export type GatewayStatus = 'PENDING' | 'SUCCESS' | 'FAILED';
type Order = typeof feeOrders.$inferSelect;

export interface PaymentsConfig {
  gatewayUrl: string;
  callbackUrl: string;
  createTimeoutMs: number;
  /** a CREATED order the gateway has never heard of is failed after this */
  unknownOrderGraceMs: number;
}

/**
 * Money in and out. Decisions (docs/solution.md, ADR-003):
 *  - The gateway's status query is the source of truth. A callback only
 *    tells us *when* to ask; its body is never trusted for the outcome.
 *  - Our order id is the gateway's merchant order id, so retried creates
 *    are idempotent at the gateway.
 *  - Money we must give back (a duplicate success, an upheld objection) goes
 *    PAID -> REFUND_PENDING -> REFUNDED on the order row; the gateway refund
 *    call carries `refund:<order id>` as idempotency key. One row, one refund.
 */
export class Payments {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly cfg: PaymentsConfig,
  ) {}

  /** Exam fee: open (or reuse) the applicant's one active order. */
  async startExamFee(applicantId: string): Promise<{ httpStatus: number; body: unknown }> {
    const now = await this.clock.now();
    const step = await this.db.transaction(async (tx) => {
      const [a] = await tx.select().from(applicants).where(eq(applicants.id, applicantId)).for('update');
      if (!a) throw new HttpError(404, 'applicant not found');
      if (a.feeStatus !== 'UNPAID') return { kind: 'settled' as const, feeStatus: a.feeStatus };
      const [active] = await tx
        .select()
        .from(feeOrders)
        .where(and(eq(feeOrders.applicantId, applicantId), eq(feeOrders.purpose, 'EXAM_FEE'), inArray(feeOrders.status, ACTIVE)));
      if (active) return { kind: 'order' as const, order: active };
      const order = this.newOrder(applicantId, 'EXAM_FEE', FEE_PAISE, null, now);
      await tx.insert(feeOrders).values(order);
      return { kind: 'order' as const, order };
    });
    if (step.kind === 'settled') return { httpStatus: 200, body: { feeStatus: step.feeStatus } };
    return this.openAtGateway(step.order);
  }

  /** Objection fee: one active order per objection. */
  async startObjectionFee(objectionId: string): Promise<{ httpStatus: number; body: unknown }> {
    const now = await this.clock.now();
    const step = await this.db.transaction(async (tx) => {
      const [o] = await tx.select().from(objections).where(eq(objections.id, objectionId)).for('update');
      if (!o) throw new HttpError(404, 'objection not found');
      if (o.status !== 'AWAITING_PAYMENT') return { kind: 'settled' as const, status: o.status };
      const [active] = await tx
        .select()
        .from(feeOrders)
        .where(and(eq(feeOrders.objectionId, objectionId), inArray(feeOrders.status, ACTIVE)));
      if (active) return { kind: 'order' as const, order: active };
      const order = this.newOrder(o.applicantId, 'OBJECTION', OBJECTION_PAISE, objectionId, now);
      await tx.insert(feeOrders).values(order);
      return { kind: 'order' as const, order };
    });
    if (step.kind === 'settled') return { httpStatus: 200, body: { objectionStatus: step.status } };
    return this.openAtGateway(step.order);
  }

  private newOrder(applicantId: string, purpose: string, amountPaise: number, objectionId: string | null, now: Date): Order {
    return {
      id: randomUUID(),
      applicantId,
      purpose,
      objectionId,
      amountPaise,
      gatewayOrderId: null,
      status: 'CREATED',
      refundReason: null,
      traceId: currentTraceId() ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  private async openAtGateway(order: Order): Promise<{ httpStatus: number; body: unknown }> {
    if (order.status !== 'CREATED') return { httpStatus: 202, body: { orderId: order.id, status: order.status } };
    try {
      const res = await fetchJson<{ gatewayOrderId: string; status: GatewayStatus }>(`${this.cfg.gatewayUrl}/orders`, {
        body: { merchantOrderId: order.id, amountPaise: order.amountPaise, customerRef: order.applicantId, callbackUrl: this.cfg.callbackUrl },
        timeoutMs: this.cfg.createTimeoutMs,
      });
      if (res.status >= 300) throw new Error(`gateway create returned ${res.status}`);
      await this.applyGatewayStatus(order.id, res.body.status, res.body.gatewayOrderId, 'create');
    } catch (err) {
      // Timeout or error: we do not know if the gateway opened it.
      // The reconciler will ask the gateway; the user must not be charged again.
      logger.warn({ err: String(err), orderId: order.id }, 'gateway create did not answer, will reconcile');
      return { httpStatus: 202, body: { orderId: order.id, status: 'CONFIRMING' } };
    }
    const [fresh] = await this.db.select().from(feeOrders).where(eq(feeOrders.id, order.id));
    return { httpStatus: 202, body: { orderId: fresh.id, status: fresh.status } };
  }

  /** Trace id the order was opened under, so callbacks join the same trace. */
  async traceOf(orderId: string): Promise<string | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) return undefined;
    const [o] = await this.db.select({ t: feeOrders.traceId }).from(feeOrders).where(eq(feeOrders.id, orderId));
    return o?.t ?? undefined;
  }

  /** Called on callback and by the reconciler: ask the gateway, then apply. */
  async syncFromGateway(orderId: string, source: string): Promise<string> {
    const res = await fetchJson<{ gatewayOrderId: string; status: GatewayStatus }>(`${this.cfg.gatewayUrl}/orders/by-merchant/${orderId}`, {
      timeoutMs: 3000,
    });
    if (res.status === 404) {
      const now = await this.clock.now();
      const [o] = await this.db.select().from(feeOrders).where(eq(feeOrders.id, orderId));
      if (o && o.status === 'CREATED' && now.getTime() - o.createdAt.getTime() > this.cfg.unknownOrderGraceMs) {
        return this.applyGatewayStatus(orderId, 'FAILED', null, `${source}:unknown-at-gateway`);
      }
      return 'unknown-at-gateway';
    }
    if (res.status >= 300) throw new Error(`gateway status returned ${res.status}`);
    return this.applyGatewayStatus(orderId, res.body.status, res.body.gatewayOrderId, source);
  }

  /** The only place an order changes state from gateway information. */
  async applyGatewayStatus(orderId: string, gs: GatewayStatus, gatewayOrderId: string | null, source: string): Promise<string> {
    const now = await this.clock.now();
    return this.db.transaction(async (tx) => {
      const [o] = await tx.select().from(feeOrders).where(eq(feeOrders.id, orderId)).for('update');
      if (!o) throw new HttpError(404, 'order not found');
      const [a] = await tx.select().from(applicants).where(eq(applicants.id, o.applicantId)).for('update');
      const gwId = gatewayOrderId ?? o.gatewayOrderId;
      const set = (status: string, refundReason: string | null = null) =>
        tx.update(feeOrders).set({ status, gatewayOrderId: gwId, refundReason, updatedAt: now }).where(eq(feeOrders.id, o.id));

      let outcome: string;
      if (gs === 'SUCCESS') {
        if (['PAID', 'REFUND_PENDING', 'REFUNDED'].includes(o.status)) {
          outcome = 'duplicate-success-ignored';
        } else {
          const scope = o.purpose === 'EXAM_FEE' ? eq(feeOrders.applicantId, o.applicantId) : eq(feeOrders.objectionId, o.objectionId!);
          const [otherActive] = await tx
            .select({ id: feeOrders.id })
            .from(feeOrders)
            .where(and(scope, eq(feeOrders.purpose, o.purpose), inArray(feeOrders.status, ACTIVE)));
          const blockedByOther = otherActive && otherActive.id !== o.id;
          const alreadySettled = o.purpose === 'EXAM_FEE' ? a.feeStatus !== 'UNPAID' : await this.objectionSettled(tx, o.objectionId!);
          if (alreadySettled || blockedByOther) {
            await set('REFUND_PENDING', 'duplicate payment');
            outcome = 'superseded-refund-scheduled';
          } else {
            await set('PAID');
            if (o.purpose === 'EXAM_FEE') {
              await tx.update(applicants).set({ feeStatus: 'PAID' }).where(eq(applicants.id, a.id));
              const data: FeePaidV1 = { applicantId: a.id, feeOrderId: o.id, amountPaise: o.amountPaise, phone: a.phone };
              await enqueueEvent(tx, { type: EVENTS.FEE_PAID, key: a.id, data });
            } else {
              await tx.update(objections).set({ status: 'FILED' }).where(eq(objections.id, o.objectionId!));
            }
            outcome = 'paid';
          }
        }
      } else if (gs === 'FAILED') {
        if (o.status === 'CREATED' || o.status === 'PENDING') {
          await set('FAILED');
          outcome = 'failed';
        } else outcome = 'failed-ignored';
      } else if (o.status === 'CREATED') {
        await set('PENDING');
        outcome = 'pending';
      } else outcome = 'pending-noop';
      logger.info({ orderId, purpose: o.purpose, gs, source, from: o.status, outcome }, 'gateway status applied');
      return outcome;
    });
  }

  private async objectionSettled(tx: Tx, objectionId: string): Promise<boolean> {
    const [ob] = await tx.select({ s: objections.status }).from(objections).where(eq(objections.id, objectionId));
    return ob?.s !== 'AWAITING_PAYMENT';
  }

  /** Mark a paid objection order for refund (upheld). Idempotent. */
  async scheduleObjectionRefund(tx: Tx, objectionId: string, now: Date): Promise<boolean> {
    const updated = await tx
      .update(feeOrders)
      .set({ status: 'REFUND_PENDING', refundReason: 'objection upheld', updatedAt: now })
      .where(and(eq(feeOrders.objectionId, objectionId), eq(feeOrders.status, 'PAID')))
      .returning({ id: feeOrders.id });
    return updated.length > 0;
  }

  /** Re-ask the gateway about orders that have not settled, then do refunds. */
  async reconcileOnce(staleAfterMs = 3000): Promise<number> {
    const cutoff = new Date((await this.clock.now()).getTime() - staleAfterMs);
    const stale = await this.db
      .select({ id: feeOrders.id, traceId: feeOrders.traceId })
      .from(feeOrders)
      .where(and(inArray(feeOrders.status, ['CREATED', 'PENDING']), lt(feeOrders.updatedAt, cutoff)))
      .limit(500);
    for (const { id, traceId } of stale) {
      await withTrace(traceId ?? undefined, () =>
        this.syncFromGateway(id, 'reconciler').catch((err) => logger.warn({ err: String(err), id }, 'reconcile failed')),
      );
    }
    await this.processRefunds();
    return stale.length;
  }

  async processRefunds(): Promise<number> {
    const pending = await this.db.select().from(feeOrders).where(eq(feeOrders.status, 'REFUND_PENDING')).limit(500);
    for (const o of pending) await withTrace(o.traceId ?? undefined, () => this.refundOne(o));
    return pending.length;
  }

  private async refundOne(o: Order): Promise<void> {
    try {
      const res = await fetchJson<{ refundId: string }>(`${this.cfg.gatewayUrl}/refunds`, {
        body: { gatewayOrderId: o.gatewayOrderId, amountPaise: o.amountPaise, idempotencyKey: `refund:${o.id}` },
      });
      if (res.status >= 300) throw new Error(`gateway refund returned ${res.status}`);
      const now = await this.clock.now();
      await this.db.transaction(async (tx) => {
        const [cur] = await tx.select().from(feeOrders).where(eq(feeOrders.id, o.id)).for('update');
        if (cur.status !== 'REFUND_PENDING') return;
        await tx.update(feeOrders).set({ status: 'REFUNDED', updatedAt: now }).where(eq(feeOrders.id, o.id));
        const [a] = await tx.select().from(applicants).where(eq(applicants.id, o.applicantId));
        const data: FeeRefundedV1 = {
          applicantId: o.applicantId,
          feeOrderId: o.id,
          amountPaise: o.amountPaise,
          phone: a.phone,
          reason: cur.refundReason ?? 'refund',
        };
        await enqueueEvent(tx, { type: EVENTS.FEE_REFUNDED, key: o.applicantId, data });
      });
    } catch (err) {
      logger.warn({ err: String(err), orderId: o.id }, 'refund attempt failed, will retry');
    }
  }
}
