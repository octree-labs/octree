import { describe, it, expect } from 'vitest';

import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import {
  PRICE_MIGRATED_KEY,
  PRICE_CHANGE_ACK_KEY,
  PRICE_NOTICE_SENT_KEY,
  PRICE_REMINDER_FOR_KEY,
  PRICE_REMINDER_RESEND_ID_KEY,
  PRICE_REMINDER_SENT_KEY,
  billingPeriodLabel,
  migrateDecision,
  noticeDecision,
  priceChangeEffectiveDate,
  priceChangeTarget,
  type SubscriptionLike,
} from '@/lib/subscription/price-migration';

const legacyMonthly = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } as any;
const tier2Monthly = { id: 'price_t2', lookup_key: 'octree_pro_monthly__tier2', metadata: { octree_plan: 'octree_pro_monthly', octree_price_tier: 'tier2' }, unit_amount: 599, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } as any;
const annual = { id: 'price_a', lookup_key: 'octree_pro_annual', unit_amount: 7900, currency: 'usd', recurring: { interval: 'year', interval_count: 1 } } as any;
const cadLegacy = { id: 'price_cad', unit_amount: 1000, currency: 'cad', recurring: { interval: 'month', interval_count: 1 } } as any;

function sub(price: any, overrides: Partial<SubscriptionLike> = {}): SubscriptionLike {
  return { id: 'sub_1', status: 'active', cancel_at_period_end: false, metadata: {}, items: { data: [{ id: 'si_1', price }] }, ...overrides };
}

describe('priceChangeTarget', () => {
  it('maps the pre-lookup-key $9.99 price and keyed prices to the current list price of the same plan and tier', () => {
    expect(priceChangeTarget(legacyMonthly)).toMatchObject({ lookupKey: 'octree_pro_monthly', tier: 'standard', plan: 'monthly', newAmountCents: 2997 });
    expect(priceChangeTarget(tier2Monthly)).toMatchObject({ lookupKey: 'octree_pro_monthly', tier: 'tier2', newAmountCents: 1797 });
    expect(priceChangeTarget(annual)).toMatchObject({ lookupKey: 'octree_pro_annual', tier: 'standard', newAmountCents: 23700 });
    expect(priceChangeTarget({ id: 'p', lookup_key: 'octree_semester_pass__tier3' })).toMatchObject({ tier: 'tier3', newAmountCents: 3600 });
  });

  it('is null for one-off prices, the retired weekly plan and other products', () => {
    expect(priceChangeTarget({ id: 'p', lookup_key: 'octree_credits_100' })).toBeNull();
    expect(priceChangeTarget({ id: STRIPE_PRICE_IDS.pro })).toBeNull();
    expect(priceChangeTarget({ id: 'price_other_product' })).toBeNull();
    expect(priceChangeTarget(null)).toBeNull();
  });
});

describe('noticeDecision', () => {
  it('notifies an active USD subscriber below the new price exactly once', () => {
    expect(noticeDecision(sub(legacyMonthly))).toMatchObject({ action: 'notify', target: { newAmountCents: 2997 } });
    expect(noticeDecision(sub(tier2Monthly))).toMatchObject({ action: 'notify', target: { newAmountCents: 1797 } });
    expect(noticeDecision(sub(legacyMonthly, { metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' } }))).toMatchObject({ action: 'skip', reason: 'notice sent on 2026-12-08' });
  });

  it('skips cancelling, non-active, already-moved, already-repriced and non-Octree subscriptions', () => {
    expect(noticeDecision(sub(legacyMonthly, { cancel_at_period_end: true })).action).toBe('skip');
    expect(noticeDecision(sub(legacyMonthly, { status: 'past_due' })).action).toBe('skip');
    expect(noticeDecision(sub(legacyMonthly, { metadata: { [PRICE_MIGRATED_KEY]: '2027-01-08' } })).action).toBe('skip');
    expect(noticeDecision(sub({ ...annual, unit_amount: 23700 })).reason).toBe('already at or above the new price');
    expect(noticeDecision(sub({ id: 'price_other' }))).toMatchObject({ action: 'skip', reason: 'not an Octree Pro plan' });
  });

  it('leaves non-USD and multi-item subscriptions to the owner', () => {
    // The CAD legacy price has no lookup key, so it is not even recognised as a plan; a keyed CAD price would be.
    expect(noticeDecision(sub(cadLegacy)).action).toBe('skip');
    expect(noticeDecision(sub({ ...legacyMonthly, currency: 'cad' }))).toMatchObject({ action: 'needs-owner', reason: 'cad subscription, list prices are usd' });
    const two = sub(legacyMonthly);
    two.items.data.push({ id: 'si_2', price: annual });
    expect(noticeDecision(two)).toMatchObject({ action: 'needs-owner', reason: '2 items' });
  });
});

/** Unix seconds of a renewal at 10:00 UTC on `day`. */
const at = (day: string) => Date.parse(`${day}T10:00:00Z`) / 1000;
/** Notified on `date`, renewing on 2027-01-15, with an in-window follow-up for that renewal. */
const reminded = (date = '2026-12-08', extra: Record<string, string> = {}) => ({
  [PRICE_NOTICE_SENT_KEY]: date,
  [PRICE_REMINDER_SENT_KEY]: '2027-01-02',
  [PRICE_REMINDER_FOR_KEY]: '2027-01-15',
  [PRICE_REMINDER_RESEND_ID_KEY]: 'em_reminder',
  ...extra,
});

describe('migrateDecision', () => {
  const notified = (date: string) => sub(legacyMonthly, { current_period_end: at('2027-01-15'), metadata: reminded(date) });

  it('moves only after the 30-day notice period', () => {
    expect(migrateDecision(notified('2026-12-08'), new Date('2027-01-06T12:00:00Z'))).toMatchObject({ action: 'skip', reason: 'notice period ends 2027-01-07' });
    expect(migrateDecision(notified('2026-12-08'), new Date('2027-01-07T00:00:00Z'))).toMatchObject({ action: 'migrate', target: { lookupKey: 'octree_pro_monthly', tier: 'standard' } });
    expect(migrateDecision(notified('2026-12-08'), new Date('2027-02-01T00:00:00Z')).action).toBe('migrate');
  });

  it('hands a notified subscription whose price is no longer recognised to the owner instead of skipping it', () => {
    const unknownPrice = { id: 'price_unknown', unit_amount: 999, currency: 'usd' };
    const notified = { id: 'sub_x', status: 'active', cancel_at_period_end: false, metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' }, items: { data: [{ id: 'si_x', price: unknownPrice }] } } as any;
    expect(migrateDecision(notified, new Date('2027-02-01'))).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('notified on 2026-12-08') });
    expect(noticeDecision(notified)).toMatchObject({ action: 'needs-owner' });
    const unnotified = { ...notified, metadata: {} };
    expect(migrateDecision(unnotified, new Date('2027-02-01'))).toMatchObject({ action: 'skip', reason: 'not an Octree Pro plan' });
    const moved = { ...notified, metadata: { ...notified.metadata, [PRICE_MIGRATED_KEY]: '2027-01-07' } };
    expect(migrateDecision(moved, new Date('2027-02-01'))).toMatchObject({ action: 'skip', reason: 'already moved on 2027-01-07' });
  });

  it('leaves multi-item, tiered-price and acknowledged subscriptions as the rules say', () => {
    const legacy = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd' };
    const base = { id: 'sub_m', status: 'active', cancel_at_period_end: false, metadata: {} } as any;
    // The non-Pro item first: still the owner's, never a silent skip.
    const twoItems = { ...base, items: { data: [{ id: 'si_1', price: { id: 'price_credits', unit_amount: 500, currency: 'usd' } }, { id: 'si_2', price: legacy }] } };
    expect(noticeDecision(twoItems)).toMatchObject({ action: 'needs-owner', reason: '2 items' });
    const tiered = { ...base, items: { data: [{ id: 'si_1', price: { ...legacy, unit_amount: null } }] } };
    expect(noticeDecision(tiered)).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('unit_amount') });
    const acked = { ...base, metadata: { [PRICE_CHANGE_ACK_KEY]: 'left at cad 10' }, items: { data: [{ id: 'si_1', price: { id: 'price_cad', unit_amount: 1000, currency: 'cad' } }] } };
    expect(noticeDecision(acked)).toMatchObject({ action: 'skip', reason: 'acknowledged by owner (left at cad 10)' });
    expect(migrateDecision(acked, new Date('2027-02-01'))).toMatchObject({ action: 'skip' });
  });

  it('notifies a trial on an old price but moves it only once it is paying', () => {
    const legacy = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd' };
    const trial = { id: 'sub_t', status: 'trialing', cancel_at_period_end: false, metadata: {}, items: { data: [{ id: 'si_1', price: legacy }] } } as any;
    expect(noticeDecision(trial)).toMatchObject({ action: 'notify' });
    const notifiedTrial = { ...trial, metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' } };
    expect(migrateDecision(notifiedTrial, new Date('2027-02-01'))).toMatchObject({ action: 'skip', reason: 'status trialing' });
    const paying = { ...notifiedTrial, status: 'active', current_period_end: at('2027-01-15'), metadata: reminded() };
    expect(migrateDecision(paying, new Date('2027-01-07'))).toMatchObject({ action: 'migrate' });
  });

  it('never moves a subscription that was not notified', () => {
    expect(migrateDecision(sub(legacyMonthly), new Date('2027-03-01'))).toMatchObject({ action: 'needs-owner' });
    expect(migrateDecision(notified('not a date'), new Date('2027-03-01')).action).toBe('needs-owner');
  });

  it('applies the same skips as the notice', () => {
    expect(migrateDecision(sub(legacyMonthly, { cancel_at_period_end: true, metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08' } }), new Date('2027-03-01')).action).toBe('skip');
    expect(migrateDecision(sub(legacyMonthly, { metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08', [PRICE_MIGRATED_KEY]: '2027-01-08' } }), new Date('2027-03-01')).action).toBe('skip');
  });
});

describe('helpers', () => {
  it('computes the effective date 30 days after the notice', () => {
    expect(priceChangeEffectiveDate(new Date('2026-12-08T15:00:00Z')).toISOString().slice(0, 10)).toBe('2027-01-07');
  });

  it('labels billing periods for copy', () => {
    expect(billingPeriodLabel({ interval: 'month', interval_count: 1 } as any)).toBe('month');
    expect(billingPeriodLabel({ interval: 'year', interval_count: 1 } as any)).toBe('year');
    expect(billingPeriodLabel({ interval: 'month', interval_count: 4 } as any)).toBe('4 months');
    expect(billingPeriodLabel(null)).toBe('period');
  });
});
