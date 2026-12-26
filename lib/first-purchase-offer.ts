import {
  CHECKOUT_OFFERS,
  WARM_LEAD_OFFER_ID,
  discountedAmount,
  type CheckoutOfferId,
} from '@/lib/checkout-offers';
import {
  proEntitlement,
  type EntitlementRow,
  type StripeStatusReport,
} from '@/lib/subscription/entitlement';
import { PRO_PLANS } from '@/data/constants';

/**
 * The first-purchase offer: the warm_lead_offer discount (welcome30, 30% off
 * the first Pro month) shown in the paywall and on /buy to a user who has
 * never paid for anything. Pure and browser-safe; the server side (the
 * purchase ledgers) is lib/first-purchase-offer-server.ts.
 *
 * The rule is "no prior purchase of any kind on record" (`neverPurchased`).
 * It is decided from our own tables only, never from Stripe, so the paywall
 * (GET /api/subscription-status, read for nearly every free user on every
 * status fetch) and the /buy server render decide it the same way and add
 * no Stripe call. The checkout route applies the same rule before it puts
 * the coupon on a session, and one more check the pages cannot afford: an
 * account whose Stripe customer already had an Octree subscription (its
 * webhook late or lost, so the row carries no trace) pays full price.
 * The free trial of the onboarding plan step (lib/trial.ts) uses the same
 * rule, and a checkout carries the trial or the discount, never both.
 *
 * It is a standing offer with no deadline: nothing in the app counts it
 * down. (The 48-hour countdown the offer_v2 plan step showed until
 * 2026-12-26 was only enforced on that step; /buy and the checkout route
 * kept giving the discount after it ran out.)
 */

export const FIRST_PURCHASE_OFFER_ID: CheckoutOfferId = WARM_LEAD_OFFER_ID;

/**
 * Kill switch. Off when either
 *   - LIFECYCLE_WARM_LEAD_OFFER_ENABLED=false (the switch for the
 *     warm_lead_offer email, lib/lifecycle/config.ts: switching the offer
 *     off there switches it off everywhere), or
 *   - FIRST_PURCHASE_OFFER_ENABLED=false (just the in-app paywall and /buy
 *     auto-offer; the email keeps going).
 * Both default on.
 */
export function firstPurchaseOfferEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.LIFECYCLE_WARM_LEAD_OFFER_ENABLED !== 'false' && env.FIRST_PURCHASE_OFFER_ENABLED !== 'false';
}

/** The user_usage columns the rule reads. */
export interface FirstPurchaseOfferRow extends EntitlementRow {
  stripe_customer_id?: string | null;
  edit_credits?: number | null;
  generation_credits?: number | null;
}

export interface FirstPurchaseOfferContext {
  /** lib/paywall.ts `hasUnlimitedEdits(email)`: staff never see an offer. */
  hasUnlimited?: boolean;
  /** Stripe's effective status for the user's subscription, when the caller already has it. */
  stripeStatus?: StripeStatusReport;
  /**
   * A row in credit_purchases or generation_purchases, or a bought export
   * unlock (project_export_unlocks). The one-off purchases never write
   * stripe_customer_id, and a spent credit leaves the balance at 0, so the
   * ledgers are the only record of them.
   */
  hasPurchaseHistory?: boolean;
  env?: Record<string, string | undefined>;
}

/** Row statuses of an account that has never had a subscription. */
const NEVER_SUBSCRIBED_STATUSES: ReadonlySet<string> = new Set(['inactive']);

/**
 * Whether the account has never bought anything, by our own tables.
 *
 * False for: no row; allowlisted / `unlimited`; Pro by the entitlement rule;
 * `is_pro` set at all (a flag-only grant, or a stale row: either way not a
 * first purchase); a stored Stripe customer or subscription id (a trial
 * that was started counts: the webhook writes both); any row status other
 * than `inactive`/null (canceled, past_due, paused, ...: they paid once); a
 * non-zero edit or generation credit balance; a one-off purchase in the
 * ledgers.
 */
export function neverPurchased(
  row: FirstPurchaseOfferRow | null | undefined,
  now: Date = new Date(),
  context: Omit<FirstPurchaseOfferContext, 'env'> = {}
): boolean {
  const { hasUnlimited = false, stripeStatus, hasPurchaseHistory = false } = context;
  if (!row) return false;
  if (hasUnlimited || row.subscription_status === 'unlimited') return false;
  if (proEntitlement({ row, stripeStatus, hasUnlimited, now }).isPro) return false;
  if (row.is_pro) return false;
  // A Deadline Pass (running or not) was a purchase.
  if (row.pro_until) return false;
  if (row.stripe_customer_id || row.stripe_subscription_id) return false;
  if (row.subscription_status != null && !NEVER_SUBSCRIBED_STATUSES.has(row.subscription_status)) return false;
  if ((row.edit_credits ?? 0) > 0 || (row.generation_credits ?? 0) > 0) return false;
  if (hasPurchaseHistory) return false;
  return true;
}

/** The first-purchase offer for an account that has never bought anything (`neverPurchased`), else null; null too with the kill switch off. */
export function firstPurchaseOfferFor(
  row: FirstPurchaseOfferRow | null | undefined,
  now: Date = new Date(),
  context: FirstPurchaseOfferContext = {}
): CheckoutOfferId | null {
  const { env, ...rest } = context;
  if (!firstPurchaseOfferEnabled(env)) return null;
  return neverPurchased(row, now, rest) ? FIRST_PURCHASE_OFFER_ID : null;
}

/** Copy for the paywall's Pro card under an offer, from PRO_PLANS and the offer. */
export function firstPurchaseOfferCopy(
  offerId: CheckoutOfferId,
  /** The monthly plan at the visitor's price tier (lib/pricing-catalog.ts); list price by default. */
  monthly: { amount: number; price: string } = PRO_PLANS.monthly
) {
  const offer = CHECKOUT_OFFERS[offerId];
  const firstMonth = `$${discountedAmount(monthly.amount, offer.percentOff).toFixed(2)}`;
  return {
    /** "$20.98 first month, then $29.97/mo" */
    priceLine: `${firstMonth} first month, then ${monthly.price}/mo`,
    /** "30% off your first month, applied at checkout" */
    note: `${offer.label}, applied at checkout`,
    /** "Go Pro with 30% off" (the price line says it is the first month) */
    button: `Go Pro with ${offer.percentOff}% off`,
  };
}
