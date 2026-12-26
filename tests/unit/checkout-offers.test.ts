import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  CHECKOUT_OFFERS,
  LEGACY_PROMOTION_CODES,
  WARM_LEAD_OFFER,
  WARM_LEAD_OFFER_ID,
  discountedAmount,
  isCheckoutOfferId,
  offerAppliesToPlan,
  warmLeadOfferUrl,
} from '@/lib/checkout-offers';
import {
  ensureOfferCoupon,
  resetOfferCouponsForTests,
  retireLegacyPromotionCodes,
  retireLegacyPromotionCodesOnce,
} from '@/lib/checkout-offers-stripe';

describe('checkout offer constants', () => {
  it('hands out welcome30: 30% off the first month, monthly plan only', () => {
    expect(WARM_LEAD_OFFER_ID).toBe('welcome30');
    expect(WARM_LEAD_OFFER).toBe(CHECKOUT_OFFERS.welcome30);
    expect(isCheckoutOfferId('welcome30')).toBe(true);
    expect(isCheckoutOfferId('WELCOME30')).toBe(false);
    expect(CHECKOUT_OFFERS.welcome30).toMatchObject({
      coupon: 'octree-first-month-30',
      percentOff: 30,
      label: '30% off your first month',
    });
    expect(CHECKOUT_OFFERS.welcome30.linkOnly).toBeUndefined();
    expect(offerAppliesToPlan('welcome30', 'monthly')).toBe(true);
    expect(offerAppliesToPlan('welcome30', 'annual')).toBe(false);
    expect(offerAppliesToPlan('welcome30', 'semester')).toBe(false);
    expect(offerAppliesToPlan('welcome30', 'credits_100')).toBe(false);
    expect(offerAppliesToPlan('welcome30', 'generate_single')).toBe(false);
  });

  it('still knows welcome50 for links in emails already sent, on the coupon they were promised', () => {
    expect(isCheckoutOfferId('welcome50')).toBe(true);
    expect(CHECKOUT_OFFERS.welcome50).toMatchObject({ coupon: 'first-month-50', percentOff: 50, linkOnly: true });
    expect(offerAppliesToPlan('welcome50', 'monthly')).toBe(true);
    expect(offerAppliesToPlan('welcome50', 'annual')).toBe(false);
    expect(offerAppliesToPlan('welcome50', 'semester')).toBe(false);
  });

  it('no offer is deeper than 30% unless it is link-only, and none carries a typeable code', () => {
    for (const offer of Object.values(CHECKOUT_OFFERS)) {
      if (!offer.linkOnly) expect(offer.percentOff).toBeLessThanOrEqual(30);
      // A printed code could be typed into the checkout of another plan.
      expect(offer).not.toHaveProperty('promotionCode');
      expect(offer.plans).toEqual(['monthly']);
    }
  });

  it('prices the first payment like Stripe', () => {
    expect(discountedAmount(29.97, 30)).toBe(20.98);
    expect(discountedAmount(17.97, 30)).toBe(12.58);
    expect(discountedAmount(11.97, 30)).toBe(8.38);
    expect(discountedAmount(9.99, 50)).toBe(4.99);
    expect(discountedAmount(79, 50)).toBe(39.5);
    expect(discountedAmount(29, 50)).toBe(14.5);
  });

  it('builds the email link', () => {
    expect(warmLeadOfferUrl('https://app.example.com')).toBe(
      'https://app.example.com/buy?offer=welcome30&utm_source=lifecycle&utm_campaign=warm_lead_offer'
    );
  });
});

const stripeError = (code: string) => Object.assign(new Error(code), { code });

function fakeStripe() {
  return {
    coupons: { retrieve: vi.fn(), create: vi.fn() },
    promotionCodes: { list: vi.fn(), update: vi.fn() },
  };
}

describe('ensureOfferCoupon', () => {
  beforeEach(() => resetOfferCouponsForTests());

  const coupon = (over: Record<string, unknown> = {}) => ({
    id: 'octree-first-month-30',
    percent_off: 30,
    duration: 'once',
    valid: true,
    ...over,
  });

  it('uses the existing coupon and caches it', async () => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockResolvedValue(coupon());
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBe('octree-first-month-30');
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBe('octree-first-month-30');
    expect(stripe.coupons.retrieve).toHaveBeenCalledTimes(1);
    expect(stripe.coupons.retrieve).toHaveBeenCalledWith('octree-first-month-30');
    expect(stripe.coupons.create).not.toHaveBeenCalled();
  });

  it('creates the coupon when it does not exist: percent off, once, and nothing a customer can type', async () => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockRejectedValue(stripeError('resource_missing'));
    stripe.coupons.create.mockResolvedValue(coupon());
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBe('octree-first-month-30');
    expect(stripe.coupons.create).toHaveBeenCalledWith({
      id: 'octree-first-month-30',
      name: '30% off your first month',
      percent_off: 30,
      duration: 'once',
    });
    // No promotion code is ever created for an offer.
    expect(stripe.promotionCodes).not.toHaveProperty('create');
    expect(stripe.promotionCodes.list).not.toHaveBeenCalled();
  });

  it('resolves welcome50 (an old email link) to the coupon that email promised', async () => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockResolvedValue(coupon({ id: 'first-month-50', percent_off: 50 }));
    await expect(ensureOfferCoupon('welcome50', stripe as any)).resolves.toBe('first-month-50');
    expect(stripe.coupons.retrieve).toHaveBeenCalledWith('first-month-50');
  });

  it('survives a race on the coupon', async () => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockRejectedValue(stripeError('resource_missing'));
    stripe.coupons.create.mockRejectedValue(stripeError('resource_already_exists'));
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBe('octree-first-month-30');
  });

  it.each([
    ['another percentage', { percent_off: 50 }],
    ['a repeating duration', { duration: 'repeating' }],
    ['an amount off', { percent_off: null, amount_off: 500 }],
    ['an expired coupon', { valid: false }],
  ])('refuses a coupon under the id with other terms (%s), and does not cache the failure', async (_name, over) => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockResolvedValue(coupon(over));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBeNull();
    expect(stripe.coupons.create).not.toHaveBeenCalled();
    stripe.coupons.retrieve.mockResolvedValue(coupon());
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBe('octree-first-month-30');
    error.mockRestore();
  });

  it('returns null instead of throwing when Stripe is down', async () => {
    const stripe = fakeStripe();
    stripe.coupons.retrieve.mockRejectedValue(new Error('network'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ensureOfferCoupon('welcome30', stripe as any)).resolves.toBeNull();
    error.mockRestore();
  });
});

describe('retireLegacyPromotionCodes', () => {
  beforeEach(() => resetOfferCouponsForTests());

  it('names WELCOME50 on the coupon it was created on', () => {
    expect(LEGACY_PROMOTION_CODES).toEqual([{ code: 'WELCOME50', coupon: 'first-month-50' }]);
  });

  it('deactivates the active WELCOME50 code, so it can no longer be typed into another plan’s checkout', async () => {
    const stripe = fakeStripe();
    stripe.promotionCodes.list.mockResolvedValue({ data: [{ id: 'promo_1', code: 'WELCOME50', coupon: { id: 'first-month-50' } }] });
    stripe.promotionCodes.update.mockResolvedValue({});
    await expect(retireLegacyPromotionCodes(stripe as any)).resolves.toBe(1);
    expect(stripe.promotionCodes.list).toHaveBeenCalledWith({ code: 'WELCOME50', active: true, limit: 10 });
    expect(stripe.promotionCodes.update).toHaveBeenCalledWith('promo_1', { active: false });
  });

  it('reads the coupon where newer API versions put it', async () => {
    const stripe = fakeStripe();
    stripe.promotionCodes.list.mockResolvedValue({
      data: [{ id: 'promo_new_api', code: 'WELCOME50', promotion: { type: 'coupon', coupon: 'first-month-50' } }],
    });
    stripe.promotionCodes.update.mockResolvedValue({});
    await expect(retireLegacyPromotionCodes(stripe as any)).resolves.toBe(1);
    expect(stripe.promotionCodes.update).toHaveBeenCalledWith('promo_new_api', { active: false });
  });

  it('leaves a code of the same name on another coupon alone (the Stripe account is shared)', async () => {
    const stripe = fakeStripe();
    stripe.promotionCodes.list.mockResolvedValue({ data: [{ id: 'promo_other', code: 'WELCOME50', coupon: { id: 'someone-elses' } }] });
    await expect(retireLegacyPromotionCodes(stripe as any)).resolves.toBe(0);
    expect(stripe.promotionCodes.update).not.toHaveBeenCalled();
  });

  it('does nothing when the code is already inactive', async () => {
    const stripe = fakeStripe();
    stripe.promotionCodes.list.mockResolvedValue({ data: [] });
    await expect(retireLegacyPromotionCodes(stripe as any)).resolves.toBe(0);
    expect(stripe.promotionCodes.update).not.toHaveBeenCalled();
  });

  it('once per process, and never throws: a failure is retried by the next checkout', async () => {
    const stripe = fakeStripe();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    stripe.promotionCodes.list.mockRejectedValueOnce(new Error('network'));
    await expect(retireLegacyPromotionCodesOnce(stripe as any)).resolves.toBeUndefined();
    stripe.promotionCodes.list.mockResolvedValue({ data: [{ id: 'promo_1', code: 'WELCOME50', coupon: { id: 'first-month-50' } }] });
    stripe.promotionCodes.update.mockResolvedValue({});
    await retireLegacyPromotionCodesOnce(stripe as any);
    await retireLegacyPromotionCodesOnce(stripe as any);
    expect(stripe.promotionCodes.list).toHaveBeenCalledTimes(2);
    expect(stripe.promotionCodes.update).toHaveBeenCalledTimes(1);
    error.mockRestore();
    log.mockRestore();
  });
});
