import { describe, it, expect } from 'vitest';

import { priceIncreaseRefund, type RefundInvoice } from '@/lib/subscription/price-increase-refund';

const s = (iso: string) => Date.parse(iso) / 1000;
const invoice = (over: Partial<RefundInvoice> = {}): RefundInvoice => ({
  id: 'in_1',
  status: 'paid',
  billing_reason: 'subscription_cycle',
  amount_paid: 2997,
  currency: 'usd',
  created: s('2027-01-15T10:00:00Z'),
  lines: { data: [{ period: { start: s('2027-01-15T10:00:00Z'), end: s('2027-02-15T10:00:00Z') } }] },
  ...over,
});
const moved = { octree_price_migrated_at: '2027-01-07' };

describe('priceIncreaseRefund', () => {
  it('is null for a subscription that was never moved', () => {
    expect(priceIncreaseRefund({ metadata: {}, invoices: [invoice()], now: new Date('2027-01-16') })).toBeNull();
  });

  it('computes unused whole days over days in the period, times the amount paid, rounded to cents', () => {
    const refund = priceIncreaseRefund({ metadata: moved, invoices: [invoice()], now: new Date('2027-01-15T10:00:00Z') });
    expect(refund).toMatchObject({ unusedDays: 31, periodDays: 31, refundCents: 2997, chargedAt: s('2027-01-15T10:00:00Z') });
    expect(priceIncreaseRefund({ metadata: moved, invoices: [invoice()], now: new Date('2027-01-22T09:00:00Z') })).toMatchObject({ unusedDays: 24, refundCents: Math.round((2997 * 24) / 31) });
  });

  it('uses the first paid renewal on or after the move; ignores earlier, unpaid, zero and non-renewal invoices', () => {
    const invoices = [
      invoice({ id: 'in_old', amount_paid: 999, created: s('2026-12-15T10:00:00Z') }),
      invoice({ id: 'in_manual', billing_reason: 'manual', created: s('2027-01-10T10:00:00Z') }),
      invoice({ id: 'in_zero', amount_paid: 0, created: s('2027-01-11T10:00:00Z') }),
      invoice({ id: 'in_open', status: 'open', created: s('2027-01-12T10:00:00Z') }),
      invoice({ id: 'in_second', created: s('2027-02-15T10:00:00Z'), lines: { data: [{ period: { start: s('2027-02-15T10:00:00Z'), end: s('2027-03-15T10:00:00Z') } }] } }),
      invoice(),
    ];
    // Within 14 days of the second increased charge but not of the first: nothing.
    expect(priceIncreaseRefund({ metadata: moved, invoices, now: new Date('2027-02-16') })).toBeNull();
    expect(priceIncreaseRefund({ metadata: moved, invoices, now: new Date('2027-01-16T10:00:00Z') })?.amountCents).toBe(2997);
  });

  it('counts the 14 days in calendar days: the whole fourteenth day after the charge is inside, wherever the subscriber lives', () => {
    // Charged 2027-01-15 10:00 UTC. The fourteenth day after is January 29.
    const owed = (iso: string) => priceIncreaseRefund({ metadata: moved, invoices: [invoice()], now: new Date(iso) });
    // Later in the day than the charge was, on day 14: still inside.
    expect(owed('2027-01-29T18:00:00Z')).toMatchObject({ unusedDays: 16, refundCents: Math.round((2997 * 16) / 31) });
    // For a subscriber in UTC+14 the charge fell on January 16, so their day 14 ends at 2027-01-30 10:00 UTC.
    expect(owed('2027-01-30T09:59:59Z')).not.toBeNull();
    expect(owed('2027-01-30T10:00:00Z')).toBeNull();
    expect(owed('2027-02-02T00:00:00Z')).toBeNull();
  });

  it('falls back to the subscription period when the invoice line has none', () => {
    const refund = priceIncreaseRefund({
      metadata: moved,
      invoices: [invoice({ lines: { data: [] } })],
      now: new Date('2027-01-15T10:00:00Z'),
      fallbackPeriod: { start: s('2027-01-15T10:00:00Z'), end: s('2027-02-14T10:00:00Z') },
    });
    expect(refund).toMatchObject({ periodDays: 30, unusedDays: 30 });
  });
});
