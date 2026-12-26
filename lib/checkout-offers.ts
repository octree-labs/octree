/**
 * Discount offers a checkout can carry (`/buy?offer=<id>`, then `{ offer }`
 * in the /api/checkout-session body). The server applies only offers listed
 * here; the browser may only name one. Pure constants with no Stripe import,
 * so the buy page can use them; the Stripe side (creating the coupon) is
 * lib/checkout-offers-stripe.ts.
 *
 * An offer is a Stripe coupon the server puts on the session itself
 * (`discounts: [{ coupon }]`), only for the plans the offer names and only
 * for a buyer who has never bought anything (app/api/checkout-session). There
 * is no promotion code: nothing a customer could type into the
 * promotion-code box of another plan's checkout. (Until 2026-12-26 the offer
 * was the promotion code WELCOME50, printed on /buy and in the offer email,
 * and typing it into an annual checkout took 50% off the first year. That
 * code is deactivated the first time this version serves a checkout:
 * LEGACY_PROMOTION_CODES.)
 */

export const CHECKOUT_OFFER_IDS = ['welcome30', 'welcome50'] as const;
export type CheckoutOfferId = (typeof CHECKOUT_OFFER_IDS)[number];

/** The recurring plans; the one-off purchases (credits_100, generate_single) never take an offer. */
export type OfferPlan = 'monthly' | 'annual' | 'semester';

export interface CheckoutOffer {
  /** Stripe coupon id; created on first use with the fields below (once, percent off). */
  coupon: string;
  percentOff: number;
  /** Coupon name and banner copy. */
  label: string;
  /** Plans the offer applies to; any other plan checks out without it. */
  plans: readonly OfferPlan[];
  /**
   * True for an offer the app no longer hands out: it is honoured when a
   * link names it (an email already sent), and never chosen by the app.
   */
  linkOnly?: boolean;
}

export const CHECKOUT_OFFERS: Record<CheckoutOfferId, CheckoutOffer> = {
  // The first-purchase offer since 2026-12-26 (it was 50% before).
  welcome30: {
    // Prefixed: the Stripe account is shared with another product, and a
    // coupon id is account-wide.
    coupon: 'octree-first-month-30',
    percentOff: 30,
    label: '30% off your first month',
    // "your first month": the monthly plan only. An annual or semester
    // checkout that carries the offer opens at full price (no error).
    plans: ['monthly'],
  },
  // The offer until 2026-12-26. warm_lead_offer emails sent before then link
  // to /buy?offer=welcome50 and promised 50%: those links keep working.
  welcome50: {
    coupon: 'first-month-50',
    percentOff: 50,
    label: '50% off your first month',
    plans: ['monthly'],
    linkOnly: true,
  },
};

/**
 * Promotion codes earlier versions created and printed, each with the
 * coupon it was created on. They are deactivated in Stripe the first time
 * this version serves a checkout (lib/checkout-offers-stripe.ts), so they
 * can no longer be typed in. The coupon is part of the match: the Stripe
 * account is shared with another product, and a code of the same name on
 * any other coupon is not Octree's to touch.
 */
export const LEGACY_PROMOTION_CODES: readonly { code: string; coupon: string }[] = [
  { code: 'WELCOME50', coupon: 'first-month-50' },
];

/** The offer in the warm_lead_offer email (lib/email/lifecycle). */
export const WARM_LEAD_OFFER_ID: CheckoutOfferId = 'welcome30';
export const WARM_LEAD_OFFER = CHECKOUT_OFFERS[WARM_LEAD_OFFER_ID];

export function isCheckoutOfferId(value: unknown): value is CheckoutOfferId {
  return typeof value === 'string' && (CHECKOUT_OFFER_IDS as readonly string[]).includes(value);
}

export function offerAppliesToPlan(offerId: CheckoutOfferId, plan: string): plan is OfferPlan {
  return (CHECKOUT_OFFERS[offerId].plans as readonly string[]).includes(plan);
}

/** The warm_lead_offer email's link: /buy with the offer pre-applied. */
export function warmLeadOfferUrl(appUrl: string): string {
  return `${appUrl}/buy?offer=${WARM_LEAD_OFFER_ID}&utm_source=lifecycle&utm_campaign=warm_lead_offer`;
}

/**
 * The first payment under a percent-off offer, in major units: $20.98 for
 * 30% off $29.97. Worked in cents with the discount rounded to the nearest
 * cent, as Stripe does.
 */
export function discountedAmount(amount: number, percentOff: number): number {
  const cents = Math.round(amount * 100);
  return (cents - Math.round((cents * percentOff) / 100)) / 100;
}
