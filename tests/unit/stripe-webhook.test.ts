import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Stripe from 'stripe';

import {
  describeCheckoutSessionTrial,
  invoiceSubscription,
  isOctreeCheckoutSession,
  isOctreeSubscription,
  isTrialStartSession,
  generationCreditsFromSession,
  grantGenerationCredits,
  recordStripeEvent,
  trackPurchaseFromCheckoutSession,
  trackPurchaseFromTrialConversion,
  trialConversionCandidate,
  trialConversionFromInvoice,
  trialStartedBySession,
} from '@/lib/stripe-webhook';
import { trackRedditConversion } from '@/lib/reddit-capi';

vi.mock('@/lib/reddit-capi', () => ({
  trackRedditConversion: vi.fn().mockResolvedValue(undefined),
}));

const mockedTrack = vi.mocked(trackRedditConversion);

function makeSession(overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
  return {
    id: 'cs_test_123',
    object: 'checkout.session',
    mode: 'subscription',
    payment_status: 'paid',
    amount_total: 999,
    currency: 'usd',
    customer_email: null,
    customer_details: { email: 'buyer@example.com' } as Stripe.Checkout.Session.CustomerDetails,
    metadata: { user_id: 'user-1' },
    ...overrides,
  } as Stripe.Checkout.Session;
}

function makeSupabase(insertResult: { error: any } | Error) {
  const insert =
    insertResult instanceof Error
      ? vi.fn().mockRejectedValue(insertResult)
      : vi.fn().mockResolvedValue(insertResult);
  const from = vi.fn().mockReturnValue({ insert });
  return { client: { from } as any, insert, from };
}

describe('trackPurchaseFromCheckoutSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends a Reddit Purchase with the session id, email, value and currency when paid', async () => {
    const handled = await trackPurchaseFromCheckoutSession(makeSession());

    expect(handled).toBe(true);
    expect(mockedTrack).toHaveBeenCalledTimes(1);
    expect(mockedTrack).toHaveBeenCalledWith({
      eventName: 'Purchase',
      conversionId: 'cs_test_123',
      email: 'buyer@example.com',
      externalId: 'user-1',
      value: 9.99,
      currency: 'USD',
    });
  });

  it('falls back to customer_email when customer_details has no email', async () => {
    await trackPurchaseFromCheckoutSession(
      makeSession({ customer_details: null, customer_email: 'fallback@example.com' })
    );

    expect(mockedTrack.mock.calls[0][0].email).toBe('fallback@example.com');
  });

  it('still sends when there is no email, no metadata, no amount and no currency', async () => {
    const handled = await trackPurchaseFromCheckoutSession(
      makeSession({
        customer_details: null,
        customer_email: null,
        metadata: null,
        amount_total: null,
        currency: null,
      })
    );

    expect(handled).toBe(true);
    expect(mockedTrack).toHaveBeenCalledWith({
      eventName: 'Purchase',
      conversionId: 'cs_test_123',
      email: undefined,
      externalId: undefined,
      value: undefined,
      currency: undefined,
    });
  });

  it('handles a one-off payment-mode session the same way', async () => {
    await expect(
      trackPurchaseFromCheckoutSession(makeSession({ mode: 'payment', subscription: null }))
    ).resolves.toBe(true);
    expect(mockedTrack).toHaveBeenCalledTimes(1);
  });

  it.each(['unpaid', 'no_payment_required'] as const)(
    'does not send anything when payment_status is %s',
    async (payment_status) => {
      const handled = await trackPurchaseFromCheckoutSession(makeSession({ payment_status }));

      expect(handled).toBe(false);
      expect(mockedTrack).not.toHaveBeenCalled();
    }
  );

  it('does not send a Purchase for a trial start, which Stripe reports as paid with a zero total', async () => {
    const handled = await trackPurchaseFromCheckoutSession(makeSession(TRIAL_START));

    expect(handled).toBe(false);
    expect(mockedTrack).not.toHaveBeenCalled();
  });

  it('still sends a zero-total subscription session that is not a free trial, as before (a Deadline Pass deferral)', async () => {
    const handled = await trackPurchaseFromCheckoutSession(
      makeSession({ amount_total: 0, metadata: { app: 'octree', user_id: 'user-1', plan: 'monthly' } })
    );

    expect(handled).toBe(true);
    expect(mockedTrack).toHaveBeenCalledTimes(1);
    expect(mockedTrack.mock.calls[0][0]).toMatchObject({ eventName: 'Purchase', value: 0 });
  });
});

/**
 * What Stripe sends for a Checkout Session completed with the 7-day trial,
 * as read from a test-mode session on 2026-12-26: `paid`, total 0.
 */
const TRIAL_START: Partial<Stripe.Checkout.Session> = {
  payment_status: 'paid',
  amount_subtotal: 0,
  amount_total: 0,
  metadata: { app: 'octree', user_id: 'user-1', plan: 'monthly', trial_days: '7' },
};

describe('isTrialStartSession', () => {
  it('is true for the session Stripe sends for a trial start: paid, total 0, metadata.trial_days', () => {
    expect(isTrialStartSession(makeSession(TRIAL_START))).toBe(true);
  });

  it('is true whichever settled status Stripe uses for it', () => {
    expect(isTrialStartSession(makeSession({ ...TRIAL_START, payment_status: 'no_payment_required' }))).toBe(true);
  });

  it('is false for an ordinary paid subscription checkout', () => {
    expect(isTrialStartSession(makeSession())).toBe(false);
    expect(
      isTrialStartSession(makeSession({ metadata: { app: 'octree', user_id: 'user-1', plan: 'annual' }, amount_total: 23700 }))
    ).toBe(false);
  });

  it('is false for a zero-total subscription without trial_days: a Deadline Pass deferral or a 100% code', () => {
    expect(
      isTrialStartSession(makeSession({ amount_total: 0, metadata: { app: 'octree', user_id: 'user-1', plan: 'monthly' } }))
    ).toBe(false);
  });

  it('is false when money was charged, even if the metadata names a trial', () => {
    expect(isTrialStartSession(makeSession({ ...TRIAL_START, amount_total: 2997 }))).toBe(false);
  });

  it('is false for an unpaid session and for a one-off payment', () => {
    expect(isTrialStartSession(makeSession({ ...TRIAL_START, payment_status: 'unpaid' }))).toBe(false);
    expect(isTrialStartSession(makeSession({ ...TRIAL_START, mode: 'payment' }))).toBe(false);
  });

  it.each(['0', '-3', 'seven', ''])('is false when trial_days is %j', (trial_days) => {
    expect(
      isTrialStartSession(makeSession({ ...TRIAL_START, metadata: { app: 'octree', user_id: 'user-1', trial_days } }))
    ).toBe(false);
  });
});

describe('describeCheckoutSessionTrial', () => {
  const monthlyPrice = {
    id: 'price_monthly',
    lookup_key: 'octree_pro_monthly',
    unit_amount: 2997,
    currency: 'usd',
    recurring: { interval: 'month', interval_count: 1 },
  };
  const stripeWith = (price: unknown) =>
    ({ checkout: { sessions: { listLineItems: vi.fn().mockResolvedValue({ data: price ? [{ price }] : [] }) } } }) as any;

  it("describes the trial with the plan's price, not the session total of 0", async () => {
    const trial = await describeCheckoutSessionTrial(
      stripeWith(monthlyPrice),
      makeSession({
        ...TRIAL_START,
        metadata: { ...TRIAL_START.metadata, source: 'onboarding', offer_variant: 'offer_v2', offer_enrolled: '1' },
      })
    );

    expect(trial).toEqual({
      plan: 'monthly',
      interval: 'month',
      trial_days: 7,
      amount: 29.97,
      currency: 'USD',
      source: 'onboarding',
      offer_variant: 'offer_v2',
    });
  });

  it('falls back to the plan in the metadata when the line item cannot be read', async () => {
    const trial = await describeCheckoutSessionTrial(stripeWith(null), makeSession(TRIAL_START));

    expect(trial).toMatchObject({ plan: 'monthly', interval: 'unknown', trial_days: 7, amount: null, currency: 'USD' });
  });

  it('is null for a paid checkout and for a zero-total session without the trial', async () => {
    const stripe = stripeWith(monthlyPrice);

    await expect(describeCheckoutSessionTrial(stripe, makeSession())).resolves.toBeNull();
    await expect(
      describeCheckoutSessionTrial(stripe, makeSession({ amount_total: 0, metadata: { app: 'octree', user_id: 'user-1' } }))
    ).resolves.toBeNull();
    expect(stripe.checkout.sessions.listLineItems).not.toHaveBeenCalled();
  });
});

describe('trialStartedBySession (the /success page)', () => {
  const TRIAL_ENDS = 1_798_917_111;
  const trialing = { id: 'sub_trial', object: 'subscription', status: 'trialing', trial_end: TRIAL_ENDS };
  const lineItems = (price: unknown) => ({ object: 'list', data: [{ id: 'li_1', price }] });
  const monthly = { id: 'price_m', unit_amount: 2997, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };

  /** The session as /success retrieves it: expanded subscription and line items. */
  const completed = (overrides: Record<string, unknown> = {}) =>
    makeSession({ ...TRIAL_START, subscription: trialing, line_items: lineItems(monthly), ...overrides } as any);

  it('reads the trial from the session Stripe returns for a trial start (paid, total 0)', () => {
    expect(trialStartedBySession(completed())).toEqual({
      days: 7,
      endIso: new Date(TRIAL_ENDS * 1000).toISOString(),
      charge: '$29.97 a month',
    });
  });

  it.each([
    ['a year', { id: 'price_y', unit_amount: 23700, currency: 'usd', recurring: { interval: 'year', interval_count: 1 } }, '$237 a year'],
    ['several months', { id: 'price_s', unit_amount: 8700, currency: 'usd', recurring: { interval: 'month', interval_count: 4 } }, '$87 every 4 months'],
  ])('words a price billed every %s', (_label, price, charge) => {
    expect(trialStartedBySession(completed({ line_items: lineItems(price) }))?.charge).toBe(charge);
  });

  it('leaves the charge out when the price is not a known USD recurring one', () => {
    const cad = { ...monthly, currency: 'cad' };

    expect(trialStartedBySession(completed({ line_items: lineItems(cad) }))?.charge).toBeNull();
    expect(trialStartedBySession(completed({ line_items: undefined }))?.charge).toBeNull();
  });

  it('is null for an ordinary paid checkout: the page keeps its payment copy', () => {
    const active = { ...trialing, status: 'active', trial_end: null };

    expect(trialStartedBySession(makeSession({ subscription: active, line_items: lineItems(monthly) } as any))).toBeNull();
  });

  it('is null once the trial was cancelled or has converted', () => {
    expect(trialStartedBySession(completed({ subscription: { ...trialing, status: 'canceled' } }))).toBeNull();
    expect(trialStartedBySession(completed({ subscription: { ...trialing, status: 'active' } }))).toBeNull();
  });

  it('is null when the subscription was not expanded', () => {
    expect(trialStartedBySession(completed({ subscription: 'sub_trial' }))).toBeNull();
    expect(trialStartedBySession(completed({ subscription: null }))).toBeNull();
  });

  it('is null for a subscription that only defers its first charge (bought during a Deadline Pass)', () => {
    expect(
      trialStartedBySession(completed({ metadata: { app: 'octree', user_id: 'user-1', plan: 'monthly' } }))
    ).toBeNull();
  });
});

/**
 * The first invoice after a 7-day trial, in the shape the production
 * endpoint receives (API 2025-12-15.clover), as read from a test-mode
 * subscription run through a test clock on 2026-12-26: the invoice's own
 * period is the trial, its line bills the month that starts at the trial
 * end, and the subscription with a copy of its metadata is under `parent`.
 */
const TRIAL_START_AT = 1_798_312_815;
const TRIAL_END_AT = TRIAL_START_AT + 7 * 86_400;
const TRIAL_METADATA = { app: 'octree', plan: 'monthly', trial_days: '7', user_id: 'user-1' };

function firstInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'in_first',
    object: 'invoice',
    status: 'paid',
    billing_reason: 'subscription_cycle',
    amount_due: 2997,
    amount_paid: 2997,
    currency: 'usd',
    customer_email: 'buyer@example.com',
    period_start: TRIAL_START_AT,
    period_end: TRIAL_END_AT,
    lines: {
      object: 'list',
      data: [
        {
          id: 'il_1',
          object: 'line_item',
          amount: 2997,
          metadata: TRIAL_METADATA,
          period: { start: TRIAL_END_AT, end: TRIAL_END_AT + 31 * 86_400 },
        },
      ],
    },
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: { subscription: 'sub_trial', metadata: TRIAL_METADATA },
    },
    ...overrides,
  } as any;
}

function trialSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_trial',
    object: 'subscription',
    status: 'active',
    trial_start: TRIAL_START_AT,
    trial_end: TRIAL_END_AT,
    metadata: TRIAL_METADATA,
    items: {
      object: 'list',
      data: [
        {
          id: 'si_1',
          price: {
            id: 'price_monthly',
            lookup_key: 'octree_pro_monthly',
            unit_amount: 2997,
            currency: 'usd',
            recurring: { interval: 'month', interval_count: 1 },
          },
        },
      ],
    },
    ...overrides,
  } as any;
}

describe('invoiceSubscription', () => {
  it('reads the subscription and its metadata copy from parent.subscription_details (current API)', () => {
    expect(invoiceSubscription(firstInvoice())).toEqual({ id: 'sub_trial', metadata: TRIAL_METADATA });
  });

  it('reads the older top-level subscription / subscription_details shape', () => {
    const legacy = firstInvoice({
      parent: undefined,
      subscription: 'sub_trial',
      subscription_details: { metadata: TRIAL_METADATA },
    });

    expect(invoiceSubscription(legacy)).toEqual({ id: 'sub_trial', metadata: TRIAL_METADATA });
  });

  it('takes the id of an expanded subscription', () => {
    const expanded = firstInvoice({ parent: undefined, subscription: { id: 'sub_trial', object: 'subscription' } });

    expect(invoiceSubscription(expanded)).toEqual({ id: 'sub_trial', metadata: null });
  });

  it('is empty for an invoice that bills no subscription', () => {
    expect(invoiceSubscription(firstInvoice({ parent: null }))).toEqual({ id: null, metadata: null });
    expect(invoiceSubscription(firstInvoice({ parent: { type: 'quote_details', subscription_details: null } }))).toEqual({
      id: null,
      metadata: null,
    });
  });
});

describe('trialConversionCandidate', () => {
  it('names the subscription of a paid invoice whose metadata copy shows an Octree trial', () => {
    expect(trialConversionCandidate(firstInvoice())).toBe('sub_trial');
  });

  it('skips the $0 invoice a trial starts with, which is paid too', () => {
    expect(trialConversionCandidate(firstInvoice({ amount_due: 0, amount_paid: 0, billing_reason: 'subscription_create' }))).toBeNull();
  });

  it('skips an invoice that bills no subscription', () => {
    expect(trialConversionCandidate(firstInvoice({ parent: null }))).toBeNull();
  });

  it("skips another product's invoice and an Octree subscription that had no trial", () => {
    const withMetadata = (metadata: Record<string, string>) =>
      firstInvoice({ parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_x', metadata } } });

    expect(trialConversionCandidate(withMetadata({}))).toBeNull();
    expect(trialConversionCandidate(withMetadata({ user_id: 'someone', credits: '50' }))).toBeNull();
    expect(trialConversionCandidate(withMetadata({ app: 'filerenamer', user_id: 'someone', trial_days: '7' }))).toBeNull();
    expect(trialConversionCandidate(withMetadata({ app: 'octree', user_id: 'user-1', plan: 'monthly' }))).toBeNull();
  });

  it('still names the subscription when the payload carries no metadata copy: the lookup decides', () => {
    expect(trialConversionCandidate(firstInvoice({ parent: undefined, subscription: 'sub_trial' }))).toBe('sub_trial');
  });
});

describe('trialConversionFromInvoice', () => {
  it('is the sale for the first invoice after the trial: what was paid, the plan, and the checkout attribution', () => {
    const subscription = trialSubscription({
      metadata: { ...TRIAL_METADATA, source: 'onboarding', offer_variant: 'offer_v2', offer_enrolled: '1' },
    });

    expect(trialConversionFromInvoice(firstInvoice({ amount_paid: 3387 }), subscription)).toEqual({
      plan: 'monthly',
      interval: 'month',
      amount: 33.87,
      currency: 'USD',
      from_trial: true,
      trial_days: 7,
      source: 'onboarding',
      offer_variant: 'offer_v2',
    });
  });

  it('counts a first charge that failed and was paid later: it is the same invoice', () => {
    // Paid 9 days after the trial ended; the line still bills from the trial end.
    expect(trialConversionFromInvoice(firstInvoice(), trialSubscription({ status: 'past_due' }))).toMatchObject({
      from_trial: true,
      amount: 29.97,
    });
  });

  it('is null for every later renewal', () => {
    const nextMonth = TRIAL_END_AT + 31 * 86_400;
    const renewal = firstInvoice({
      id: 'in_second',
      period_start: TRIAL_END_AT,
      period_end: nextMonth,
      lines: { object: 'list', data: [{ id: 'il_2', period: { start: nextMonth, end: nextMonth + 30 * 86_400 } }] },
    });

    expect(trialConversionFromInvoice(renewal, trialSubscription())).toBeNull();
  });

  it('is null for the $0 invoice the trial started with', () => {
    const zero = firstInvoice({
      amount_due: 0,
      amount_paid: 0,
      billing_reason: 'subscription_create',
      lines: { object: 'list', data: [{ id: 'il_0', period: { start: TRIAL_START_AT, end: TRIAL_END_AT } }] },
    });

    expect(trialConversionFromInvoice(zero, trialSubscription({ status: 'trialing' }))).toBeNull();
  });

  it('is null for a subscription bought during a Deadline Pass: no trial_days, it was counted at checkout', () => {
    const passDeferred = trialSubscription({ metadata: { app: 'octree', plan: 'monthly', user_id: 'user-1' } });

    expect(trialConversionFromInvoice(firstInvoice(), passDeferred)).toBeNull();
  });

  it('is null for a subscription that never had a trial end, and for another product', () => {
    expect(trialConversionFromInvoice(firstInvoice(), trialSubscription({ trial_end: null }))).toBeNull();
    expect(
      trialConversionFromInvoice(
        firstInvoice(),
        trialSubscription({ metadata: { app: 'filerenamer', user_id: 'someone', trial_days: '7' } })
      )
    ).toBeNull();
  });

  it('is null when the invoice has no lines to place it', () => {
    expect(trialConversionFromInvoice(firstInvoice({ lines: undefined }), trialSubscription())).toBeNull();
    expect(trialConversionFromInvoice(firstInvoice({ lines: { object: 'list', data: [] } }), trialSubscription())).toBeNull();
  });

  it('allows the billing period to start within an hour of the trial end, not more', () => {
    const startingAt = (start: number) =>
      firstInvoice({ lines: { object: 'list', data: [{ id: 'il_1', period: { start, end: start + 30 * 86_400 } }] } });

    expect(trialConversionFromInvoice(startingAt(TRIAL_END_AT + 3_600), trialSubscription())).not.toBeNull();
    expect(trialConversionFromInvoice(startingAt(TRIAL_END_AT + 3_601), trialSubscription())).toBeNull();
  });

  it('falls back to the plan in the metadata when the subscription carries no price', () => {
    const noPrice = trialSubscription({ items: { object: 'list', data: [] } });

    expect(trialConversionFromInvoice(firstInvoice(), noPrice)).toMatchObject({ plan: 'monthly', interval: 'unknown' });
  });
});

describe('trackPurchaseFromTrialConversion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends one Reddit Purchase keyed on the subscription, with what was paid', async () => {
    await trackPurchaseFromTrialConversion(firstInvoice(), trialSubscription(), { amount: 29.97, currency: 'USD' });

    expect(mockedTrack).toHaveBeenCalledTimes(1);
    expect(mockedTrack).toHaveBeenCalledWith({
      eventName: 'Purchase',
      conversionId: 'sub_trial',
      email: 'buyer@example.com',
      externalId: 'user-1',
      value: 29.97,
      currency: 'USD',
    });
  });
});

describe('recordStripeEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true the first time an event id is seen', async () => {
    const { client, from, insert } = makeSupabase({ error: null });

    await expect(recordStripeEvent(client, { id: 'evt_1', type: 'checkout.session.completed' })).resolves.toBe(true);
    expect(from).toHaveBeenCalledWith('stripe_webhook_events');
    expect(insert).toHaveBeenCalledWith({ id: 'evt_1', type: 'checkout.session.completed' });
  });

  it('returns false on a duplicate delivery (unique violation)', async () => {
    const { client } = makeSupabase({ error: { code: '23505', message: 'duplicate key' } });

    await expect(recordStripeEvent(client, { id: 'evt_1', type: 'checkout.session.completed' })).resolves.toBe(false);
  });

  it.each([
    ['Postgres: relation does not exist', { code: '42P01', message: 'relation "stripe_webhook_events" does not exist' }],
    ['PostgREST: table not in schema cache (migration not applied)', { code: 'PGRST205', message: "Could not find the table 'public.stripe_webhook_events' in the schema cache" }],
    ['network failure surfaced as an error object', { code: '', message: 'TypeError: fetch failed' }],
  ])('fails open on any other storage error: %s', async (_label, error) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client } = makeSupabase({ error });

    await expect(recordStripeEvent(client, { id: 'evt_2', type: 'checkout.session.completed' })).resolves.toBe(true);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('fails open when the client throws instead of returning an error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client } = makeSupabase(new Error('boom'));

    await expect(recordStripeEvent(client, { id: 'evt_3', type: 'checkout.session.completed' })).resolves.toBe(true);
    errorSpy.mockRestore();
  });
});

describe('generationCreditsFromSession', () => {
  it('reads the credit count from a paid payment-mode session', () => {
    expect(
      generationCreditsFromSession(
        makeSession({ mode: 'payment', metadata: { user_id: 'user-1', generation_credits: '2' } })
      )
    ).toBe(2);
  });

  it.each([
    ['a subscription session', { mode: 'subscription', metadata: { generation_credits: '1' } }],
    ['an unpaid session', { mode: 'payment', payment_status: 'unpaid', metadata: { generation_credits: '1' } }],
    ['no metadata', { mode: 'payment', metadata: null }],
    ['a non-numeric count', { mode: 'payment', metadata: { generation_credits: 'lots' } }],
    ['a negative count', { mode: 'payment', metadata: { generation_credits: '-1' } }],
  ])('is 0 for %s', (_label, overrides) => {
    expect(generationCreditsFromSession(makeSession(overrides as any))).toBe(0);
  });
});

describe('grantGenerationCredits', () => {
  function makeGrantClient(rpcResult: { data?: any; error: any } = { data: 1, error: null }) {
    const rpc = vi.fn().mockResolvedValue(rpcResult);
    const from = vi.fn(() => {
      throw new Error('the grant must go through the RPC, not a table write');
    });
    return { client: { from, rpc } as any, from, rpc };
  }

  const creditSession = () =>
    makeSession({
      mode: 'payment',
      amount_total: 299,
      metadata: { user_id: 'user-1', generation_credits: '1' },
    });

  it('grants through grant_generation_purchase (ledger row + balance in one transaction)', async () => {
    const { client, rpc } = makeGrantClient({ data: 1, error: null });

    await expect(grantGenerationCredits(client, creditSession())).resolves.toEqual({
      granted: true,
      userId: 'user-1',
      credits: 1,
    });
    expect(rpc).toHaveBeenCalledWith('grant_generation_purchase', {
      p_user_id: 'user-1',
      p_checkout_session_id: 'cs_test_123',
      p_credits: 1,
      p_amount_cents: 299,
      p_currency: 'usd',
    });
  });

  it('reports already_granted when the RPC returns NULL (session already in the ledger)', async () => {
    const { client } = makeGrantClient({ data: null, error: null });

    await expect(grantGenerationCredits(client, creditSession())).resolves.toEqual({
      granted: false,
      reason: 'already_granted',
    });
  });

  it('throws (so the webhook returns 500 and Stripe retries) when the RPC fails', async () => {
    const { client } = makeGrantClient({ data: null, error: { message: 'db down' } });

    await expect(grantGenerationCredits(client, creditSession())).rejects.toBeTruthy();
  });

  it('does nothing for a session that is not a credit purchase', async () => {
    const { client, rpc } = makeGrantClient();

    await expect(grantGenerationCredits(client, makeSession())).resolves.toEqual({
      granted: false,
      reason: 'not_a_credit_purchase',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does nothing without a user_id', async () => {
    const { client, rpc } = makeGrantClient();

    await expect(
      grantGenerationCredits(client, makeSession({ mode: 'payment', metadata: { generation_credits: '1' } }))
    ).resolves.toEqual({ granted: false, reason: 'missing_user' });
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('isOctreeCheckoutSession', () => {
  const session = (mode: string, metadata: Record<string, string> | null) =>
    ({ mode, metadata }) as unknown as Pick<Stripe.Checkout.Session, 'mode' | 'metadata'>;

  it.each([
    ['tagged app: octree (payment)', session('payment', { app: 'octree', user_id: 'u', plan: 'credits_100', credits: '100' }), true],
    ['tagged app: octree (subscription)', session('subscription', { app: 'octree', user_id: 'u' }), true],
    ['tagged app: octree, even without user_id or plan', session('payment', { app: 'octree' }), true],
    ['tagged with another app, Octree-shaped', session('payment', { app: 'other', user_id: 'u', plan: 'credits_100', credits: '100' }), false],
    ['tagged with another app, subscription', session('subscription', { app: 'other', user_id: 'u' }), false],
    ['legacy Octree subscription session (only user_id)', session('subscription', { user_id: 'u' }), true],
    ['legacy subscription session with no user_id', session('subscription', {}), false],
    ['legacy Octree credit pack (plan + credits)', session('payment', { user_id: 'u', plan: 'credits_100', credits: '100' }), true],
    ['legacy Octree export unlock', session('payment', { user_id: 'u', plan: 'export_single', export_project_id: 'p' }), true],
    ['foreign payment session (user_id + credits, no plan)', session('payment', { user_id: 'u', credits: '1000' }), false],
    ['payment session with no metadata', session('payment', null), false],
    ['an empty app value counts as absent', session('payment', { app: '', user_id: 'u', plan: 'credits_100' }), true],
  ])('%s -> %s', (_label, input, expected) => {
    expect(isOctreeCheckoutSession(input)).toBe(expected);
  });
});

describe('isOctreeSubscription', () => {
  const sub = (metadata: Record<string, string> | null) =>
    ({ metadata }) as unknown as Pick<Stripe.Subscription, 'metadata'>;

  it.each([
    ['tagged app: octree', sub({ app: 'octree', user_id: 'u', plan: 'monthly' }), true],
    ['tagged with another app', sub({ app: 'other', user_id: 'u' }), false],
    ['legacy, only user_id (every existing Octree subscription)', sub({ user_id: 'u' }), true],
    ['empty metadata (comped subscription)', sub({}), false],
    ['null metadata', sub(null), false],
  ])('%s -> %s', (_label, input, expected) => {
    expect(isOctreeSubscription(input)).toBe(expected);
  });
});
