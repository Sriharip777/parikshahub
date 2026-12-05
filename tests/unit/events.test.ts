import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeEvent, EVENTS } from '../../packages/core/events';
import { hmacSign, hmacVerify } from '../../packages/core/http';

const base = () => ({
  id: randomUUID(),
  type: EVENTS.FEE_PAID,
  version: 1,
  occurredAt: new Date().toISOString(),
  producer: 'test',
  key: 'k',
  traceId: 't',
});

describe('event decoding', () => {
  it('accepts a valid v1 fee.paid', () => {
    const data = { applicantId: randomUUID(), feeOrderId: randomUUID(), amountPaise: 50000, phone: '9000000000' };
    expect(decodeEvent({ ...base(), data }).data).toEqual(data);
  });

  it('tolerates unknown extra fields from a newer producer', () => {
    const data = { applicantId: randomUUID(), feeOrderId: randomUUID(), amountPaise: 50000, phone: '9', extra: 1 };
    const ev = decodeEvent<Record<string, unknown>>({ ...base(), data });
    expect(ev.data.extra).toBeUndefined();
  });

  it('rejects a malformed message (goes to DLQ, not retried forever)', () => {
    expect(() => decodeEvent({ ...base(), data: { applicantId: 'nope' } })).toThrow();
    expect(() => decodeEvent({ hello: 'world' })).toThrow();
  });
});

describe('webhook signatures', () => {
  it('verifies only the exact body with the right secret', () => {
    const body = JSON.stringify({ a: 1 });
    const sig = hmacSign('s', body);
    expect(hmacVerify('s', body, sig)).toBe(true);
    expect(hmacVerify('s', body + ' ', sig)).toBe(false);
    expect(hmacVerify('other', body, sig)).toBe(false);
    expect(hmacVerify('s', body, undefined)).toBe(false);
  });
});
