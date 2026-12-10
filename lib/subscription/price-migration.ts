import type Stripe from 'stripe';

import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import {
  PRICE_DEFINITIONS,
  PRICE_LOOKUP_KEYS,
  PRICE_METADATA_KEY,
  PRICE_TIER_METADATA_KEY,
  isPriceLookupKey,
  type PriceLookupKey,
} from '@/lib/stripe-prices';
import {
  baseLookupKey,
  formatUsd,
  isPriceTier,
  regionalAmountCents,
  type PriceTier,
  type RegionalPlan,
} from '@/lib/regional-pricing';

/**
 * The 2026-12-08 Pro price increase for subscribers from before it, as two
 * steps with a notice period between them (scripts/price-change-notify.ts and
 * scripts/price-change-migrate.ts):
 *
 *   1. notify   email the subscriber the new price and the date it applies
 *               from, and record the date on the subscription's metadata
 *   2. migrate  once the notice period has passed, move the subscription's
 *               item to the current list price with no proration, so the next
 *               renewal is billed at the new amount
 *
 * Everything here is pure: the scripts hand in Stripe subscriptions and get
 * back an action and a reason, the same shape as reconcileDecision
 * (lib/subscription/entitlement.ts). Subscriptions that are cancelling,
 * past due or otherwise not `active` are skipped: they are on their way out
 * and a higher retry amount makes recovery less likely. Anything the rules
 * cannot place (a non-USD legacy price, a subscription with several items)
 * is `needs-owner` and never touched.
 */

/** ISO date (YYYY-MM-DD) the notice email went out, on the subscription's metadata. */
export const PRICE_NOTICE_SENT_KEY = 'octree_price_notice_sent_at';
/** ISO date the item was moved to the new price. */
export const PRICE_MIGRATED_KEY = 'octree_price_migrated_at';
/**
 * Set by hand on a subscription the owner has dealt with (or decided to
 * leave): a `needs-owner` row stops being reported. Any value counts.
 */
export const PRICE_CHANGE_ACK_KEY = 'octree_price_change_ack';
/** Days between the notice and the first renewal at the new price. */
export const PRICE_NOTICE_DAYS = 30;

/** The recurring plans whose list prices changed. */
const PLAN_BY_LOOKUP_KEY: Partial<Record<PriceLookupKey, RegionalPlan>> = {
  [PRICE_LOOKUP_KEYS.monthly]: 'monthly',
  [PRICE_LOOKUP_KEYS.annual]: 'annual',
  [PRICE_LOOKUP_KEYS.semester]: 'semester',
};

export interface PriceChangeTarget {
  lookupKey: PriceLookupKey;
  tier: PriceTier;
  plan: RegionalPlan;
  /** The current list amount for that plan and tier, in US cents. */
  newAmountCents: number;
}

/** The current list amount of a Pro plan at a price tier, in US cents. */
export function listAmountCents(plan: RegionalPlan, tier: PriceTier): number {
  const lookupKey = (Object.keys(PLAN_BY_LOOKUP_KEY) as PriceLookupKey[]).find((k) => PLAN_BY_LOOKUP_KEY[k] === plan);
  if (!lookupKey) throw new Error(`${plan} is not a Pro plan`);
  return tier === 'standard' ? PRICE_DEFINITIONS[lookupKey].unitAmount : regionalAmountCents(plan, tier);
}

export type PriceLike = Pick<Stripe.Price, 'id'> &
  Partial<Pick<Stripe.Price, 'lookup_key' | 'metadata' | 'currency' | 'unit_amount' | 'recurring'>>;

export type SubscriptionLike = Pick<Stripe.Subscription, 'id' | 'status'> &
  Partial<Pick<Stripe.Subscription, 'cancel_at_period_end' | 'metadata' | 'currency'>> & {
    items: { data: Array<{ id: string; price: PriceLike }> };
  };

/**
 * The current list price a subscription's price maps to: the same plan at
 * the same regional tier. null when the price is not one of the Pro plans
 * (a one-off purchase, the retired weekly plan, another product on the
 * Stripe account).
 */
export function priceChangeTarget(price: PriceLike | null | undefined): PriceChangeTarget | null {
  if (!price) return null;
  const rawKey = price.lookup_key ?? price.metadata?.[PRICE_METADATA_KEY];
  let lookupKey: PriceLookupKey | null = null;
  let tier: PriceTier = 'standard';
  if (typeof rawKey === 'string') {
    const base = baseLookupKey(rawKey);
    if (isPriceLookupKey(base)) lookupKey = base;
    const suffix = rawKey.slice(base.length + 2);
    const metadataTier = price.metadata?.[PRICE_TIER_METADATA_KEY];
    if (isPriceTier(metadataTier)) tier = metadataTier;
    else if (isPriceTier(suffix)) tier = suffix;
  } else if (price.id === STRIPE_PRICE_IDS.proAnnual) {
    lookupKey = PRICE_LOOKUP_KEYS.monthly; // the pre-lookup-key $9.99/month price
  }
  if (!lookupKey) return null;
  const plan = PLAN_BY_LOOKUP_KEY[lookupKey];
  if (!plan) return null;
  return { lookupKey, tier, plan, newAmountCents: listAmountCents(plan, tier) };
}

export type PriceChangeAction = 'notify' | 'migrate' | 'skip' | 'needs-owner';

export interface PriceChangeDecision {
  action: PriceChangeAction;
  reason: string;
  target: PriceChangeTarget | null;
}

function commonDecision(subscription: SubscriptionLike): PriceChangeDecision | { target: PriceChangeTarget } {
  const items = subscription.items.data;
  const price = items[0]?.price;
  const target = priceChangeTarget(price);
  const ack = subscription.metadata?.[PRICE_CHANGE_ACK_KEY];
  if (ack) return { action: 'skip', reason: `acknowledged by owner (${ack})`, target };
  if (subscription.status !== 'active' && subscription.status !== 'trialing') {
    return { action: 'skip', reason: `status ${subscription.status}`, target };
  }
  if (subscription.cancel_at_period_end) return { action: 'skip', reason: 'cancels at period end', target };
  if (subscription.metadata?.[PRICE_MIGRATED_KEY]) {
    return { action: 'skip', reason: `already moved on ${subscription.metadata[PRICE_MIGRATED_KEY]}`, target };
  }
  // Before the price is judged: a second item means the first may not be the Pro plan.
  if (items.length !== 1) return { action: 'needs-owner', reason: `${items.length} items`, target };
  if (!target) {
    // The six pre-lookup-key subscriptions are recognised only by the id in
    // lib/stripe-config.ts (their price lost its lookup key to the new price
    // and carries no metadata). A notified subscriber the rules cannot place
    // any more must reach the owner, not vanish into the skip count.
    const notifiedOn = subscription.metadata?.[PRICE_NOTICE_SENT_KEY];
    if (notifiedOn) {
      return { action: 'needs-owner', reason: `notified on ${notifiedOn} but the price is not recognised as a Pro plan`, target: null };
    }
    return { action: 'skip', reason: 'not an Octree Pro plan', target: null };
  }
  const currency = (price?.currency ?? subscription.currency ?? 'usd').toLowerCase();
  if (currency !== 'usd') return { action: 'needs-owner', reason: `${currency} subscription, list prices are usd`, target };
  if (typeof price?.unit_amount !== 'number') {
    return { action: 'needs-owner', reason: 'price has no unit_amount (tiered or custom)', target };
  }
  if (price.unit_amount >= target.newAmountCents) {
    return { action: 'skip', reason: 'already at or above the new price', target };
  }
  return { target };
}

/** Whether to send the notice to a subscription (scripts/price-change-notify.ts). */
export function noticeDecision(subscription: SubscriptionLike): PriceChangeDecision {
  const common = commonDecision(subscription);
  if ('action' in common) return common;
  const sentAt = subscription.metadata?.[PRICE_NOTICE_SENT_KEY];
  if (sentAt) return { action: 'skip', reason: `notice sent on ${sentAt}`, target: common.target };
  return { action: 'notify', reason: `notice for ${formatUsd(common.target.newAmountCents)}`, target: common.target };
}

/** The first day the new price may be billed from, `noticeDays` after the notice. */
export function priceChangeEffectiveDate(noticeSentAt: Date, noticeDays = PRICE_NOTICE_DAYS): Date {
  const effective = new Date(noticeSentAt.getTime());
  effective.setUTCDate(effective.getUTCDate() + noticeDays);
  return effective;
}

/** Whether to move a subscription to the new price today (scripts/price-change-migrate.ts). */
export function migrateDecision(
  subscription: SubscriptionLike,
  now: Date,
  noticeDays = PRICE_NOTICE_DAYS
): PriceChangeDecision {
  const common = commonDecision(subscription);
  if ('action' in common) return common;
  // A trial is notified (above) but moved only once it is paying.
  if (subscription.status !== 'active') return { action: 'skip', reason: `status ${subscription.status}`, target: common.target };
  const sentAt = subscription.metadata?.[PRICE_NOTICE_SENT_KEY];
  const sentMs = sentAt ? Date.parse(sentAt) : NaN;
  if (!Number.isFinite(sentMs)) {
    return { action: 'needs-owner', reason: 'no notice recorded; run price-change:notify first', target: common.target };
  }
  const effective = priceChangeEffectiveDate(new Date(sentMs), noticeDays);
  if (now.getTime() < effective.getTime()) {
    return { action: 'skip', reason: `notice period ends ${isoDate(effective)}`, target: common.target };
  }
  return { action: 'migrate', reason: `to ${formatUsd(common.target.newAmountCents)}`, target: common.target };
}

/** YYYY-MM-DD in UTC. */
export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** "month", "year", "4 months": the billing period of a recurring price, for copy. */
export function billingPeriodLabel(recurring: PriceLike['recurring']): string {
  if (!recurring) return 'period';
  const count = recurring.interval_count ?? 1;
  return count === 1 ? recurring.interval : `${count} ${recurring.interval}s`;
}
