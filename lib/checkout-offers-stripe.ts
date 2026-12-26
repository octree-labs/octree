import type Stripe from 'stripe';

import { CHECKOUT_OFFERS, LEGACY_PROMOTION_CODES, type CheckoutOfferId } from '@/lib/checkout-offers';

/**
 * The Stripe side of lib/checkout-offers.ts: makes sure an offer's coupon
 * exists and returns the coupon id Checkout's `discounts` takes. Same
 * idempotent, race-safe steps as the save coupon (lib/subscription-save.ts):
 * retrieve, else create, and on `resource_already_exists` use what the other
 * request created. Takes the Stripe client as an argument (lib/stripe.ts is
 * server-only and tests pass a fake).
 *
 * No promotion code is created: the discount reaches a session only when the
 * server puts the coupon on it, and the server does that only for the plans
 * the offer names and for a first-time buyer (app/api/checkout-session).
 */

export type OfferStripe = {
  coupons: Pick<Stripe.CouponsResource, 'retrieve' | 'create'>;
  promotionCodes: Pick<Stripe.PromotionCodesResource, 'list' | 'update'>;
};

function stripeErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

async function resolveOfferCoupon(offerId: CheckoutOfferId, stripe: OfferStripe): Promise<string> {
  const offer = CHECKOUT_OFFERS[offerId];
  try {
    const existing = await stripe.coupons.retrieve(offer.coupon);
    // The id is ours, but a coupon made by hand under it with other terms
    // must not be applied as if it were this offer.
    if (existing.percent_off !== offer.percentOff || existing.duration !== 'once' || existing.valid === false) {
      throw new Error(
        `Stripe coupon ${offer.coupon} is not ${offer.percentOff}% off once (percent_off=${existing.percent_off}, duration=${existing.duration}, valid=${existing.valid})`
      );
    }
    return offer.coupon;
  } catch (error) {
    if (stripeErrorCode(error) !== 'resource_missing') throw error;
  }
  try {
    await stripe.coupons.create({
      id: offer.coupon,
      name: offer.label,
      percent_off: offer.percentOff,
      duration: 'once',
    });
  } catch (error) {
    // Two requests raced past the retrieve; the other one won.
    if (stripeErrorCode(error) !== 'resource_already_exists') throw error;
  }
  return offer.coupon;
}

/**
 * The id of the coupon a promotion code is for. `coupon` up to API version
 * 2025-08-27 (the SDK here is pinned below it); `promotion.coupon` after.
 */
function promotionCouponId(promo: unknown): string | null {
  const { coupon, promotion } = (promo ?? {}) as {
    coupon?: string | { id?: string } | null;
    promotion?: { coupon?: string | { id?: string } | null } | null;
  };
  const found = coupon ?? promotion?.coupon ?? null;
  return typeof found === 'string' ? found : (found?.id ?? null);
}

/**
 * Deactivates the promotion codes earlier versions printed
 * (LEGACY_PROMOTION_CODES): WELCOME50 could be typed into the promotion-code
 * box of an annual or semester checkout and took 50% off that first payment.
 * Only a code on the coupon Octree created it on is touched; a code of the
 * same name on any other coupon (the Stripe account is shared) is left
 * alone. Returns how many were deactivated; an already inactive code is not
 * listed and costs one read.
 */
export async function retireLegacyPromotionCodes(
  stripe: Pick<OfferStripe, 'promotionCodes'>,
  codes: readonly { code: string; coupon: string }[] = LEGACY_PROMOTION_CODES
): Promise<number> {
  let retired = 0;
  for (const { code, coupon } of codes) {
    const { data } = await stripe.promotionCodes.list({ code, active: true, limit: 10 });
    for (const promo of data) {
      if (promotionCouponId(promo) !== coupon) continue;
      await stripe.promotionCodes.update(promo.id, { active: false });
      retired += 1;
    }
  }
  return retired;
}

const cache = new Map<CheckoutOfferId, Promise<string | null>>();
let legacyRetired: Promise<void> | null = null;

/** Test hook: forget the cached coupon ids and the legacy-code check. */
export function resetOfferCouponsForTests(): void {
  cache.clear();
  legacyRetired = null;
}

/**
 * Once per process, never throwing; a failure is retried by the next call.
 * Called from every checkout (not only one that carries an offer), so the
 * legacy code stops working as soon as this version serves a checkout.
 */
export function retireLegacyPromotionCodesOnce(stripe: Pick<OfferStripe, 'promotionCodes'>): Promise<void> {
  if (!legacyRetired) {
    legacyRetired = retireLegacyPromotionCodes(stripe)
      .then((count) => {
        if (count > 0) console.log(`[checkout-offers] deactivated ${count} legacy promotion code(s)`);
      })
      .catch((error) => {
        console.error('[checkout-offers] could not deactivate legacy promotion codes:', error);
        legacyRetired = null;
      });
  }
  return legacyRetired;
}

/**
 * The Stripe coupon id of the offer, created once if needed. Cached per
 * process. Null when Stripe refuses or fails: the caller then opens a
 * checkout without the discount, never no checkout. A failure is not
 * cached, so the next request tries again.
 */
export function ensureOfferCoupon(offerId: CheckoutOfferId, stripe: OfferStripe): Promise<string | null> {
  let pending = cache.get(offerId);
  if (!pending) {
    pending = resolveOfferCoupon(offerId, stripe).catch((error) => {
      console.error(`[checkout-offers] coupon for ${offerId} failed:`, error);
      cache.delete(offerId);
      return null;
    });
    cache.set(offerId, pending);
  }
  return pending;
}
