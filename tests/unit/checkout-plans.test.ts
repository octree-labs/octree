import { describe, it, expect } from 'vitest';

import {
  CHECKOUT_SESSION_MAX_TTL_SECONDS,
  CHECKOUT_SESSION_MIN_TTL_SECONDS,
  CHECKOUT_SESSION_TTL_SECONDS,
  EXPORT_PROJECT_REQUIRED_MESSAGE,
  WEEKLY_PLAN_RETIRED_MESSAGE,
  buildCheckoutSessionParams,
  lookupKeyForPlan,
  resolveCheckoutPlan,
  resolveReturnPath,
  trialCheckoutMessage,
} from '@/lib/checkout-plans';
import { guaranteeLine } from '@/lib/offer-v2/offer';

describe('resolveCheckoutPlan', () => {
  it('keeps a valid successPath and drops an unsafe one', () => {
    expect(resolveCheckoutPlan({ plan: 'annual', source: 'onboarding', successPath: '/projects/abc' })).toEqual({
      ok: true,
      plan: 'annual',
      withTrial: false,
      source: 'onboarding',
      successPath: '/projects/abc',
    });
    expect(resolveCheckoutPlan({ plan: 'annual', successPath: '//evil.example' })).toEqual({
      ok: true,
      plan: 'annual',
      withTrial: false,
    });
  });

  it('accepts every plan the picker can send', () => {
    for (const plan of ['monthly', 'annual', 'semester', 'credits_100'] as const) {
      expect(resolveCheckoutPlan({ plan })).toEqual({ ok: true, plan, withTrial: false });
    }
  });

  it('keeps the legacy { annual: true } body buying the monthly plan', () => {
    expect(resolveCheckoutPlan({ annual: true, withTrial: true })).toEqual({
      ok: true,
      plan: 'monthly',
      withTrial: true,
    });
  });

  it('defaults an empty or unparseable body to monthly, not to the retired weekly plan', () => {
    expect(resolveCheckoutPlan({})).toEqual({ ok: true, plan: 'monthly', withTrial: false });
    expect(resolveCheckoutPlan(undefined)).toEqual({ ok: true, plan: 'monthly', withTrial: false });
    expect(resolveCheckoutPlan('garbage')).toEqual({ ok: true, plan: 'monthly', withTrial: false });
  });

  it('refuses the weekly plan for new purchases, by flag or by name', () => {
    expect(resolveCheckoutPlan({ annual: false })).toEqual({ ok: false, error: WEEKLY_PLAN_RETIRED_MESSAGE });
    expect(resolveCheckoutPlan({ plan: 'weekly' })).toEqual({ ok: false, error: WEEKLY_PLAN_RETIRED_MESSAGE });
  });

  it('prefers plan over the legacy flag when both are present', () => {
    expect(resolveCheckoutPlan({ plan: 'annual', annual: false })).toEqual({
      ok: true,
      plan: 'annual',
      withTrial: false,
    });
  });

  it('rejects unknown plans', () => {
    expect(resolveCheckoutPlan({ plan: 'lifetime' })).toEqual({ ok: false, error: 'Unknown plan: lifetime' });
    expect(resolveCheckoutPlan({ plan: 42 })).toMatchObject({ ok: false });
  });

  it('carries a known source and entry through, and drops anything else without failing', () => {
    expect(resolveCheckoutPlan({ plan: 'monthly', source: 'paywall', entry: 'onboarding' })).toEqual({
      ok: true,
      plan: 'monthly',
      withTrial: false,
      source: 'paywall',
      entry: 'onboarding',
    });
    expect(resolveCheckoutPlan({ plan: 'monthly', source: 'buy' })).toEqual({ ok: true, plan: 'monthly', withTrial: false, source: 'buy' });
    expect(resolveCheckoutPlan({ annual: true, source: 'onboarding' })).toMatchObject({ ok: true, plan: 'monthly', source: 'onboarding' });
    expect(resolveCheckoutPlan({ plan: 'monthly', source: 'evil<script>', entry: 42 })).toEqual({
      ok: true,
      plan: 'monthly',
      withTrial: false,
    });
  });
});

describe('resolveReturnPath', () => {
  it('keeps an in-app path with its query', () => {
    expect(resolveReturnPath('/projects/abc?tab=pdf')).toBe('/projects/abc?tab=pdf');
    expect(resolveReturnPath('/onboarding')).toBe('/onboarding');
    expect(resolveReturnPath('/')).toBe('/');
  });

  it('drops anything that could leave the app or loop back into checkout', () => {
    for (const value of [
      'https://evil.example/',
      '//evil.example/x',
      '/\\evil.example',
      'projects/abc',
      '/api/checkout-session',
      '/auth/login',
      '/checkout/canceled?to=/',
      '/success?session_id=cs_1',
      '/a\nb',
      `/${'x'.repeat(600)}`,
      42,
      undefined,
    ]) {
      expect(resolveReturnPath(value)).toBeUndefined();
    }
  });

  it('is carried through resolveCheckoutPlan when valid and dropped otherwise', () => {
    expect(resolveCheckoutPlan({ plan: 'monthly', source: 'toolbar', returnPath: '/projects/abc' })).toEqual({
      ok: true,
      plan: 'monthly',
      withTrial: false,
      source: 'toolbar',
      returnPath: '/projects/abc',
    });
    expect(resolveCheckoutPlan({ plan: 'monthly', returnPath: '//evil.example' })).toEqual({
      ok: true,
      plan: 'monthly',
      withTrial: false,
    });
  });
});

describe('lookupKeyForPlan', () => {
  it('maps each plan to its Stripe lookup key', () => {
    expect(lookupKeyForPlan('monthly')).toBe('octree_pro_monthly');
    expect(lookupKeyForPlan('annual')).toBe('octree_pro_annual');
    expect(lookupKeyForPlan('semester')).toBe('octree_semester_pass');
    expect(lookupKeyForPlan('credits_100')).toBe('octree_credits_100');
  });
});

describe('buildCheckoutSessionParams', () => {
  const base = {
    priceId: 'price_123',
    userId: 'user-1',
    customerId: null,
    email: 'buyer@example.com',
    origin: 'https://app.example.com',
  };

  it('continues /success to the onboarding paywall\'s next page for a subscription only', () => {
    const sub = buildCheckoutSessionParams({ ...base, plan: 'monthly', source: 'onboarding', successPath: '/projects/abc' });
    expect(sub.success_url).toBe(
      'https://app.example.com/success?session_id={CHECKOUT_SESSION_ID}&next=%2Fprojects%2Fabc'
    );
    const credits = buildCheckoutSessionParams({ ...base, plan: 'credits_100', successPath: '/projects/abc' });
    expect(credits.success_url).toBe('https://app.example.com/success?session_id={CHECKOUT_SESSION_ID}');
  });

  it('opens a subscription session for a recurring plan with the user id on the subscription', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'annual' });

    expect(params).toMatchObject({
      mode: 'subscription',
      line_items: [{ price: 'price_123', quantity: 1 }],
      success_url: 'https://app.example.com/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://app.example.com/checkout/canceled?to=%2Fsettings%2Fbilling%3Fcanceled%3Dtrue&plan=annual',
      automatic_tax: { enabled: true },
      allow_promotion_codes: true,
      locale: 'auto',
      customer_email: 'buyer@example.com',
      metadata: { app: 'octree', user_id: 'user-1', plan: 'annual' },
      subscription_data: { metadata: { app: 'octree', user_id: 'user-1', plan: 'annual' } },
    });
    expect(params).not.toHaveProperty('customer');
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
  });

  it('writes the attribution to the session, the subscription and the payment intent metadata', () => {
    const sub = buildCheckoutSessionParams({ ...base, plan: 'monthly', source: 'paywall', entry: 'dashboard' });
    expect(sub.metadata).toEqual({ app: 'octree', user_id: 'user-1', plan: 'monthly', source: 'paywall', entry: 'dashboard' });
    expect(sub.subscription_data?.metadata).toEqual({ app: 'octree', user_id: 'user-1', plan: 'monthly', source: 'paywall', entry: 'dashboard' });

    const credit = buildCheckoutSessionParams({ ...base, plan: 'generate_single', source: 'generate-preview' });
    expect(credit.metadata).toEqual({ app: 'octree', user_id: 'user-1', plan: 'generate_single', generation_credits: '1', source: 'generate-preview' });
    expect(credit.payment_intent_data?.metadata).toEqual({ app: 'octree', user_id: 'user-1', plan: 'generate_single', source: 'generate-preview' });

    // Without attribution the metadata is exactly what it was.
    expect(buildCheckoutSessionParams({ ...base, plan: 'monthly' }).metadata).toEqual({ app: 'octree', user_id: 'user-1', plan: 'monthly' });
  });

  it('sends the back link through /checkout/canceled to the page the checkout started from', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'monthly', source: 'toolbar', returnPath: '/projects/abc?x=1' });
    const cancel = new URL(params.cancel_url!);
    expect(cancel.origin + cancel.pathname).toBe('https://app.example.com/checkout/canceled');
    expect(Object.fromEntries(cancel.searchParams)).toEqual({ to: '/projects/abc?x=1', plan: 'monthly', source: 'toolbar' });
  });

  describe('free trial', () => {
    it.each(['monthly', 'annual'] as const)('%s: starts the trial the server granted and says so on the Checkout page', (plan) => {
      const params = buildCheckoutSessionParams({ ...base, plan, trialDays: 7 });

      expect(params.subscription_data?.trial_period_days).toBe(7);
      expect(params.subscription_data).not.toHaveProperty('trial_end');
      // The webhook, /success and the recovery email read the trial off the metadata.
      expect(params.metadata).toMatchObject({ trial_days: '7' });
      expect(params.subscription_data?.metadata).toMatchObject({ trial_days: '7' });
      // What is charged and when, next to Stripe's own button.
      expect(params.custom_text).toEqual({ submit: { message: trialCheckoutMessage(7) } });
      // A card up front, so the first charge can be made when the trial ends.
      expect(params.payment_method_collection).toBe('always');
    });

    it('states the terms: nothing today, when it starts being charged is up to cancelling, and where to cancel', () => {
      expect(trialCheckoutMessage(7)).toBe(
        'Nothing is charged today. Your 7-day free trial starts now; cancel before it ends (Settings, then Billing) and you pay nothing.'
      );
      // No reminder is promised: the app sends none.
      expect(trialCheckoutMessage(7)).not.toMatch(/remind|email you|notify/i);
      expect(trialCheckoutMessage(7).length).toBeLessThanOrEqual(1200);
    });

    it('has no Stripe recovery link: that link would reopen the trial for 30 days without asking the server again', () => {
      const params = buildCheckoutSessionParams({ ...base, plan: 'annual', trialDays: 7, nowSeconds: 1_760_000_000 });
      expect(params).not.toHaveProperty('after_expiration');
      // The session still expires (and still sends checkout.session.expired, which the recovery email hangs on).
      expect(params.expires_at).toBe(1_760_000_000 + CHECKOUT_SESSION_TTL_SECONDS);
    });

    it('is the one introductory offer: no promotion codes and no discount', () => {
      const params = buildCheckoutSessionParams({
        ...base,
        plan: 'monthly',
        trialDays: 7,
        offer: 'welcome30',
        couponId: 'octree-first-month-30',
      });

      expect(params.allow_promotion_codes).toBe(false);
      expect(params).not.toHaveProperty('after_expiration');
      expect(params.discounts).toBeUndefined();
      expect(params.metadata).not.toHaveProperty('offer');
      expect(params.subscription_data?.trial_period_days).toBe(7);
    });

    it('shows the trial terms, not the guarantee, on an offer_v2 checkout: nothing is charged in the week it covers', () => {
      const params = buildCheckoutSessionParams({ ...base, plan: 'annual', trialDays: 7, offerVariant: 'offer_v2' });
      expect(params.custom_text).toEqual({ submit: { message: trialCheckoutMessage(7) } });
      expect(trialCheckoutMessage(7)).not.toBe(guaranteeLine());
      expect(JSON.stringify(params.custom_text)).not.toMatch(/guarantee|refund/i);
    });

    it.each(['semester', 'credits_100', 'generate_single', 'deadline_pass'] as const)(
      '%s charges today: it never starts a trial',
      (plan) => {
        const params = buildCheckoutSessionParams({ ...base, plan, trialDays: 7 });
        expect(params.subscription_data ?? {}).not.toHaveProperty('trial_period_days');
        expect(params.metadata).not.toHaveProperty('trial_days');
        expect(params).not.toHaveProperty('payment_method_collection');
        expect(params.custom_text).toBeUndefined();
      }
    );

    it.each([undefined, 0, -1, 2.5, Number.NaN])('no trial for trialDays = %s', (trialDays) => {
      const params = buildCheckoutSessionParams({ ...base, plan: 'monthly', trialDays });
      expect(params).toEqual(buildCheckoutSessionParams({ ...base, plan: 'monthly' }));
      expect(params.subscription_data).not.toHaveProperty('trial_period_days');
      expect(params.allow_promotion_codes).toBe(true);
    });

    it('leaves a subscription bought during a Deadline Pass as it was: billing deferred to the pass end, no trial terms', () => {
      const trialEnd = 1_800_000_000;
      const params = buildCheckoutSessionParams({ ...base, plan: 'monthly', trialEnd, trialDays: 7 });
      expect(params.subscription_data?.trial_end).toBe(trialEnd);
      expect(params.subscription_data).not.toHaveProperty('trial_period_days');
      expect(params.metadata).not.toHaveProperty('trial_days');
      expect(params.custom_text).toBeUndefined();
      expect(params.allow_promotion_codes).toBe(true);
    });
  });

  describe('experiment tag', () => {
    it('records whether the experiment counted the buyer next to the paywall they saw', () => {
      const enrolled = buildCheckoutSessionParams({ ...base, plan: 'monthly', offerVariant: 'offer_v2', offerEnrolled: true });
      expect(enrolled.metadata).toMatchObject({ offer_variant: 'offer_v2', offer_enrolled: '1' });
      expect(enrolled.subscription_data?.metadata).toMatchObject({ offer_variant: 'offer_v2', offer_enrolled: '1' });

      const legacy = buildCheckoutSessionParams({ ...base, plan: 'monthly', offerVariant: 'control', offerEnrolled: false });
      expect(legacy.metadata).toMatchObject({ offer_variant: 'control', offer_enrolled: '0' });
    });

    it('writes neither key without a variant, and no enrolment flag when it was not passed', () => {
      const plain = buildCheckoutSessionParams({ ...base, plan: 'monthly', offerEnrolled: true });
      expect(plain.metadata).not.toHaveProperty('offer_variant');
      expect(plain.metadata).not.toHaveProperty('offer_enrolled');
      const old = buildCheckoutSessionParams({ ...base, plan: 'monthly', offerVariant: 'control' });
      expect(old.metadata).toMatchObject({ offer_variant: 'control' });
      expect(old.metadata).not.toHaveProperty('offer_enrolled');
    });
  });

  describe('abandoned-checkout recovery', () => {
    const now = 1_760_000_000;

    it.each(['monthly', 'annual', 'semester', 'credits_100', 'generate_single'] as const)(
      '%s expires just under 24h after creation, within Stripe bounds, with recovery enabled',
      (plan) => {
        const params = buildCheckoutSessionParams({ ...base, plan, nowSeconds: now });

        expect(params.expires_at).toBe(now + CHECKOUT_SESSION_TTL_SECONDS);
        expect(params.expires_at! - now).toBeGreaterThanOrEqual(CHECKOUT_SESSION_MIN_TTL_SECONDS);
        // Strictly under Stripe's 24h ceiling: an exact 24h is rejected as soon
        // as this server's clock runs ahead of Stripe's.
        expect(params.expires_at! - now).toBeLessThanOrEqual(CHECKOUT_SESSION_MAX_TTL_SECONDS - 60);
        expect(params.after_expiration).toEqual({ recovery: { enabled: true, allow_promotion_codes: true } });
        // The webhook keys the recovery email on these.
        expect(params.metadata).toMatchObject({ user_id: 'user-1', plan });
      }
    );

    it('defaults the expiry to the current time', () => {
      const before = Math.floor(Date.now() / 1000);
      const params = buildCheckoutSessionParams({ ...base, plan: 'monthly' });
      expect(params.expires_at).toBeGreaterThanOrEqual(before + CHECKOUT_SESSION_TTL_SECONDS);
      expect(params.expires_at).toBeLessThanOrEqual(before + CHECKOUT_SESSION_TTL_SECONDS + 5);
    });

    it('passes customer_email so Stripe can address the recovery email, unless the customer is known', () => {
      expect(buildCheckoutSessionParams({ ...base, plan: 'monthly' }).customer_email).toBe('buyer@example.com');
      expect(buildCheckoutSessionParams({ ...base, plan: 'monthly', customerId: 'cus_9' })).not.toHaveProperty(
        'customer_email'
      );
    });
  });

  it('uses the known Stripe customer instead of customer_email', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'semester', customerId: 'cus_9' });

    expect(params.customer).toBe('cus_9');
    expect(params.customer_update).toEqual({ address: 'auto', name: 'auto' });
    expect(params).not.toHaveProperty('customer_email');
  });

  it('opens a one-time payment session for the credit pack with the credit count in metadata', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'credits_100' });

    expect(params).toMatchObject({
      mode: 'payment',
      cancel_url: 'https://app.example.com/checkout/canceled?to=%2Fsettings%2Fbilling%3Fcanceled%3Dtrue&plan=credits_100',
      metadata: { app: 'octree', user_id: 'user-1', plan: 'credits_100', credits: '100' },
      payment_intent_data: { metadata: { app: 'octree', user_id: 'user-1', plan: 'credits_100' } },
      customer_creation: 'always',
    });
    expect(params).not.toHaveProperty('subscription_data');
  });

  it('does not ask Checkout to create a customer when one is already known', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'credits_100', customerId: 'cus_9' });
    expect(params).not.toHaveProperty('customer_creation');
    expect(params.customer).toBe('cus_9');
  });

  it('opens a one-time payment session for the single generation, back to /generate, with generation_credits metadata', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'generate_single' });

    expect(params).toMatchObject({
      mode: 'payment',
      success_url: 'https://app.example.com/generate?purchased=1',
      cancel_url: 'https://app.example.com/checkout/canceled?to=%2Fgenerate&plan=generate_single',
      metadata: { app: 'octree', user_id: 'user-1', plan: 'generate_single', generation_credits: '1' },
      payment_intent_data: { metadata: { app: 'octree', user_id: 'user-1', plan: 'generate_single' } },
      customer_creation: 'always',
    });
    // Never the edit-credit key: the webhook grants the two products independently.
    expect(params.metadata).not.toHaveProperty('credits');
    expect(params).not.toHaveProperty('subscription_data');
  });

  it('accepts and maps the single generation plan', () => {
    expect(resolveCheckoutPlan({ plan: 'generate_single' })).toEqual({
      ok: true,
      plan: 'generate_single',
      withTrial: false,
    });
    expect(lookupKeyForPlan('generate_single')).toBe('octree_generate_single');
  });
});

describe('checkout offers', () => {
  it('keeps a known offer for the monthly plan', () => {
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: 'welcome30' })).toMatchObject({ ok: true, plan: 'monthly', offer: 'welcome30' });
    expect(resolveCheckoutPlan({ offer: 'welcome30' })).toMatchObject({ ok: true, plan: 'monthly', offer: 'welcome30' });
    // The link in an email sent before the offer changed.
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: 'welcome50' })).toMatchObject({ ok: true, plan: 'monthly', offer: 'welcome50' });
  });

  it('drops an offer for annual, semester and the one-off purchases without failing', () => {
    for (const plan of ['annual', 'semester', 'credits_100', 'generate_single']) {
      const resolved = resolveCheckoutPlan({ plan, offer: 'welcome30' });
      expect(resolved.ok).toBe(true);
      expect(resolved).not.toHaveProperty('offer');
    }
  });

  it('refuses an unknown offer and treats empty values as none', () => {
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: 'WELCOME50' })).toEqual({ ok: false, error: 'Unknown offer: WELCOME50' });
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: 50 })).toMatchObject({ ok: false });
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: null })).not.toHaveProperty('offer');
    expect(resolveCheckoutPlan({ plan: 'monthly', offer: '' })).not.toHaveProperty('offer');
    expect(resolveCheckoutPlan({ plan: 'monthly' })).not.toHaveProperty('offer');
  });

  const base = {
    priceId: 'price_123',
    userId: 'user-1',
    customerId: null,
    email: 'buyer@example.com',
    origin: 'https://app.example.com',
    nowSeconds: 1_800_000_000,
  };

  it('puts the coupon on the session itself (no promotion code) and tags the metadata', () => {
    const params = buildCheckoutSessionParams({
      ...base,
      plan: 'monthly',
      offer: 'welcome30',
      couponId: 'octree-first-month-30',
    });
    expect(params.discounts).toEqual([{ coupon: 'octree-first-month-30' }]);
    // Stripe refuses a promotion-code box next to a prefilled discount.
    expect(params).not.toHaveProperty('allow_promotion_codes');
    // No Stripe recovery link: it would reopen the discounted session for 30
    // days without the first-time check. The recovery email links to /buy.
    expect(params).not.toHaveProperty('after_expiration');
    expect(params.expires_at).toBe(base.nowSeconds + CHECKOUT_SESSION_TTL_SECONDS);
    expect(params.metadata).toMatchObject({ offer: 'welcome30' });
    expect(params.subscription_data?.metadata).toMatchObject({ offer: 'welcome30' });
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
  });

  it('is unchanged without an offer or without its coupon id', () => {
    const plain = buildCheckoutSessionParams({ ...base, plan: 'monthly' });
    expect(buildCheckoutSessionParams({ ...base, plan: 'monthly', offer: 'welcome30', couponId: null })).toEqual(plain);
    expect(buildCheckoutSessionParams({ ...base, plan: 'monthly', couponId: 'octree-first-month-30' })).toEqual(plain);
    expect(plain.allow_promotion_codes).toBe(true);
    expect(plain.discounts).toBeUndefined();
    // An ordinary checkout keeps Stripe's recovery link.
    expect(plain.after_expiration).toEqual({ recovery: { enabled: true, allow_promotion_codes: true } });
  });
});

describe('export_single (one-off export unlock for one project)', () => {
  const projectId = '2f1c7d4e-8a9b-4c3d-9e2f-1a2b3c4d5e6f';
  const base = {
    priceId: 'price_export',
    userId: 'user-1',
    customerId: null,
    email: 'buyer@example.com',
    origin: 'https://app.example.com',
    nowSeconds: 1_800_000_000,
  };

  it('requires a uuid projectId and carries it through', () => {
    expect(resolveCheckoutPlan({ plan: 'export_single', projectId, source: 'paywall' })).toEqual({
      ok: true,
      plan: 'export_single',
      withTrial: false,
      source: 'paywall',
      projectId,
    });
    for (const bad of [undefined, null, '', 'not-a-uuid', 42, `${projectId}x`]) {
      expect(resolveCheckoutPlan({ plan: 'export_single', projectId: bad })).toEqual({
        ok: false,
        error: EXPORT_PROJECT_REQUIRED_MESSAGE,
      });
    }
  });

  it('ignores projectId for every other plan', () => {
    for (const plan of ['monthly', 'annual', 'semester', 'credits_100', 'generate_single'] as const) {
      const resolved = resolveCheckoutPlan({ plan, projectId });
      expect(resolved).toEqual({ ok: true, plan, withTrial: false });
    }
  });

  it('drops the welcome50 offer silently (it is not a subscription)', () => {
    const resolved = resolveCheckoutPlan({ plan: 'export_single', projectId, offer: 'welcome50' });
    expect(resolved.ok).toBe(true);
    expect(resolved).not.toHaveProperty('offer');
  });

  it('maps to the octree_export_single lookup key', () => {
    expect(lookupKeyForPlan('export_single')).toBe('octree_export_single');
  });

  it('opens a one-time payment session that returns to the project', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'export_single', projectId, source: 'paywall' });

    expect(params).toMatchObject({
      mode: 'payment',
      line_items: [{ price: 'price_export', quantity: 1 }],
      success_url: `https://app.example.com/projects/${projectId}?export=unlocked`,
      cancel_url: `https://app.example.com/checkout/canceled?to=%2Fprojects%2F${projectId}&plan=export_single&source=paywall`,
      customer_email: 'buyer@example.com',
      customer_creation: 'always',
      allow_promotion_codes: true,
      expires_at: base.nowSeconds + CHECKOUT_SESSION_TTL_SECONDS,
      after_expiration: { recovery: { enabled: true, allow_promotion_codes: true } },
    });
    const metadata = { app: 'octree', user_id: 'user-1', plan: 'export_single', source: 'paywall', export_project_id: projectId };
    expect(params.metadata).toEqual(metadata);
    expect(params.payment_intent_data?.metadata).toEqual(metadata);
    // Neither one-off credit key: the webhook grants only the export unlock.
    expect(params.metadata).not.toHaveProperty('credits');
    expect(params.metadata).not.toHaveProperty('generation_credits');
    expect(params).not.toHaveProperty('subscription_data');
  });

  it('reuses a known customer', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'export_single', projectId, customerId: 'cus_9' });
    expect(params.customer).toBe('cus_9');
    expect(params).not.toHaveProperty('customer_creation');
  });

  it('refuses to build a session without the project', () => {
    expect(() => buildCheckoutSessionParams({ ...base, plan: 'export_single' })).toThrow(EXPORT_PROJECT_REQUIRED_MESSAGE);
  });

  it('never writes export_project_id for other plans', () => {
    const params = buildCheckoutSessionParams({ ...base, plan: 'generate_single', projectId });
    expect(params.metadata).not.toHaveProperty('export_project_id');
    expect(params.success_url).toBe('https://app.example.com/generate?purchased=1');
  });
});
