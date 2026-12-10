// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import { PRICE_MIGRATED_KEY, PRICE_NOTICE_SENT_KEY } from '@/lib/subscription/price-migration';
import { migrationTable, redactStripeIds, runPriceMigration, type MigrationStripe } from '@/lib/subscription/price-migration-run';

const legacyMonthly = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };

function sub(id: string, metadata: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return { id, status: 'active', cancel_at_period_end: false, metadata, currency: 'usd', items: { data: [{ id: `si_${id}`, price: legacyMonthly }] }, ...extra } as any;
}

function fakeStripe(subs: any[]) {
  const update = vi.fn(async () => ({}));
  const stripe = {
    subscriptions: {
      list: (params: { status?: string }) => ({ async *[Symbol.asyncIterator]() { for (const s of subs) if (!params.status || s.status === params.status) yield s; } }),
      update,
    },
    prices: { list: vi.fn(), create: vi.fn(), retrieve: vi.fn() },
  } as unknown as MigrationStripe;
  return { stripe, update };
}

const priceFor = vi.fn(async () => 'price_new_monthly');

describe('runPriceMigration', () => {
  const notified = () => sub('sub_1AAAAAAAAAAAAAa', { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' });

  it('moves nothing before the notice period ends, even when applying', async () => {
    const { stripe, update } = fakeStripe([notified()]);
    const report = await runPriceMigration({ stripe, apply: true, now: new Date('2027-01-06T23:00:00Z'), priceFor });
    expect(report.counts.skip).toBe(1);
    expect(report.moved).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('moves a notified subscription once the period has passed: new price, no proration, stamped', async () => {
    const { stripe, update } = fakeStripe([notified(), sub('sub_cancel', { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' }, { cancel_at_period_end: true })]);
    const report = await runPriceMigration({ stripe, apply: true, now: new Date('2027-01-07T15:15:00Z'), priceFor });
    expect(report.moved).toBe(1);
    expect(report.failed).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', {
      items: [{ id: 'si_sub_1AAAAAAAAAAAAAa', price: 'price_new_monthly' }],
      proration_behavior: 'none',
      metadata: { [PRICE_MIGRATED_KEY]: '2027-01-07' },
    });
    expect(report.rows.find((r) => r.subscriptionId === 'sub_1AAAAAAAAAAAAAa')?.result).toBe('moved');
  });

  it('is idempotent: a moved subscription is skipped on the next day', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', { [PRICE_NOTICE_SENT_KEY]: '2026-12-08', [PRICE_MIGRATED_KEY]: '2027-01-07' })]);
    const report = await runPriceMigration({ stripe, apply: true, now: new Date('2027-01-08'), priceFor });
    expect(update).not.toHaveBeenCalled();
    expect(report.rows[0].decision.reason).toBe('already moved on 2027-01-07');
  });

  it('a dry run decides but never writes', async () => {
    const { stripe, update } = fakeStripe([notified()]);
    const report = await runPriceMigration({ stripe, apply: false, now: new Date('2027-02-01'), priceFor });
    expect(report.counts.migrate).toBe(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('counts a Stripe failure without stopping the others, and the table shows ids by suffix only', async () => {
    const { stripe, update } = fakeStripe([notified(), sub('sub_1BBBBBBBBBBBBBb', { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' })]);
    update.mockRejectedValueOnce(new Error('card_declined: No such subscription: sub_1AAAAAAAAAAAAAa')).mockResolvedValueOnce({});
    const report = await runPriceMigration({ stripe, apply: true, now: new Date('2027-02-01'), priceFor });
    expect(report.moved).toBe(1);
    expect(report.failed).toBe(1);
    const table = migrationTable(report);
    expect(table).toContain('failed: card_declined');
    expect(table).not.toContain('sub_1AAAAAAAAAAAAAa');
    expect(table).toContain('sub_…AAAAAa');
    expect(redactStripeIds('No such subscription_item: si_1QxYzAbCdEf; price price_1Uk2 ok')).toBe('No such subscription_item: si_…AbCdEf; price price_1Uk2 ok');
    expect(table).toContain('sub_1BBBBBBBBBBBBBb'.slice(-6));
  });
});
