import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));
// Eligibility never asks Stripe: any Stripe call from these modules fails the test.
vi.mock('@/lib/stripe', () => ({
  stripe: new Proxy({}, { get: () => { throw new Error('eligibility must not call Stripe'); } }),
}));

import { PRO_TRIAL_DAYS } from '@/data/constants';
import { introOffersForUser, resolveIntroOffers } from '@/lib/first-purchase-offer-server';
import { unlimitedEditEmails } from '@/lib/paywall';
import { isTrialPlan, trialDaysFor, trialDaysFromEnv, trialEndsAt, type TrialRow } from '@/lib/trial';

const NOW = new Date('2026-12-26T12:00:00Z');
const ON = { env: {} };

/** Someone on the onboarding plan step: a row, nothing bought, onboarding not finished. */
function planStepRow(overrides: Partial<TrialRow> = {}): TrialRow {
  return {
    is_pro: false,
    subscription_status: 'inactive',
    stripe_customer_id: null,
    stripe_subscription_id: null,
    current_period_end: null,
    edit_credits: 0,
    generation_credits: 0,
    onboarding_completed: false,
    ...overrides,
  };
}

function ledgerAdmin(rows: { credit?: unknown[]; generation?: unknown[]; error?: boolean } = {}) {
  const from = vi.fn((table: string) => ({
    select: () => ({
      eq: () => ({
        limit: async () =>
          rows.error
            ? { data: null, error: { message: 'boom' } }
            : { data: table === 'credit_purchases' ? (rows.credit ?? []) : (rows.generation ?? []), error: null },
      }),
    }),
  }));
  return { from } as any;
}

describe('isTrialPlan', () => {
  it('is the monthly and annual plans only', () => {
    expect(isTrialPlan('monthly')).toBe(true);
    expect(isTrialPlan('annual')).toBe(true);
  });

  it.each(['semester', 'weekly', 'deadline_pass', 'credits_100', 'generation_1', 'export', '', null, undefined, 7])(
    'is false for %j: those charge today',
    (plan) => {
      expect(isTrialPlan(plan)).toBe(false);
    }
  );
});

describe('trialDaysFromEnv', () => {
  it('is on by default', () => {
    expect(PRO_TRIAL_DAYS).toBe(7);
    expect(trialDaysFromEnv({})).toBe(7);
    expect(trialDaysFromEnv({ ONBOARDING_TRIAL_ENABLED: 'true' })).toBe(7);
  });

  it('is switched off only by the exact value false', () => {
    expect(trialDaysFromEnv({ ONBOARDING_TRIAL_ENABLED: 'false' })).toBe(0);
    expect(trialDaysFromEnv({ ONBOARDING_TRIAL_ENABLED: '0' })).toBe(7);
    expect(trialDaysFromEnv({ ONBOARDING_TRIAL_ENABLED: '' })).toBe(7);
  });
});

describe('trialDaysFor: who gets the trial', () => {
  it('a new account on the plan step gets it', () => {
    expect(trialDaysFor(planStepRow(), NOW, ON)).toBe(7);
    expect(trialDaysFor(planStepRow({ subscription_status: null, onboarding_completed: null }), NOW, ON)).toBe(7);
  });

  it('nobody gets it with the switch off', () => {
    expect(trialDaysFor(planStepRow(), NOW, { env: { ONBOARDING_TRIAL_ENABLED: 'false' } })).toBe(0);
  });

  it('an account with no row gets none', () => {
    expect(trialDaysFor(null, NOW, ON)).toBe(0);
    expect(trialDaysFor(undefined, NOW, ON)).toBe(0);
  });

  it('an account that finished onboarding gets none: it is past the plan step', () => {
    expect(trialDaysFor(planStepRow({ onboarding_completed: true }), NOW, ON)).toBe(0);
  });

  it.each<[string, Partial<TrialRow>]>([
    // What a started trial leaves behind (the webhook writes all three).
    ['a started trial: Stripe customer on the row', { stripe_customer_id: 'cus_1' }],
    ['a started trial: subscription on the row', { stripe_subscription_id: 'sub_1' }],
    ['a trial in progress', { is_pro: true, subscription_status: 'trialing', stripe_subscription_id: 'sub_1' }],
    ['a cancelled trial', { subscription_status: 'canceled', stripe_customer_id: 'cus_1' }],
    ['a paying subscriber', { is_pro: true, subscription_status: 'active' }],
    ['a past-due subscriber', { subscription_status: 'past_due' }],
    ['a Deadline Pass, running or not', { pro_until: '2026-12-01T00:00:00Z' } as Partial<TrialRow>],
    ['edit credits bought', { edit_credits: 100 }],
    ['generation credits bought', { generation_credits: 1 }],
  ])('no second trial and none after a purchase: %s', (_label, overrides) => {
    expect(trialDaysFor(planStepRow(overrides), NOW, ON)).toBe(0);
  });

  it('an allowlisted or already-unlimited account gets none', () => {
    expect(trialDaysFor(planStepRow(), NOW, { ...ON, hasUnlimited: true })).toBe(0);
    expect(trialDaysFor(planStepRow({ subscription_status: 'unlimited' }), NOW, ON)).toBe(0);
  });

  it('a one-off purchase in the ledgers rules it out', () => {
    expect(trialDaysFor(planStepRow(), NOW, { ...ON, hasPurchaseHistory: true })).toBe(0);
  });
});

describe('trialEndsAt', () => {
  it('is the first charge: the given number of days after the start', () => {
    expect(trialEndsAt(7, NOW).toISOString()).toBe('2027-01-02T12:00:00.000Z');
    expect(trialEndsAt(3, NOW).toISOString()).toBe('2026-12-29T12:00:00.000Z');
  });
});

describe('resolveIntroOffers: the trial and the discount rest on one rule', () => {
  it('a first-time buyer on the plan step is offered both; the checkout takes one', async () => {
    await expect(resolveIntroOffers(ledgerAdmin(), 'u1', planStepRow(), { now: NOW, env: {} })).resolves.toEqual({
      firstPurchase: true,
      offer: 'welcome30',
      trialDays: 7,
    });
  });

  it('each has its own switch', async () => {
    await expect(
      resolveIntroOffers(ledgerAdmin(), 'u1', planStepRow(), { now: NOW, env: { ONBOARDING_TRIAL_ENABLED: 'false' } })
    ).resolves.toEqual({ firstPurchase: true, offer: 'welcome30', trialDays: 0 });
    await expect(
      resolveIntroOffers(ledgerAdmin(), 'u1', planStepRow(), { now: NOW, env: { FIRST_PURCHASE_OFFER_ENABLED: 'false' } })
    ).resolves.toEqual({ firstPurchase: true, offer: null, trialDays: 7 });
  });

  it('past the plan step: the discount still, no trial', async () => {
    await expect(
      resolveIntroOffers(ledgerAdmin(), 'u1', planStepRow({ onboarding_completed: true }), { now: NOW, env: {} })
    ).resolves.toEqual({ firstPurchase: true, offer: 'welcome30', trialDays: 0 });
  });

  it('a one-off purchase in the ledgers means neither', async () => {
    await expect(
      resolveIntroOffers(ledgerAdmin({ credit: [{ id: 'c1' }] }), 'u1', planStepRow(), { now: NOW, env: {} })
    ).resolves.toEqual({ firstPurchase: false, offer: null, trialDays: 0 });
  });

  it('does not read the ledgers for a row that already bought something', async () => {
    const admin = ledgerAdmin();

    await expect(
      resolveIntroOffers(admin, 'u1', planStepRow({ stripe_subscription_id: 'sub_1' }), { now: NOW, env: {} })
    ).resolves.toEqual({ firstPurchase: false, offer: null, trialDays: 0 });
    expect(admin.from).not.toHaveBeenCalled();
  });

  it('fails closed on a ledger error: no trial, and it says the answer is unknown', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      resolveIntroOffers(ledgerAdmin({ error: true }), 'u1', planStepRow(), { now: NOW, env: {} })
    ).resolves.toEqual({ firstPurchase: false, offer: null, trialDays: 0, failed: true });
  });
});

describe('introOffersForUser (GET /api/offer, /buy)', () => {
  const user = { id: 'u1', email: 'new@example.com' };

  function sessionClient(row: TrialRow | null, error: unknown = null) {
    const maybeSingle = vi.fn(async () => ({ data: row, error }));
    const from = vi.fn(() => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }));
    return { from } as any;
  }

  it('reads the user_usage row once and offers the trial to a first-time buyer', async () => {
    const supabase = sessionClient(planStepRow());
    const admin = ledgerAdmin();

    const offers = await introOffersForUser(supabase, () => admin, user, NOW);

    expect(offers).toMatchObject({ firstPurchase: true, trialDays: 7 });
    expect(supabase.from).toHaveBeenCalledTimes(1);
    expect(supabase.from).toHaveBeenCalledWith('user_usage');
  });

  it('never creates the service client for an account that already bought something', async () => {
    const getAdmin = vi.fn();

    const offers = await introOffersForUser(sessionClient(planStepRow({ stripe_customer_id: 'cus_1' })), getAdmin, user, NOW);

    expect(offers).toEqual({ firstPurchase: false, offer: null, trialDays: 0 });
    expect(getAdmin).not.toHaveBeenCalled();
  });

  it('an allowlisted email gets no trial', async () => {
    const offers = await introOffersForUser(
      sessionClient(planStepRow()),
      () => ledgerAdmin(),
      { id: 'u1', email: unlimitedEditEmails[0] },
      NOW
    );

    expect(offers.trialDays).toBe(0);
  });

  it('never throws: a failed read is no trial', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      introOffersForUser(sessionClient(null, { message: 'db down' }), () => ledgerAdmin(), user, NOW)
    ).resolves.toEqual({ firstPurchase: false, offer: null, trialDays: 0, failed: true });
  });
});
