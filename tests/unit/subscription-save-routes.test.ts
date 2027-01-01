import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The cancel-flow routes: app/api/subscription/{offers,pause,resume,discount}
 * and app/api/cancel-subscription. Stripe, Supabase auth and the customer
 * lookup are mocked, so these pin authorization (every route finds the
 * subscription through the caller's own customer), idempotency, and the
 * exact Stripe calls each offer makes.
 */

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  resolveStripeCustomer: vi.fn(),
  subscriptionsList: vi.fn(),
  subscriptionsUpdate: vi.fn(),
  pricesList: vi.fn(),
  pricesRetrieve: vi.fn(),
  couponsRetrieve: vi.fn(),
  couponsCreate: vi.fn(),
  captureEvent: vi.fn(),
  captureException: vi.fn(),
  invoicesList: vi.fn(),
  sendOpsEmail: vi.fn(),
}));

vi.mock('@/lib/ops/alert-email', () => ({ sendOpsEmail: mocks.sendOpsEmail }));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser }, from: vi.fn() }),
}));

vi.mock('@/lib/stripe-customer', () => ({
  resolveStripeCustomer: mocks.resolveStripeCustomer,
}));

vi.mock('@/lib/stripe', () => ({
  stripe: {
    subscriptions: { list: mocks.subscriptionsList, update: mocks.subscriptionsUpdate },
    prices: { list: mocks.pricesList, retrieve: mocks.pricesRetrieve },
    coupons: { retrieve: mocks.couponsRetrieve, create: mocks.couponsCreate },
    invoices: { list: mocks.invoicesList },
  },
}));

vi.mock('@/lib/posthog-server', () => ({
  captureServerEventAfterResponse: mocks.captureEvent,
  captureServerExceptionAfterResponse: mocks.captureException,
}));

import { GET as offers } from '@/app/api/subscription/offers/route';
import { POST as pause } from '@/app/api/subscription/pause/route';
import { POST as resume } from '@/app/api/subscription/resume/route';
import { POST as discount } from '@/app/api/subscription/discount/route';
import { POST as cancel } from '@/app/api/cancel-subscription/route';
import { POST as saveOffer } from '@/app/api/subscription/save-offer/route';
import { resetOctreeProductIdsForTests } from '@/lib/octree-subscription';

const user = { id: 'user-1', email: 'payer@example.com' };

function post(body?: unknown) {
  return new Request('http://localhost/api/x', {
    method: 'POST',
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status: 'active',
    cancel_at_period_end: false,
    current_period_end: 1_702_592_000,
    pause_collection: null,
    discounts: [],
    discount: null,
    items: { data: [{ price: { unit_amount: 999, currency: 'usd', recurring: { interval: 'month' } } }] },
    // Every subscription the checkout route starts names its user.
    metadata: { user_id: 'user-1' },
    ...overrides,
  };
}

/** Signed in, owns cus_1, which has `sub` (or nothing). */
function signedInWith(sub: ReturnType<typeof subscription> | null) {
  mocks.getUser.mockResolvedValue({ data: { user }, error: null });
  mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1', source: 'stored' });
  mocks.subscriptionsList.mockImplementation(async (params: any) => ({
    data: sub && params.status === sub.status && params.customer === 'cus_1' ? [sub] : [],
  }));
  mocks.subscriptionsUpdate.mockImplementation(async (id: string, params: any) => ({
    ...(sub ?? subscription()),
    id,
    ...params,
    pause_collection: params.pause_collection === '' ? null : (params.pause_collection ?? sub?.pause_collection ?? null),
  }));
}

function stripeError(code: string) {
  return Object.assign(new Error(code), { code, type: 'StripeInvalidRequestError' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.couponsRetrieve.mockResolvedValue({ id: 'save50-2mo', percent_off: 50, duration_in_months: 2 });
  // The products Octree's plans are sold on, for a subscription only its
  // product can place (lib/octree-subscription.ts).
  resetOctreeProductIdsForTests();
  mocks.pricesList.mockResolvedValue({ data: [{ product: 'prod_octree_monthly' }] });
  mocks.pricesRetrieve.mockRejectedValue(Object.assign(new Error('No such price'), { code: 'resource_missing' }));
});

describe('authorization (shared by every route)', () => {
  const routes: Array<[string, () => Promise<Response>]> = [
    ['offers', () => offers()],
    ['pause', () => pause(post({ months: 1 }))],
    ['resume', () => resume()],
    ['discount', () => discount()],
    ['cancel', () => cancel(post({ feedback: 'unused' }))],
  ];

  it.each(routes)('%s returns 401 when signed out and touches Stripe only to look nothing up', async (_name, call) => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'no session' } });

    const res = await call();

    expect(res.status).toBe(401);
    expect(mocks.resolveStripeCustomer).not.toHaveBeenCalled();
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it.each(routes)('%s returns 404 when the user has no Stripe customer', async (_name, call) => {
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    mocks.resolveStripeCustomer.mockResolvedValue(null);

    const res = await call();

    expect(res.status).toBe(404);
    expect(mocks.subscriptionsList).not.toHaveBeenCalled();
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it.each(routes)('%s returns 404 when the customer has no live subscription', async (_name, call) => {
    signedInWith(null);

    const res = await call();

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'No active subscription found' });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('only ever lists subscriptions for the resolved customer, never one named by the request', async () => {
    signedInWith(subscription());

    await pause(post({ months: 2, subscriptionId: 'sub_someone_elses' }));

    for (const call of mocks.subscriptionsList.mock.calls) {
      expect(call[0]).toMatchObject({ customer: 'cus_1' });
    }
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', expect.anything());
  });

  it('falls back to a trialing subscription when there is no active one', async () => {
    signedInWith(subscription({ status: 'trialing' }));

    const res = await offers();

    expect(res.status).toBe(200);
    expect(mocks.subscriptionsList).toHaveBeenCalledTimes(2);
  });
});

describe('a customer that also carries a subscription that is not this user’s (the Stripe account is shared)', () => {
  // The customer is found by email, and a free-trial checkout is opened on
  // it: the other product's `active` subscription then sits next to the
  // user's own Octree trial (`trialing`).
  const other = subscription({ id: 'sub_other', status: 'active', metadata: { app: 'another-product', user_id: 'someone' } });
  const trial = subscription({ id: 'sub_trial', status: 'trialing', metadata: { app: 'octree', user_id: 'user-1' } });

  function signedInWithBoth(subs: Array<ReturnType<typeof subscription>>) {
    signedInWith(null);
    mocks.subscriptionsList.mockImplementation(async (params: any) => ({
      data: subs.filter((sub) => sub.status === params.status && params.customer === 'cus_1'),
    }));
  }

  it('"Cancel trial" cancels the user’s own trial, not the other subscription', async () => {
    signedInWithBoth([other, trial]);

    const res = await cancel(post({ feedback: 'unused' }));

    expect(res.status).toBe(200);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_trial', expect.objectContaining({ cancel_at_period_end: true }));
  });

  it('the cancel dialog is told about the trial, so it offers nothing to save', async () => {
    signedInWithBoth([other, trial]);

    const res = await offers();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      subscription: { id: 'sub_trial', status: 'trialing', save_offer_available: false, discount_available: false },
    });
  });

  it('prefers the user’s own active subscription over a newer one that is not theirs', async () => {
    const own = subscription({ id: 'sub_own', status: 'active', metadata: { app: 'octree', user_id: 'user-1' } });
    signedInWithBoth([other, own]);

    await cancel(post({ feedback: 'unused' }));

    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_own', expect.anything());
  });

  it('is unchanged when no live subscription names the user (a subscription created by hand has no metadata)', async () => {
    const comped = subscription({
      id: 'sub_comped',
      metadata: {},
      items: { data: [{ price: { id: 'price_monthly', lookup_key: 'octree_pro_monthly', unit_amount: 2997, currency: 'usd', recurring: { interval: 'month' } } }] },
    });
    signedInWithBoth([comped]);

    await cancel(post({ feedback: 'unused' }));

    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_comped', expect.anything());
    expect(mocks.pricesList).not.toHaveBeenCalled();
  });
});

describe('a customer whose only live subscription is to another product on the shared Stripe account', () => {
  // Untagged, with that product's own user id, on that product's price.
  const renamer = (overrides: Record<string, unknown> = {}) =>
    subscription({
      id: 'sub_renamer',
      metadata: { user_id: 'renamer-user-7' },
      items: { data: [{ price: { id: 'price_renamer', product: 'prod_renamer', unit_amount: 1000, currency: 'usd', recurring: { interval: 'month' } } }] },
      ...overrides,
    });
  const routes: Array<[string, () => Promise<Response>]> = [
    ['offers', () => offers()],
    ['pause', () => pause(post({ months: 1 }))],
    ['resume', () => resume()],
    ['discount', () => discount()],
    ['cancel', () => cancel(post({ feedback: 'unused' }))],
    ['save offer', () => saveOffer(post({ feedback: 'too_expensive' }))],
  ];

  it.each(routes)('%s answers 404 and never touches that subscription', async (_name, call) => {
    signedInWith(renamer());

    const res = await call();

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'No active subscription found' });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.couponsCreate).not.toHaveBeenCalled();
  });

  it.each(['active', 'trialing'])('cancel leaves it alone while it is %s', async (status) => {
    signedInWith(renamer({ status }));

    expect((await cancel(post({ feedback: 'unused' }))).status).toBe(404);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('one tagged for another app is left alone without asking Stripe about products', async () => {
    signedInWith(renamer({ metadata: { app: 'another-product', user_id: 'user-1' } }));

    expect((await discount()).status).toBe(404);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.pricesList).not.toHaveBeenCalled();
  });

  it('a subscription created by hand on an Octree product is still the user’s to cancel', async () => {
    const comped = subscription({
      id: 'sub_comped',
      metadata: {},
      items: { data: [{ price: { id: 'price_custom', product: 'prod_octree_monthly', unit_amount: 0, currency: 'usd', recurring: { interval: 'month' } } }] },
    });
    signedInWith(comped);

    const res = await cancel(post({ feedback: 'unused' }));

    expect(res.status).toBe(200);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_comped', expect.objectContaining({ cancel_at_period_end: true }));
  });

  describe('while Stripe cannot say which products are Octree’s', () => {
    beforeEach(() => {
      mocks.pricesList.mockRejectedValue(new Error('stripe is down'));
    });

    it.each(routes)('%s asks to try again and changes nothing: the subscription may be another product’s', async (_name, call) => {
      signedInWith(renamer());

      const res = await call();

      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({
        error: 'We could not check your subscription just now. Please try again in a minute.',
      });
      expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
      expect(mocks.couponsCreate).not.toHaveBeenCalled();
    });

    it('a subscription that names the user is still acted on: it needs no lookup', async () => {
      const own = subscription({ id: 'sub_own', status: 'trialing' });
      mocks.getUser.mockResolvedValue({ data: { user }, error: null });
      mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1', source: 'stored' });
      mocks.subscriptionsList.mockImplementation(async (params: any) => ({
        data: [renamer(), own].filter((sub) => sub.status === params.status),
      }));
      mocks.subscriptionsUpdate.mockImplementation(async (id: string, params: any) => ({ ...own, id, ...params }));

      const res = await cancel(post({ feedback: 'unused' }));

      expect(res.status).toBe(200);
      expect(mocks.subscriptionsUpdate).toHaveBeenCalledTimes(1);
      expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_own', expect.objectContaining({ cancel_at_period_end: true }));
    });

    it('so is one created by hand on an Octree price, next to the one that cannot be placed', async () => {
      const comped = subscription({
        id: 'sub_comped',
        metadata: {},
        items: { data: [{ price: { id: 'price_m', lookup_key: 'octree_pro_monthly', unit_amount: 2997, currency: 'usd', recurring: { interval: 'month' } } }] },
      });
      mocks.getUser.mockResolvedValue({ data: { user }, error: null });
      mocks.resolveStripeCustomer.mockResolvedValue({ customerId: 'cus_1', source: 'stored' });
      mocks.subscriptionsList.mockImplementation(async (params: any) => ({
        data: [renamer(), comped].filter((sub) => sub.status === params.status),
      }));
      mocks.subscriptionsUpdate.mockImplementation(async (id: string, params: any) => ({ ...comped, id, ...params }));

      const res = await cancel(post({ feedback: 'unused' }));

      expect(res.status).toBe(200);
      expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_comped', expect.anything());
    });
  });
});

describe('GET /api/subscription/offers', () => {
  it('describes the subscription and captures cancel_flow_opened', async () => {
    signedInWith(subscription());

    const res = await offers();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      subscription: {
        id: 'sub_1',
        status: 'active',
        effective_status: 'active',
        cancel_at_period_end: false,
        current_period_end: 1_702_592_000,
        paused_until: null,
        pause_paid_through: null,
        has_discount: false,
        discount_coupon_id: null,
        save_offer_available: true,
        discount_available: true,
        price: { unit_amount: 999, currency: 'usd', interval: 'month' },
      },
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_flow_opened', {
      is_paused: false,
      has_discount: false,
      cancel_at_period_end: false,
    });
  });
});

describe('POST /api/subscription/pause', () => {
  it('rejects a month count outside 1-3 before looking anything up', async () => {
    for (const months of [0, 4, '2', undefined]) {
      const res = await pause(post({ months }));
      expect(res.status).toBe(400);
    }
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it('rejects a body that is not JSON', async () => {
    const res = await pause(post('not json'));
    expect(res.status).toBe(400);
  });

  it('pauses with behavior void for N months after the paid period, keeps Pro until then, turns renewal back on, and captures both events', async () => {
    // The paid period runs to 1_702_592_000 = 2023-12-14T22:13:20Z. The pause
    // is counted from there (not from today), so the customer keeps the Pro
    // time they already paid for, exactly as cancelling would.
    signedInWith(subscription({ cancel_at_period_end: true }));

    const res = await pause(post({ months: 2 }));

    expect(res.status).toBe(200);
    const expectedResume = Math.floor(Date.UTC(2024, 1, 14, 22, 13, 20) / 1000);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', {
      pause_collection: { behavior: 'void', resumes_at: expectedResume },
      cancel_at_period_end: false,
      metadata: { pause_paid_through: '1702592000' },
    });
    const body = await res.json();
    expect(body).toMatchObject({ success: true, alreadyPaused: false });
    expect(body.subscription.paused_until).toBe(expectedResume);
    expect(body.subscription.pause_paid_through).toBe(1_702_592_000);
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_offer_accepted', { offer: 'pause' });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'subscription_paused', {
      months: 2,
      resumes_at: expectedResume,
    });
  });

  it('never resets the paid-through marker the webhook relies on to something earlier than the period end', async () => {
    signedInWith(subscription({ current_period_end: 4_102_444_800 /* 2100-01-01 */ }));

    await pause(post({ months: 1 }));

    const params = mocks.subscriptionsUpdate.mock.calls[0][1];
    expect(params.metadata.pause_paid_through).toBe('4102444800');
    expect(params.pause_collection.resumes_at).toBe(Math.floor(Date.UTC(2100, 1, 1) / 1000));
  });

  it('is idempotent: an already paused subscription is returned without another update', async () => {
    signedInWith(subscription({ pause_collection: { behavior: 'void', resumes_at: 1_705_000_000 } }));

    const res = await pause(post({ months: 3 }));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      alreadyPaused: true,
      subscription: { paused_until: 1_705_000_000 },
    });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });

  it('returns 500 JSON when Stripe fails', async () => {
    signedInWith(subscription());
    mocks.subscriptionsUpdate.mockRejectedValue(new Error('stripe down'));

    const res = await pause(post({ months: 1 }));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Failed to pause subscription' });
    expect(mocks.captureException).toHaveBeenCalled();
  });
});

describe('POST /api/subscription/resume', () => {
  it('clears pause_collection and captures subscription_resumed', async () => {
    signedInWith(subscription({ pause_collection: { behavior: 'void', resumes_at: 1_705_000_000 } }));

    const res = await resume();

    expect(res.status).toBe(200);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', {
      pause_collection: '',
      metadata: { pause_paid_through: null },
    });
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      alreadyActive: false,
      subscription: { paused_until: null },
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'subscription_resumed', { source: 'user' });
  });

  it('is idempotent: an unpaused subscription is returned without an update', async () => {
    signedInWith(subscription());

    const res = await resume();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true, alreadyActive: true });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });
});

describe('POST /api/subscription/discount', () => {
  it('applies the existing save50-2mo coupon, turns renewal back on, and captures the offer', async () => {
    signedInWith(subscription({ cancel_at_period_end: true }));

    const res = await discount();

    expect(res.status).toBe(200);
    expect(mocks.couponsRetrieve).toHaveBeenCalledWith('save50-2mo');
    expect(mocks.couponsCreate).not.toHaveBeenCalled();
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', {
      discounts: [{ coupon: 'save50-2mo' }],
      cancel_at_period_end: false,
      metadata: { save_discount_used: expect.any(String) },
    });
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      coupon: { id: 'save50-2mo', percent_off: 50, duration_in_months: 2 },
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_offer_accepted', { offer: 'discount' });
  });

  it('creates the coupon by fixed id when Stripe does not have it yet', async () => {
    signedInWith(subscription());
    mocks.couponsRetrieve.mockRejectedValue(stripeError('resource_missing'));
    mocks.couponsCreate.mockResolvedValue({ id: 'save50-2mo', percent_off: 50, duration_in_months: 2 });

    const res = await discount();

    expect(res.status).toBe(200);
    expect(mocks.couponsCreate).toHaveBeenCalledWith({
      id: 'save50-2mo',
      name: '50% off for 2 months',
      percent_off: 50,
      duration: 'repeating',
      duration_in_months: 2,
    });
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', expect.objectContaining({
      discounts: [{ coupon: 'save50-2mo' }],
    }));
  });

  it('survives losing the create race (another request made the coupon first)', async () => {
    signedInWith(subscription());
    mocks.couponsRetrieve
      .mockRejectedValueOnce(stripeError('resource_missing'))
      .mockResolvedValueOnce({ id: 'save50-2mo', percent_off: 50, duration_in_months: 2 });
    mocks.couponsCreate.mockRejectedValue(stripeError('resource_already_exists'));

    const res = await discount();

    expect(res.status).toBe(200);
    expect(mocks.couponsRetrieve).toHaveBeenCalledTimes(2);
  });

  it('refuses a second application: any existing discount is a 409 with no Stripe write', async () => {
    signedInWith(subscription({ discounts: [{ id: 'di_1', coupon: { id: 'save50-2mo' } }] }));

    const res = await discount();

    expect(res.status).toBe(409);
    expect(mocks.couponsRetrieve).not.toHaveBeenCalled();
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });

  it('also refuses while collection is paused (the discount would be voided)', async () => {
    signedInWith(subscription({ pause_collection: { behavior: 'void', resumes_at: 1_705_000_000 } }));

    const res = await discount();

    expect(res.status).toBe(409);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('returns 500 JSON when the coupon cannot be created for another reason', async () => {
    signedInWith(subscription());
    mocks.couponsRetrieve.mockRejectedValue(stripeError('api_key_expired'));

    const res = await discount();

    expect(res.status).toBe(500);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /api/cancel-subscription', () => {
  it('requires one of Stripe\'s feedback values before looking anything up', async () => {
    for (const body of [{}, { feedback: 'bugs' }, { feedback: '' }]) {
      const res = await cancel(post(body));
      expect(res.status).toBe(400);
    }
    const res = await cancel(post('nope'));
    expect(res.status).toBe(400);
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it('turns renewal off at period end with the reason and trimmed comment, and captures the confirmation', async () => {
    signedInWith(subscription());

    const res = await cancel(post({ feedback: 'unused', comment: '  never got round to it  ' }));

    expect(res.status).toBe(200);
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', {
      cancel_at_period_end: true,
      cancellation_details: { feedback: 'unused', comment: 'never got round to it' },
    });
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      alreadyCanceled: false,
      subscription: { id: 'sub_1', cancel_at_period_end: true, current_period_end: 1_702_592_000 },
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'subscription_cancel_confirmed', {
      feedback: 'unused',
      has_comment: true,
    });
  });

  it('omits an empty comment from cancellation_details', async () => {
    signedInWith(subscription());

    await cancel(post({ feedback: 'too_expensive', comment: '   ' }));

    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1', {
      cancel_at_period_end: true,
      cancellation_details: { feedback: 'too_expensive' },
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'subscription_cancel_confirmed', {
      feedback: 'too_expensive',
      has_comment: false,
    });
  });

  it('is idempotent: renewal already off is returned without another update', async () => {
    signedInWith(subscription({ cancel_at_period_end: true }));

    const res = await cancel(post({ feedback: 'other' }));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true, alreadyCanceled: true });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });
});

describe('POST /api/cancel-subscription: the refund after a price increase', () => {
  const day = (iso: string) => Date.parse(iso) / 1000;
  const moved = () =>
    subscription({
      metadata: { user_id: 'user-1', octree_price_migrated_at: '2027-01-07' },
      id: 'sub_1ABCDEFGHIJK9x8y7z',
      current_period_end: day('2027-02-15T10:00:00Z'),
    });
  const increasedInvoice = {
    id: 'in_new',
    status: 'paid',
    billing_reason: 'subscription_cycle',
    amount_paid: 2997,
    currency: 'usd',
    created: day('2027-01-15T09:00:00Z'),
    status_transitions: { paid_at: day('2027-01-15T10:00:00Z') },
    lines: { data: [{ period: { start: day('2027-01-15T10:00:00Z'), end: day('2027-02-15T10:00:00Z') } }] },
  };
  const oldInvoice = { ...increasedInvoice, id: 'in_old', amount_paid: 999, created: day('2026-12-15T09:00:00Z'), status_transitions: { paid_at: day('2026-12-15T10:00:00Z') } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.invoicesList.mockResolvedValue({ data: [increasedInvoice, oldInvoice] });
    mocks.sendOpsEmail.mockResolvedValue({ sent: true, to: 'owner', id: 'em_ops' });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('within 14 days of the first charge at the new price: alerts the owner with the pro-rata amount and tells the dialog', async () => {
    vi.setSystemTime(new Date('2027-01-20T12:00:00Z'));
    signedInWith(moved());

    const res = await cancel(post({ feedback: 'too_expensive' }));

    expect(res.status).toBe(200);
    expect(mocks.invoicesList).toHaveBeenCalledWith({ subscription: 'sub_1ABCDEFGHIJK9x8y7z', status: 'paid', limit: 10 });
    // 25 whole days left of 31, of $29.97: $24.17.
    await expect(res.json()).resolves.toMatchObject({ success: true, priceIncreaseRefund: { amountCents: 2417, currency: 'usd' } });
    expect(mocks.sendOpsEmail).toHaveBeenCalledTimes(1);
    const { subject, html } = mocks.sendOpsEmail.mock.calls[0][0];
    expect(subject).toContain('$24.17');
    expect(subject).toContain('9x8y7z');
    expect(html).toContain('…9x8y7z');
    expect(html).toContain('$29.97 on 2027-01-15');
    expect(html).toContain('25 whole days');
    expect(html).toContain('25/31');
    expect(`${subject}${html}`).not.toContain('sub_1ABCDEFGHIJK9x8y7z');
    expect(`${subject}${html}`).not.toContain('payer@example.com');
  });

  it('on day 14 still counts; after that, no alert and no refund', async () => {
    vi.setSystemTime(new Date('2027-01-29T10:00:00Z'));
    signedInWith(moved());
    const inside = await (await cancel(post({ feedback: 'unused' }))).json();
    expect(inside.priceIncreaseRefund).toMatchObject({ amountCents: Math.round((2997 * 17) / 31) });

    mocks.sendOpsEmail.mockClear();
    vi.setSystemTime(new Date('2027-01-29T10:00:01Z'));
    signedInWith(moved());
    const res = await cancel(post({ feedback: 'unused' }));
    expect(res.status).toBe(200);
    expect((await res.json()).priceIncreaseRefund).toBeNull();
    expect(mocks.sendOpsEmail).not.toHaveBeenCalled();
  });

  it('moved but not yet charged at the new price: nothing to refund', async () => {
    vi.setSystemTime(new Date('2027-01-10T12:00:00Z'));
    mocks.invoicesList.mockResolvedValue({ data: [oldInvoice] });
    signedInWith(moved());
    const res = await cancel(post({ feedback: 'unused' }));
    expect((await res.json()).priceIncreaseRefund).toBeNull();
    expect(mocks.sendOpsEmail).not.toHaveBeenCalled();
  });

  it('never moved: no invoice lookup, no alert', async () => {
    vi.setSystemTime(new Date('2027-01-20T12:00:00Z'));
    signedInWith(subscription());
    const res = await cancel(post({ feedback: 'unused' }));
    expect(res.status).toBe(200);
    expect((await res.json()).priceIncreaseRefund).toBeNull();
    expect(mocks.invoicesList).not.toHaveBeenCalled();
    expect(mocks.sendOpsEmail).not.toHaveBeenCalled();
  });

  it('an alert that fails to send does not fail the cancellation, and is logged', async () => {
    vi.setSystemTime(new Date('2027-01-20T12:00:00Z'));
    mocks.sendOpsEmail.mockRejectedValue(new Error('resend down'));
    signedInWith(moved());
    const res = await cancel(post({ feedback: 'unused' }));
    expect(res.status).toBe(200);
    expect((await res.json()).priceIncreaseRefund).toMatchObject({ amountCents: 2417 });
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledWith('sub_1ABCDEFGHIJK9x8y7z', expect.objectContaining({ cancel_at_period_end: true }));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('refund alert'), expect.any(Error));

    vi.mocked(console.error).mockClear();
    mocks.sendOpsEmail.mockResolvedValue({ sent: false, reason: 'OPS_ALERT_EMAIL is not set' });
    signedInWith(moved());
    expect((await cancel(post({ feedback: 'unused' }))).status).toBe(200);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OPS_ALERT_EMAIL is not set'));
  });

  it('an invoice lookup that fails does not fail the cancellation, and is logged', async () => {
    vi.setSystemTime(new Date('2027-01-20T12:00:00Z'));
    mocks.invoicesList.mockRejectedValue(new Error('stripe down'));
    signedInWith(moved());
    const res = await cancel(post({ feedback: 'unused' }));
    expect(res.status).toBe(200);
    expect((await res.json()).priceIncreaseRefund).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not check'), expect.any(Error));
  });
});

describe('POST /api/subscription/save-offer (the save step after the cancel reason)', () => {
  beforeEach(() => {
    mocks.couponsRetrieve.mockResolvedValue({ id: 'octree_save50_once', percent_off: 50, duration: 'once' });
  });

  it('applies the 50%-off-once coupon, marks it used, turns renewal back on and tracks the acceptance', async () => {
    signedInWith(subscription({ cancel_at_period_end: true, metadata: { user_id: 'user-1' } }));

    const res = await saveOffer(post({ feedback: 'missing_features' }));

    expect(res.status).toBe(200);
    expect(mocks.couponsRetrieve).toHaveBeenCalledWith('octree_save50_once');
    expect(mocks.subscriptionsUpdate).toHaveBeenCalledTimes(1);
    const [id, params] = mocks.subscriptionsUpdate.mock.calls[0];
    expect(id).toBe('sub_1');
    expect(params.discounts).toEqual([{ coupon: 'octree_save50_once' }]);
    expect(params.cancel_at_period_end).toBe(false);
    expect(params.metadata.save_offer_once_used).toEqual(expect.any(String));
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_save_offer_accepted', {
      offer: 'discount_once',
      feedback: 'missing_features',
    });
  });

  it('creates the coupon (duration once) on first use', async () => {
    signedInWith(subscription());
    mocks.couponsRetrieve.mockRejectedValueOnce(stripeError('resource_missing'));
    mocks.couponsCreate.mockResolvedValue({ id: 'octree_save50_once', percent_off: 50, duration: 'once' });

    const res = await saveOffer(post({ feedback: 'too_expensive' }));

    expect(res.status).toBe(200);
    expect(mocks.couponsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'octree_save50_once', percent_off: 50, duration: 'once' })
    );
  });

  it('is applied once per subscription: a second request is refused (409) without touching Stripe', async () => {
    signedInWith(subscription({ metadata: { user_id: 'user-1', save_offer_once_used: '2026-11-26T00:00:00Z' } }));

    const res = await saveOffer(post({ feedback: 'unused' }));

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ reason: 'already_used' });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureEvent).not.toHaveBeenCalled();
  });

  it('refuses on top of another discount, and while paused', async () => {
    signedInWith(subscription({ discounts: [{ coupon: { id: 'save50-2mo' } }] }));
    expect((await saveOffer(post({ feedback: 'unused' }))).status).toBe(409);

    signedInWith(subscription({ pause_collection: { behavior: 'void', resumes_at: 1_705_000_000 } }));
    expect((await saveOffer(post({ feedback: 'unused' }))).status).toBe(409);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('the save step pause (1 month, via save_offer) is tracked as a save acceptance', async () => {
    signedInWith(subscription());

    const res = await pause(post({ months: 1, via: 'save_offer', feedback: 'too_expensive' }));

    expect(res.status).toBe(200);
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_save_offer_accepted', {
      offer: 'pause_1m',
      feedback: 'too_expensive',
    });
  });

  it('cancel stores "Which feature?" with the reason on Stripe and on the event', async () => {
    signedInWith(subscription());

    const res = await cancel(
      post({
        feedback: 'missing_features',
        comment: 'otherwise great',
        missingFeature: '  Overleaf   git sync ',
        saveOfferShown: true,
      })
    );

    expect(res.status).toBe(200);
    const [, params] = mocks.subscriptionsUpdate.mock.calls[0];
    expect(params.cancellation_details).toEqual({
      feedback: 'missing_features',
      comment: 'Missing feature: Overleaf git sync | otherwise great',
    });
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'subscription_cancel_confirmed', {
      feedback: 'missing_features',
      has_comment: true,
      missing_feature: 'Overleaf git sync',
      save_offer_shown: true,
    });
  });

  it('ignores a missing feature sent with another reason', async () => {
    signedInWith(subscription());

    await cancel(post({ feedback: 'too_expensive', missingFeature: 'x' }));

    const [, params] = mocks.subscriptionsUpdate.mock.calls[0];
    expect(params.cancellation_details).toEqual({ feedback: 'too_expensive' });
  });
});

describe('save discounts exclude each other, and the save step needs a reason', () => {
  beforeEach(() => {
    mocks.couponsRetrieve.mockResolvedValue({ id: 'octree_save50_once', percent_off: 50, duration: 'once' });
  });

  it('save-offer without a pending cancel reason is a 400', async () => {
    signedInWith(subscription());
    expect((await saveOffer(post())).status).toBe(400);
    expect((await saveOffer(post({ feedback: 'nope' }))).status).toBe(400);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('save-offer is refused once the 2-month discount was ever used (even after it ran out)', async () => {
    signedInWith(subscription({ metadata: { user_id: 'user-1', save_discount_used: '2026-10-01T00:00:00Z' } }));
    const res = await saveOffer(post({ feedback: 'too_expensive' }));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ reason: 'other_offer_used' });
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('the 2-month discount is refused once the save step discount was used', async () => {
    signedInWith(subscription({ metadata: { user_id: 'user-1', save_offer_once_used: '2026-11-01T00:00:00Z' } }));
    const res = await discount();
    expect(res.status).toBe(409);
    expect(mocks.subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('the offers route reports both as unavailable after either one', async () => {
    signedInWith(subscription({ metadata: { user_id: 'user-1', save_offer_once_used: 'x' } }));
    const body = await (await offers()).json();
    expect(body.subscription).toMatchObject({ save_offer_available: false, discount_available: false });
  });

  it('the save step pause is not also counted as a first-screen cancel_offer_accepted', async () => {
    signedInWith(subscription());
    await pause(post({ months: 1, via: 'save_offer', feedback: 'unused' }));
    expect(mocks.captureEvent).not.toHaveBeenCalledWith('user-1', 'cancel_offer_accepted', expect.anything());
    expect(mocks.captureEvent).toHaveBeenCalledWith('user-1', 'cancel_save_offer_accepted', { offer: 'pause_1m', feedback: 'unused' });
  });
});
