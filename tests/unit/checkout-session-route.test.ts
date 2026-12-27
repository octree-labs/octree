import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * app/api/checkout-session: `checkout_started` is captured server side, for
 * the signed-in user, once Stripe has opened the session, so a browser that
 * blocks analytics scripts still counts. Stripe, Supabase and PostHog are
 * mocked.
 */

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  sessionsCreate: vi.fn(),
  getOrCreatePrice: vi.fn(),
  resolveStripeCustomer: vi.fn(),
  captureEvent: vi.fn(),
  captureException: vi.fn(),
  ensureOfferCoupon: vi.fn(),
  retireLegacyPromotionCodesOnce: vi.fn(),
  // The Stripe customer's subscriptions, read to decide "first-time buyer".
  subscriptionsList: vi.fn(),
  pricesList: vi.fn(),
  pricesRetrieve: vi.fn(),
  // The purchase ledgers (service role): from(table).select().eq().limit().
  adminFrom: vi.fn(),
  ledgerLimit: vi.fn(),
  // The export_single ownership read: from('projects').select().eq().eq().maybeSingle().
  projectMaybeSingle: vi.fn(),
  projectEq: vi.fn(),
  // The already-unlocked read: from('project_export_unlocks').select().eq().limit().
  unlockLimit: vi.fn(),
  from: vi.fn(),
}));


vi.mock('@/lib/checkout-offers-stripe', () => ({
  ensureOfferCoupon: mocks.ensureOfferCoupon,
  retireLegacyPromotionCodesOnce: mocks.retireLegacyPromotionCodesOnce,
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: mocks.adminFrom }),
}));

const requestHeaders = vi.hoisted(() => ({
  origin: 'https://app.example.com' as string | null,
  country: null as string | null,
}));

vi.mock('next/headers', () => ({
  headers: async () =>
    new Headers({
      ...(requestHeaders.origin ? { origin: requestHeaders.origin } : {}),
      ...(requestHeaders.country ? { 'x-vercel-ip-country': requestHeaders.country } : {}),
    }),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser }, from: mocks.from }),
}));

vi.mock('@/lib/stripe', () => ({
  stripe: {
    checkout: { sessions: { create: mocks.sessionsCreate } },
    subscriptions: { list: mocks.subscriptionsList },
    prices: { list: mocks.pricesList, retrieve: mocks.pricesRetrieve },
  },
}));

vi.mock('@/lib/stripe-prices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/stripe-prices')>()),
  getOrCreatePrice: mocks.getOrCreatePrice,
}));

vi.mock('@/lib/stripe-customer', () => ({
  resolveStripeCustomer: mocks.resolveStripeCustomer,
}));

vi.mock('@/lib/posthog-server', () => ({
  captureServerEventAfterResponse: mocks.captureEvent,
  captureServerExceptionAfterResponse: mocks.captureException,
}));

import { POST } from '@/app/api/checkout-session/route';
import { trialCheckoutMessage } from '@/lib/checkout-plans';
import { resetOctreeProductIdsForTests } from '@/lib/octree-subscription';
import { TRIAL_UNAVAILABLE_MESSAGE } from '@/lib/trial';

const user = { id: 'user-1', email: 'payer@example.com' };

/** A user_usage row of an account that has never bought anything and is still on the onboarding plan step. */
function freshRow(fields: Record<string, unknown> = {}) {
  return {
    is_pro: false,
    subscription_status: 'inactive',
    stripe_customer_id: null,
    stripe_subscription_id: null,
    current_period_end: null,
    pro_until: null,
    edit_credits: 0,
    generation_credits: 0,
    onboarding_completed: false,
    offer_variant: null,
    ...fields,
  };
}

/** Every user_usage read of the route answers `row`. */
function usageRow(row: Record<string, unknown> | null) {
  mocks.from.mockImplementation((table: string) =>
    table === 'user_usage'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) }
      : undefined
  );
}

// Before each describe's own beforeEach: no leftover user_usage row from the
// previous test, an offer coupon that resolves, empty purchase ledgers, and
// a Stripe customer without subscriptions.
beforeEach(() => {
  mocks.from.mockReset();
  mocks.ensureOfferCoupon.mockImplementation(async (offer: string) =>
    offer === 'welcome50' ? 'first-month-50' : 'octree-first-month-30'
  );
  mocks.retireLegacyPromotionCodesOnce.mockResolvedValue(undefined);
  mocks.subscriptionsList.mockResolvedValue({ data: [] });
  // The products Octree's plans are sold on, for a subscription only its
  // product can place (lib/octree-subscription.ts).
  resetOctreeProductIdsForTests();
  mocks.pricesList.mockResolvedValue({ data: [{ product: 'prod_octree_monthly' }] });
  mocks.pricesRetrieve.mockRejectedValue(Object.assign(new Error('No such price'), { code: 'resource_missing' }));
  mocks.adminFrom.mockImplementation(() => ({ select: () => ({ eq: () => ({ limit: mocks.ledgerLimit }) }) }));
  mocks.ledgerLimit.mockResolvedValue({ data: [], error: null });
});

/** The service-role read of project_export_unlocks answers `rows`; the other ledgers stay empty. */
function exportUnlockRows(rows: Array<Record<string, unknown>>) {
  mocks.adminFrom.mockImplementation((table: string) => ({
    select: () => ({
      eq: () => ({
        limit: table === 'project_export_unlocks' ? async () => ({ data: rows, error: null }) : mocks.ledgerLimit,
      }),
    }),
  }));
}

function post(body: unknown) {
  return new Request('http://localhost/api/checkout-session', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

describe('POST /api/checkout-session analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_123');
    mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1' });
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/cs_test_1' });
  });

  it('captures checkout_started for the user with the plan, source and session', async () => {
    const response = await POST(post({ plan: 'monthly', source: 'toolbar' }));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('https://checkout.stripe.com/c/cs_test_1');
    expect(mocks.captureEvent).toHaveBeenCalledTimes(1);
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'checkout_started', {
      plan: 'monthly',
      source: 'toolbar',
      entry: undefined,
      with_trial: false,
      mode: 'subscription',
      price_lookup_key: 'octree_pro_monthly',
      price_tier: 'standard',
      country: null,
      session_id: 'cs_test_1',
      captured: 'server',
      // No stored arm: the experiment never assigned this account, so the
      // sale is not counted in either arm.
      offer_variant: 'unassigned',
    });
    // No introductory offer asked for: no coupon, no ledger read, no look at
    // the customer's subscriptions, and the session keeps the promo box.
    expect(mocks.ensureOfferCoupon).not.toHaveBeenCalled();
    expect(mocks.adminFrom).not.toHaveBeenCalled();
    expect(mocks.subscriptionsList).not.toHaveBeenCalled();
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.allow_promotion_codes).toBe(true);
    expect(params.discounts).toBeUndefined();
    expect(params.metadata.offer).toBeUndefined();
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
  });

  it('switches the WELCOME50 promotion code off from every checkout, offer or not', async () => {
    await POST(post({ plan: 'credits_100', source: 'paywall' }));
    expect(mocks.retireLegacyPromotionCodesOnce).toHaveBeenCalledTimes(1);
  });

  it('tags checkout_started from the onboarding paywall and continues /success to the next page', async () => {
    await POST(
      post({ plan: 'monthly', source: 'onboarding', onboardingPaywall: true, successPath: '/projects/abc' })
    );

    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ source: 'onboarding', onboarding_paywall: true })
    );
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.success_url).toBe('https://app.example.com/success?session_id={CHECKOUT_SESSION_ID}&next=%2Fprojects%2Fabc');
  });

  it('refuses a second subscription from the onboarding step while one is active or settling', async () => {
    const maybeSingle = vi.fn();
    mocks.from.mockImplementation((table: string) =>
      table === 'user_usage' ? { select: () => ({ eq: () => ({ maybeSingle }) }) } : undefined
    );

    maybeSingle.mockResolvedValueOnce({ data: { is_pro: true, subscription_status: 'active' } });
    expect((await POST(post({ plan: 'monthly', source: 'onboarding', onboardingPaywall: true }))).status).toBe(409);

    maybeSingle.mockResolvedValueOnce({ data: { is_pro: false, subscription_status: 'incomplete' } });
    expect((await POST(post({ plan: 'monthly', source: 'onboarding' }))).status).toBe(409);
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();

    maybeSingle.mockResolvedValueOnce({ data: { is_pro: false, subscription_status: 'canceled' } });
    expect((await POST(post({ plan: 'monthly', source: 'onboarding' }))).status).toBe(200);
    mocks.from.mockReset();
  });

  it('does not tag onboarding_paywall for other sources or without the flag', async () => {
    await POST(post({ plan: 'monthly', source: 'toolbar', onboardingPaywall: true }));
    await POST(post({ plan: 'monthly', source: 'onboarding' }));

    for (const call of mocks.captureEvent.mock.calls) {
      expect(call[2]).not.toHaveProperty('onboarding_paywall');
    }
  });

  it('reports one-off purchases as payment mode and keeps the /generate entry', async () => {
    await POST(post({ plan: 'generate_single', source: 'generate-preview', entry: 'onboarding' }));

    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({
        plan: 'generate_single',
        source: 'generate-preview',
        entry: 'onboarding',
        with_trial: false,
        mode: 'payment',
        price_lookup_key: 'octree_generate_single',
      })
    );
  });

  it('charges the regional price for the visitor\'s country and records the tier', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    requestHeaders.country = 'IN';
    try {
      const response = await POST(post({ plan: 'monthly', source: 'paywall' }));

      expect(response.status).toBe(200);
      expect(mocks.getOrCreatePrice).toHaveBeenCalledWith('octree_pro_monthly', expect.anything(), 'tier3');
      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.metadata).toMatchObject({ price_tier: 'tier3', country: 'IN' });
      expect(mocks.captureEvent).toHaveBeenCalledWith(
        'user-1',
        'checkout_started',
        expect.objectContaining({ price_tier: 'tier3', country: 'IN' })
      );
    } finally {
      requestHeaders.country = null;
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the list price when the regional price cannot be resolved', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    requestHeaders.country = 'BR';
    mocks.getOrCreatePrice.mockImplementation(async (_key: string, _client: unknown, tier = 'standard') => {
      if (tier !== 'standard') throw new Error('rate limited');
      return 'price_list';
    });
    try {
      const response = await POST(post({ plan: 'monthly', source: 'paywall' }));

      expect(response.status).toBe(200);
      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.line_items).toEqual([{ price: 'price_list', quantity: 1 }]);
      expect(params.metadata).not.toHaveProperty('price_tier');
      expect(mocks.captureEvent).toHaveBeenCalledWith(
        'user-1',
        'checkout_started',
        expect.objectContaining({ price_tier: 'standard', country: 'BR' })
      );
    } finally {
      requestHeaders.country = null;
      vi.unstubAllEnvs();
    }
  });

  it("reports source 'unknown' when the body sent none", async () => {
    await POST(post({ plan: 'credits_100' }));
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ plan: 'credits_100', source: 'unknown', mode: 'payment' })
    );
  });

  it('captures nothing when the plan is refused or Stripe fails', async () => {
    const refused = await POST(post({ plan: 'weekly' }));
    expect(refused.status).toBe(400);

    mocks.sessionsCreate.mockRejectedValueOnce(new Error('stripe down'));
    const failed = await POST(post({ plan: 'monthly', source: 'settings' }));
    expect(failed.status).toBe(500);

    expect(mocks.captureEvent).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
  });

  it('captures nothing for an anonymous request', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
    const response = await POST(post({ plan: 'monthly' }));
    expect(response.status).toBe(401);
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });
});

describe('POST /api/checkout-session offers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_123');
    mocks.resolveStripeCustomer.mockResolvedValue(null);
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/cs_test_1' });
    // A free user from before the onboarding paywall who has never bought anything.
    usageRow(freshRow({ onboarding_completed: true }));
  });

  /** The session opened at full price, with the promotion-code box and no trace of the offer. */
  function expectFullPrice() {
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.discounts).toBeUndefined();
    expect(params.allow_promotion_codes).toBe(true);
    expect(params.metadata.offer).toBeUndefined();
  }

  it('applies a valid offer for a first-time buyer as a coupon on the session, and records it', async () => {
    const response = await POST(post({ plan: 'monthly', source: 'buy', offer: 'welcome30' }));
    expect(response.status).toBe(200);
    expect(mocks.ensureOfferCoupon).toHaveBeenCalledWith('welcome30', expect.anything());
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
    const params = mocks.sessionsCreate.mock.calls[0][0];
    // The coupon itself, put there by the server: no promotion code exists to type elsewhere.
    expect(params.discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
    // Stripe refuses both at once.
    expect(params).not.toHaveProperty('allow_promotion_codes');
    expect(params.metadata).toMatchObject({ offer: 'welcome30', plan: 'monthly', source: 'buy' });
    expect(params.subscription_data.metadata).toMatchObject({ offer: 'welcome30' });
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ plan: 'monthly', offer: 'welcome30', offer_applied: true, with_trial: false })
    );
  });

  it('honours welcome50 from a link in an email sent before the offer changed, on its own coupon', async () => {
    const response = await POST(post({ plan: 'monthly', source: 'buy', offer: 'welcome50' }));
    expect(response.status).toBe(200);
    expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toEqual([{ coupon: 'first-month-50' }]);
  });

  it('applies a link’s offer to a first-time buyer even with the in-app offer switched off', async () => {
    vi.stubEnv('FIRST_PURCHASE_OFFER_ENABLED', 'false');
    try {
      await POST(post({ plan: 'monthly', source: 'buy', offer: 'welcome30' }));
      expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['a stored Stripe customer', { stripe_customer_id: 'cus_old' }],
    ['a stored subscription', { stripe_subscription_id: 'sub_old' }],
    ['a cancelled subscription', { subscription_status: 'canceled' }],
    ['a stale is_pro flag', { is_pro: true }],
    ['a Deadline Pass, even one that has ended', { pro_until: '2026-01-01T00:00:00Z' }],
    ['purchased edit credits', { edit_credits: 40 }],
    ['a purchased generation', { generation_credits: 1 }],
  ])('opens at full price for someone who has bought before (%s)', async (_label, fields) => {
    usageRow(freshRow({ onboarding_completed: true, ...fields }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await POST(post({ plan: 'monthly', source: 'buy', offer: 'welcome30' }));

    expect(response.status).toBe(200);
    expectFullPrice();
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ offer: undefined, offer_applied: false })
    );
    warn.mockRestore();
  });

  it('opens at full price when a one-off purchase is on record in the ledgers', async () => {
    mocks.ledgerLimit.mockResolvedValue({ data: [{ id: 'purchase_1' }], error: null });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);
    expectFullPrice();
    warn.mockRestore();
  });

  it('opens at full price when an export unlock was bought (the only record of it is its own table)', async () => {
    exportUnlockRows([{ stripe_session_id: 'cs_export_1' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);
    expectFullPrice();
    warn.mockRestore();
  });

  it('still discounts someone who only used the free first export (no Stripe session on the row)', async () => {
    exportUnlockRows([{ stripe_session_id: null }]);
    expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);
    expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
  });

  it('opens at full price when the ledgers cannot be read (fails closed, never blocks the sale)', async () => {
    mocks.ledgerLimit.mockResolvedValue({ data: null, error: { message: 'db down' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);
    expectFullPrice();
    warn.mockRestore();
    error.mockRestore();
  });

  it('opens at full price when there is no user_usage row to judge by', async () => {
    usageRow(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);
    expectFullPrice();
    warn.mockRestore();
  });

  describe('with a Stripe customer on file', () => {
    beforeEach(() => mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1' }));

    it('opens at full price when that customer has had an Octree subscription, whatever our row says', async () => {
      mocks.subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_1', status: 'canceled', metadata: { app: 'octree', user_id: 'user-1' } }],
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);

      expect(mocks.subscriptionsList).toHaveBeenCalledWith({ customer: 'cus_1', status: 'all', limit: 100 });
      expectFullPrice();
      warn.mockRestore();
    });

    it('outside the plan step a live Octree subscription still only costs the discount', async () => {
      mocks.subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_1', status: 'active', metadata: { app: 'octree', user_id: 'user-1' } }],
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect((await POST(post({ plan: 'monthly', offer: 'welcome30', source: 'buy' }))).status).toBe(200);

      expectFullPrice();
      warn.mockRestore();
    });

    it('still discounts a customer of the other product on the shared Stripe account: a first-time buyer here', async () => {
      mocks.subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_other', status: 'active', metadata: { app: 'another-product', user_id: 'someone' } }],
      });

      expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);

      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
      expect(params.customer).toBe('cus_1');
    });

    it('keeps the discount when the subscription history cannot be read (our tables already said first-time)', async () => {
      mocks.subscriptionsList.mockRejectedValue(new Error('stripe down'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect((await POST(post({ plan: 'monthly', offer: 'welcome30' }))).status).toBe(200);

      expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
      error.mockRestore();
    });

    it('does not look at Stripe for someone our tables already rule out', async () => {
      usageRow(freshRow({ onboarding_completed: true, stripe_customer_id: 'cus_1' }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await POST(post({ plan: 'monthly', offer: 'welcome30' }));
      expect(mocks.subscriptionsList).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it('refuses an unknown offer with a 400', async () => {
    const response = await POST(post({ plan: 'monthly', offer: 'free100' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown offer: free100' });
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
  });

  it('ignores an offer for a plan it does not cover (the credit pack)', async () => {
    const response = await POST(post({ plan: 'credits_100', offer: 'welcome30' }));
    expect(response.status).toBe(200);
    expect(mocks.ensureOfferCoupon).not.toHaveBeenCalled();
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.discounts).toBeUndefined();
    expect(params.allow_promotion_codes).toBe(true);
    expect(mocks.captureEvent.mock.calls[0][2]).not.toHaveProperty('offer');
  });

  it('falls back to a full-price checkout when Stripe refuses the coupon', async () => {
    const refused = Object.assign(new Error('Coupon expired: octree-first-month-30'), {
      type: 'StripeInvalidRequestError',
      code: 'coupon_expired',
      statusCode: 400,
    });
    mocks.sessionsCreate.mockRejectedValueOnce(refused);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await POST(post({ plan: 'monthly', source: 'buy', offer: 'welcome30' }));
    expect(response.status).toBe(200);
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(2);
    expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
    const retry = mocks.sessionsCreate.mock.calls[1][0];
    expect(retry.discounts).toBeUndefined();
    expect(retry.allow_promotion_codes).toBe(true);
    expect(retry.metadata.offer).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ plan: 'monthly', offer: undefined, offer_applied: false })
    );
    warn.mockRestore();
  });

  it('opens a plain checkout when the coupon cannot be ensured', async () => {
    mocks.ensureOfferCoupon.mockResolvedValueOnce(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await POST(post({ plan: 'monthly', offer: 'welcome30' }));
    expect(response.status).toBe(200);
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
    expect(mocks.sessionsCreate.mock.calls[0][0].discounts).toBeUndefined();
    warn.mockRestore();
  });

  it.each([
    ['annual', 'welcome30'],
    ['semester', 'welcome30'],
    ['annual', 'welcome50'],
    ['semester', 'welcome50'],
  ] as const)('opens a plain %s checkout (no 400) for %s: the offer is monthly only', async (plan, offer) => {
    const response = await POST(post({ plan, source: 'buy', offer }));
    expect(response.status).toBe(200);
    expect(mocks.ensureOfferCoupon).not.toHaveBeenCalled();
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.discounts).toBeUndefined();
    expect(params.allow_promotion_codes).toBe(true);
    expect(params.metadata.offer).toBeUndefined();
  });

  it.each([
    ['auth', { type: 'StripeAuthenticationError', statusCode: 401 }],
    ['rate limit', { type: 'StripeRateLimitError', statusCode: 429, code: 'rate_limit' }],
    ['permission', { type: 'StripePermissionError', statusCode: 403 }],
    ['api', { type: 'StripeAPIError', statusCode: 500 }],
  ])('does not retry without the discount on a Stripe %s error', async (_label, fields) => {
    mocks.sessionsCreate.mockRejectedValueOnce(Object.assign(new Error('nope'), fields));
    const response = await POST(post({ plan: 'monthly', offer: 'welcome30' }));
    expect(response.status).not.toBe(200);
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-Stripe-validation failure', async () => {
    mocks.sessionsCreate.mockRejectedValueOnce(new Error('stripe down'));
    const response = await POST(post({ plan: 'monthly', offer: 'welcome30' }));
    expect(response.status).toBe(500);
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/checkout-session export_single', () => {
  const projectId = '2f1c7d4e-8a9b-4c3d-9e2f-1a2b3c4d5e6f';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_export');
    mocks.resolveStripeCustomer.mockResolvedValue(null);
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_export_1', url: 'https://checkout.stripe.com/c/cs_export_1' });
    const chain = { eq: mocks.projectEq, maybeSingle: mocks.projectMaybeSingle };
    mocks.projectEq.mockReturnValue(chain);
    mocks.from.mockImplementation((table: string) =>
      table === 'project_export_unlocks'
        ? { select: () => ({ eq: () => ({ limit: mocks.unlockLimit }) }) }
        : { select: () => chain }
    );
    mocks.projectMaybeSingle.mockResolvedValue({ data: { id: projectId }, error: null });
    mocks.unlockLimit.mockResolvedValue({ data: [], error: null });
  });

  it("checks the project is the user's, then opens a payment session that unlocks it", async () => {
    const response = await POST(post({ plan: 'export_single', projectId, source: 'paywall', offer: 'welcome30' }));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('https://checkout.stripe.com/c/cs_export_1');
    expect(mocks.from).toHaveBeenCalledWith('projects');
    expect(mocks.projectEq).toHaveBeenCalledWith('id', projectId);
    expect(mocks.projectEq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(mocks.getOrCreatePrice).toHaveBeenCalledWith('octree_export_single', expect.anything(), 'standard');
    // The offer is dropped: no coupon lookup, no discount.
    expect(mocks.ensureOfferCoupon).not.toHaveBeenCalled();

    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.mode).toBe('payment');
    expect(params.discounts).toBeUndefined();
    expect(params.metadata).toEqual({
      app: 'octree',
      user_id: 'user-1',
      plan: 'export_single',
      source: 'paywall',
      export_project_id: projectId,
      // The paywall shown (control), and that the experiment did not assign it.
      offer_variant: 'control',
      offer_enrolled: '0',
    });
    expect(params.payment_intent_data.metadata).toEqual(params.metadata);
    expect(params.success_url).toBe(`https://app.example.com/projects/${projectId}?export=unlocked`);
    expect(params.cancel_url).toBe(
      `https://app.example.com/checkout/canceled?to=%2Fprojects%2F${projectId}&plan=export_single&source=paywall`
    );
    expect(params.customer_creation).toBe('always');

    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ plan: 'export_single', mode: 'payment', price_lookup_key: 'octree_export_single' })
    );
    expect(mocks.captureEvent.mock.calls[0][2]).not.toHaveProperty('offer');
  });

  it('falls back to the request origin when the browser sent no Origin header', async () => {
    requestHeaders.origin = null;
    try {
      const response = await POST(post({ plan: 'export_single', projectId, source: 'paywall' }));
      expect(response.status).toBe(200);
      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.success_url).toBe(`http://localhost/projects/${projectId}?export=unlocked`);
      expect(params.cancel_url).toBe(
        `http://localhost/checkout/canceled?to=%2Fprojects%2F${projectId}&plan=export_single&source=paywall`
      );
    } finally {
      requestHeaders.origin = 'https://app.example.com';
    }
  });

  it("returns 404 for someone else's project (RLS / user_id filter finds no row) and opens no session", async () => {
    mocks.projectMaybeSingle.mockResolvedValue({ data: null, error: null });

    const response = await POST(post({ plan: 'export_single', projectId, source: 'paywall' }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Project not found' });
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });

  it('returns 409 for a project that is already unlocked and opens no session (it cannot be paid for twice)', async () => {
    mocks.unlockLimit.mockResolvedValue({ data: [{ id: 'unlock-1' }], error: null });

    const response = await POST(post({ plan: 'export_single', projectId, source: 'paywall' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Export is already unlocked for this project' });
    expect(mocks.from).toHaveBeenCalledWith('project_export_unlocks');
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });

  it('still opens checkout when the unlock table does not exist yet (migration pending)', async () => {
    mocks.unlockLimit.mockResolvedValue({ data: null, error: { code: '42P01', message: 'missing' } });
    const response = await POST(post({ plan: 'export_single', projectId }));
    expect(response.status).toBe(200);
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);
  });

  it('returns 400 without a valid projectId, before any query', async () => {
    for (const body of [{ plan: 'export_single' }, { plan: 'export_single', projectId: 'abc' }]) {
      const response = await POST(post(body));
      expect(response.status).toBe(400);
    }
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
  });

  it('returns 401 for an anonymous request', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
    const response = await POST(post({ plan: 'export_single', projectId }));
    expect(response.status).toBe(401);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('fails (500) when the ownership read errors, without opening a session', async () => {
    mocks.projectMaybeSingle.mockResolvedValue({ data: null, error: { message: 'db down' } });
    const response = await POST(post({ plan: 'export_single', projectId }));
    expect(response.status).toBe(500);
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
  });

  it('never queries projects for other plans, even with a projectId in the body', async () => {
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/cs_test_1' });
    const response = await POST(post({ plan: 'monthly', projectId }));
    expect(response.status).toBe(200);
    // Only the billing row (for a Deadline Pass trial), never projects.
    expect(mocks.from).not.toHaveBeenCalledWith('projects');
    expect(mocks.sessionsCreate.mock.calls[0][0].metadata).not.toHaveProperty('export_project_id');
  });
});

describe('POST /api/checkout-session and a running Deadline Pass', () => {
  const row = (fields: Record<string, unknown>) => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: fields }) }) }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_123');
    mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1' });
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_t', url: 'https://checkout.stripe.com/c/cs_t' });
  });

  it('lets a user whose renewal failed (past_due, stale is_pro) buy a pass', async () => {
    mocks.from.mockReturnValue(
      row({ subscription_status: 'past_due', stripe_subscription_id: 'sub_1', current_period_end: null, pro_until: null })
    );
    const response = await POST(post({ plan: 'deadline_pass', source: 'paywall' }));
    expect(response.status).toBe(200);
  });

  it('starts billing at the pass end when the pass runs for more than 48 hours (from the DB row)', async () => {
    const passEnd = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
    mocks.from.mockReturnValue(
      row({ subscription_status: 'inactive', stripe_subscription_id: null, current_period_end: null, pro_until: passEnd })
    );
    await POST(post({ plan: 'monthly', source: 'settings', trialEnd: 1 }));
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.subscription_data.trial_end).toBe(Math.floor(Date.parse(passEnd) / 1000));
  });

  it('bills today when the pass ends within 48 hours', async () => {
    const passEnd = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    mocks.from.mockReturnValue(
      row({ subscription_status: 'inactive', stripe_subscription_id: null, current_period_end: null, pro_until: passEnd })
    );
    await POST(post({ plan: 'monthly', source: 'settings' }));
    expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data.trial_end).toBeUndefined();
  });
});

function storedRow(fields: Record<string, unknown>) {
  mocks.from.mockReturnValue({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => ({
          data: { subscription_status: 'inactive', stripe_subscription_id: null, current_period_end: null, pro_until: null, ...fields },
        }),
      }),
    }),
  });
}

describe('POST /api/checkout-session onboarding-offer-v2 and the Deadline Pass', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_123');
    mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1' });
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_2', url: 'https://checkout.stripe.com/c/cs_test_2' });
    // The stored arm (user_usage.offer_variant, assigned by GET /api/offer).
    storedRow({ offer_variant: 'offer_v2' });
  });

  it('never evaluates the flag: a user with no stored arm checks out as control, and is counted in neither arm', async () => {
    storedRow({ offer_variant: null });
    await POST(post({ plan: 'annual', source: 'onboarding' }));
    // What they were shown stays on the Stripe objects (/success reads it)...
    expect(mocks.sessionsCreate.mock.calls[0][0].metadata).toMatchObject({ offer_variant: 'control', offer_enrolled: '0' });
    // ...and analytics does not put them in the control arm.
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ offer_variant: 'unassigned' })
    );
  });

  it('counts an account the experiment assigned to control as control', async () => {
    storedRow({ offer_variant: 'control' });
    await POST(post({ plan: 'annual', source: 'onboarding' }));
    expect(mocks.sessionsCreate.mock.calls[0][0].metadata).toMatchObject({ offer_variant: 'control', offer_enrolled: '1' });
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ offer_variant: 'control' })
    );
  });

  it('a forced arm (NEXT_PUBLIC_OFFER_V2) is shown to everyone and counted for no one', async () => {
    vi.stubEnv('NEXT_PUBLIC_OFFER_V2', 'on');
    try {
      storedRow({ offer_variant: 'control' });
      await POST(post({ plan: 'annual', source: 'onboarding' }));
      expect(mocks.sessionsCreate.mock.calls[0][0].metadata).toMatchObject({ offer_variant: 'offer_v2', offer_enrolled: '0' });
      expect(mocks.captureEvent).toHaveBeenCalledWith(
        'user-1',
        'checkout_started',
        expect.objectContaining({ offer_variant: 'unassigned' })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('tags offer_v2 on the metadata and checkout_started, and shows the guarantee on Checkout', async () => {
    const response = await POST(post({ plan: 'annual', source: 'onboarding' }));

    expect(response.status).toBe(200);
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.metadata).toMatchObject({ offer_variant: 'offer_v2', offer_enrolled: '1' });
    expect(params.subscription_data.metadata.offer_variant).toBe('offer_v2');
    expect(params.custom_text.submit.message).toMatch(/^7-day money-back guarantee: .*basil@useoctree\.com/);
    // The guarantee has one condition and the Checkout page states it.
    expect(params.custom_text.submit.message).toMatch(/doesn't get your document compiling within 7 days/);
    expect(params.custom_text.submit.message).not.toMatch(/no questions asked/i);
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ offer_variant: 'offer_v2', plan: 'annual' })
    );
  });

  it('control gets no guarantee text on Checkout', async () => {
    storedRow({ offer_variant: 'control' });
    await POST(post({ plan: 'annual', source: 'onboarding' }));
    expect(mocks.sessionsCreate.mock.calls[0][0].custom_text).toBeUndefined();
  });

  it('sells the Deadline Pass at the regional price as a payment session', async () => {
    requestHeaders.country = 'IN';
    mocks.from.mockReturnValue({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_pro: false, subscription_status: 'inactive' } }) }) }),
    });
    try {
      const response = await POST(post({ plan: 'deadline_pass', source: 'paywall' }));
      expect(response.status).toBe(200);
      expect(mocks.getOrCreatePrice).toHaveBeenCalledWith('octree_deadline_pass_7d', expect.anything(), 'tier3');
      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.mode).toBe('payment');
      expect(params.metadata).toMatchObject({ plan: 'deadline_pass', pro_pass_days: '7', price_tier: 'tier3' });
    } finally {
      requestHeaders.country = null;
    }
  });

  it('refuses a Deadline Pass for a user with a live subscription (409)', async () => {
    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { is_pro: true, subscription_status: 'active', stripe_subscription_id: 'sub_1', current_period_end: null },
          }),
        }),
      }),
    });
    const response = await POST(post({ plan: 'deadline_pass', source: 'paywall' }));
    expect(response.status).toBe(409);
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
  });
});

describe('POST /api/checkout-session free trial', () => {
  const trialBody = (plan: string, extra: Record<string, unknown> = {}) => ({
    plan,
    source: 'onboarding',
    onboardingPaywall: true,
    withTrial: true,
    ...extra,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.getOrCreatePrice.mockResolvedValue('price_123');
    mocks.resolveStripeCustomer.mockResolvedValue(null);
    mocks.sessionsCreate.mockResolvedValue({ id: 'cs_trial_1', url: 'https://checkout.stripe.com/c/cs_trial_1' });
    // A new sign-up on the plan step who has never bought anything.
    usageRow(freshRow());
  });

  async function expectRefused(body: Record<string, unknown>) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await POST(post(body));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: TRIAL_UNAVAILABLE_MESSAGE, code: 'trial_unavailable' });
    // Nobody who was promised a free week is handed a page that charges today.
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
    warn.mockRestore();
  }

  it.each(['monthly', 'annual'] as const)('starts a 7-day trial on %s for a first-time buyer on the plan step', async (plan) => {
    const response = await POST(post(trialBody(plan)));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('https://checkout.stripe.com/c/cs_trial_1');
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.mode).toBe('subscription');
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.metadata).toMatchObject({ plan, trial_days: '7', source: 'onboarding' });
    expect(params.subscription_data.metadata).toMatchObject({ trial_days: '7', user_id: 'user-1' });
    expect(params.custom_text).toEqual({ submit: { message: trialCheckoutMessage(7) } });
    expect(params.payment_method_collection).toBe('always');
    // The one introductory offer: no promotion codes, no discount.
    expect(params.allow_promotion_codes).toBe(false);
    expect(params.discounts).toBeUndefined();
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ plan, with_trial: true, trial_days: 7, onboarding_paywall: true })
    );
  });

  it('gives the trial, not the discount, when a checkout asks for both', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await POST(post(trialBody('monthly', { offer: 'welcome30' })));

    expect(response.status).toBe(200);
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.discounts).toBeUndefined();
    expect(params.metadata.offer).toBeUndefined();
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ with_trial: true, offer: undefined, offer_applied: false })
    );
    warn.mockRestore();
  });

  it('charges today, with no trial, when the plan step did not ask for one', async () => {
    const response = await POST(post({ plan: 'monthly', source: 'onboarding', onboardingPaywall: true, withTrial: false }));

    expect(response.status).toBe(200);
    const params = mocks.sessionsCreate.mock.calls[0][0];
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
    expect(params.metadata).not.toHaveProperty('trial_days');
    expect(params.allow_promotion_codes).toBe(true);
    expect(mocks.captureEvent).toHaveBeenCalledWith(
      'user-1',
      'checkout_started',
      expect.objectContaining({ with_trial: false })
    );
    expect(mocks.captureEvent.mock.calls[0][2]).not.toHaveProperty('trial_days');
  });

  it.each([
    ['has finished onboarding (the trial is the plan step’s)', { onboarding_completed: true }],
    ['has a stored Stripe customer (a trial was started before)', { stripe_customer_id: 'cus_old' }],
    ['has a stored subscription', { stripe_subscription_id: 'sub_old' }],
    ['has cancelled a subscription', { subscription_status: 'canceled' }],
    ['bought a Deadline Pass that has ended', { pro_until: '2026-01-01T00:00:00Z' }],
    ['bought edit credits', { edit_credits: 100 }],
  ])('refuses (409, no session) an account that %s', async (_label, fields) => {
    usageRow(freshRow(fields));
    await expectRefused(trialBody('annual'));
  });

  it('refuses when there is no user_usage row', async () => {
    usageRow(null);
    await expectRefused(trialBody('monthly'));
  });

  it('refuses when a one-off purchase is on record in the ledgers', async () => {
    mocks.ledgerLimit.mockResolvedValue({ data: [{ id: 'purchase_1' }], error: null });
    await expectRefused(trialBody('monthly'));
  });

  it('refuses when an export unlock was bought', async () => {
    exportUnlockRows([{ stripe_session_id: 'cs_export_1' }]);
    await expectRefused(trialBody('monthly'));
  });

  it('refuses when the ledgers cannot be read (fails closed)', async () => {
    mocks.ledgerLimit.mockResolvedValue({ data: null, error: { message: 'db down' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expectRefused(trialBody('monthly'));
    error.mockRestore();
  });

  it.each(['semester', 'deadline_pass', 'credits_100'] as const)('refuses a trial on %s, which charges today', async (plan) => {
    await expectRefused(trialBody(plan));
  });

  it('refuses when the trial is switched off (ONBOARDING_TRIAL_ENABLED=false)', async () => {
    vi.stubEnv('ONBOARDING_TRIAL_ENABLED', 'false');
    try {
      await expectRefused(trialBody('monthly'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('with a Stripe customer on file', () => {
    beforeEach(() => mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1' }));

    it.each(['trialing', 'active', 'incomplete', 'past_due'])(
      'refuses a second trial as "already subscribed" while the first one’s webhook is still on its way (%s)',
      async (status) => {
        // Our row is untouched (the webhook has not landed) but Stripe already has the subscription.
        mocks.subscriptionsList.mockResolvedValue({
          data: [{ id: 'sub_trial', status, metadata: { app: 'octree', user_id: 'user-1' } }],
        });

        const response = await POST(post(trialBody('monthly')));

        expect(response.status).toBe(409);
        const body = await response.json();
        // Not `trial_unavailable`: that answer drops the plan step to
        // pay-today prices, and the next click would buy a second subscription.
        expect(body.code).toBeUndefined();
        expect(body.error).toMatch(/already have an Octree Pro subscription/);
        expect(mocks.sessionsCreate).not.toHaveBeenCalled();
        expect(mocks.captureEvent).not.toHaveBeenCalled();
        expect(mocks.subscriptionsList).toHaveBeenCalledWith({ customer: 'cus_1', status: 'all', limit: 100 });
      }
    );

    it('refuses after a cancelled trial, even if our row never heard of it', async () => {
      mocks.subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_old', status: 'canceled', metadata: { user_id: 'user-1' } }],
      });
      await expectRefused(trialBody('annual'));
    });

    it('still gives the trial to a customer of the other product on the shared Stripe account', async () => {
      mocks.subscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_other', status: 'active', metadata: { app: 'another-product', user_id: 'someone' } }],
      });

      const response = await POST(post(trialBody('monthly')));

      expect(response.status).toBe(200);
      const params = mocks.sessionsCreate.mock.calls[0][0];
      expect(params.subscription_data.trial_period_days).toBe(7);
      expect(params.customer).toBe('cus_1');
    });

    describe('a subscription only its product can place (untagged, not naming this user, on no price we know)', () => {
      // The other product's: its own user id, its own price and product.
      const renamer = (status = 'active') => ({
        id: 'sub_renamer',
        status,
        metadata: { user_id: 'renamer-user-7' },
        items: { data: [{ price: { id: 'price_renamer', lookup_key: null, product: 'prod_renamer' } }] },
      });

      it.each(['active', 'trialing', 'canceled'])(
        'gives the trial to a subscriber of the other product (%s): a first-time buyer here, not "already subscribed"',
        async (status) => {
          mocks.subscriptionsList.mockResolvedValue({ data: [renamer(status)] });

          const response = await POST(post(trialBody('monthly')));

          expect(response.status).toBe(200);
          expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data.trial_period_days).toBe(7);
          expect(mocks.pricesList).toHaveBeenCalledTimes(1);
        }
      );

      it('refuses when it is on an Octree product: a subscription created by hand is a purchase', async () => {
        mocks.subscriptionsList.mockResolvedValue({
          data: [{ id: 'sub_comped', status: 'canceled', metadata: {}, items: { data: [{ price: { id: 'price_custom', product: 'prod_octree_monthly' } }] } }],
        });
        await expectRefused(trialBody('monthly'));
      });

      it('answers "already subscribed" when one created by hand on an Octree price is live', async () => {
        mocks.subscriptionsList.mockResolvedValue({
          data: [{ id: 'sub_comped', status: 'active', metadata: {}, items: { data: [{ price: { id: 'price_m', lookup_key: 'octree_pro_monthly' } }] } }],
        });

        const response = await POST(post(trialBody('monthly')));

        expect(response.status).toBe(409);
        expect((await response.json()).error).toMatch(/already have an Octree Pro subscription/);
        expect(mocks.sessionsCreate).not.toHaveBeenCalled();
      });

      it('does not hold up the checkout while Stripe cannot say which products are Octree’s', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.pricesList.mockRejectedValue(new Error('stripe is down'));
        mocks.subscriptionsList.mockResolvedValue({ data: [renamer()] });

        const response = await POST(post(trialBody('monthly')));

        expect(response.status).toBe(200);
        expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data.trial_period_days).toBe(7);
        error.mockRestore();
      });
    });
  });

  it('still refuses a second subscription from the plan step before looking at the trial', async () => {
    usageRow(freshRow({ is_pro: true, subscription_status: 'trialing', stripe_subscription_id: 'sub_1' }));
    const response = await POST(post(trialBody('monthly')));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBeUndefined();
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
  });
});
