import type Stripe from 'stripe';

import type { DeliveryState } from '@/lib/email/delivery-status';
import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import { subscriptionPeriod } from '@/lib/stripe-subscription';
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
 * Between the two, a follow-up (the reminder, sent by the daily pass in
 * lib/subscription/price-migration-run.ts) names the subscriber's own renewal
 * date. Nobody is charged the new price unless both hold for that charge:
 *
 *   (a) the first notice is at least PRICE_NOTICE_DAYS and at most
 *       PRICE_NOTICE_MAX_DAYS old on the renewal date, and
 *   (b) a follow-up naming that renewal date went out no more than
 *       REMINDER_MAX_DAYS calendar days and at least
 *       REMINDER_MIN_BUSINESS_DAYS business days (Mon-Fri) before it.
 *
 * The renewal's calendar date, the day a follow-up goes out and the window
 * between them are read in BILLING_TIME_ZONE (see `billingDay`).
 *
 * A subscription that cannot be reminded in time for a renewal is not moved
 * for it: that renewal bills the old price and the next cycle gets its own
 * follow-up. `migrateDecision` is the gate; `reminderDecision` decides the
 * follow-up.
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
/**
 * A first notice older than this on the renewal date no longer covers that
 * renewal (a notice of a change is given at least 30 and at most 90 days
 * before it takes effect): the subscriber gets a new notice first.
 */
export const PRICE_NOTICE_MAX_DAYS = 90;
/**
 * The zone calendar dates are read in: the provider's own (Ontario), which
 * is also where the notice rules followed here come from. A UTC date is a
 * day late for an evening renewal in North America: "renews on the 16th"
 * for a charge at 8 pm on the 15th.
 */
export const BILLING_TIME_ZONE = 'America/Toronto';
/** How that zone is named to a subscriber, next to the renewal date. */
export const BILLING_TIME_ZONE_LABEL = 'Eastern Time';
/** The email provider's id of the first notice. */
export const PRICE_NOTICE_RESEND_ID_KEY = 'octree_price_notice_resend_id';
/** ISO date the follow-up went out. */
export const PRICE_REMINDER_SENT_KEY = 'octree_price_reminder_sent_at';
/** ISO date of the renewal the follow-up named. */
export const PRICE_REMINDER_FOR_KEY = 'octree_price_reminder_for';
/**
 * The email provider's id of the follow-up. Written as `pending` before the
 * email is sent and replaced with the id once it is: a follow-up whose id is
 * still `pending` may or may not have gone out, so it is neither sent again
 * nor counted as sent (the owner checks it).
 */
export const PRICE_REMINDER_RESEND_ID_KEY = 'octree_price_reminder_resend_id';
export const REMINDER_PENDING_ID = 'pending';
/**
 * The id of a first notice, or of a follow-up, that the email provider
 * reported as bounced. Kept on the subscription because the provider holds
 * delivery data for 30 days only, and a subscription is moved
 * PRICE_NOTICE_DAYS or more after its first notice: read from the provider
 * alone, a bounce would stop blocking on the day the move becomes possible.
 * The id ties the record to one message, so a notice or a follow-up sent
 * again (a new id) starts clean.
 */
export const PRICE_NOTICE_BOUNCED_KEY = 'octree_price_notice_bounced_id';
export const PRICE_REMINDER_BOUNCED_KEY = 'octree_price_reminder_bounced_id';
/**
 * First notices sent before this day told the reader to reply with
 * questions, and a reply could not be delivered: they carried no reply
 * address, and the sender's domain published no mail servers
 * (lib/email/reply-address.ts now refuses to send in that state). The
 * follow-up to such a notice says so.
 */
export const NOTICE_REPLIES_LOST_BEFORE = '2027-01-02';
/** The follow-up goes out no earlier than this many calendar days before the renewal... */
export const REMINDER_MAX_DAYS = 30;
/**
 * ...and at least this many business days before it: five, plus one for a
 * public holiday, which the Mon-Fri count does not know about.
 */
export const REMINDER_MIN_BUSINESS_DAYS = 6;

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
  Partial<Pick<Stripe.Subscription, 'cancel_at_period_end' | 'metadata' | 'currency' | 'current_period_end' | 'pause_collection'>> & {
    /** Newer API versions carry the period on the item (see subscriptionPeriod). */
    items: { data: Array<{ id: string; price: PriceLike; current_period_end?: number | null; current_period_start?: number | null }> };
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

/** What the delivery check found for the two emails; absent means not checked. */
export interface PriceChangeDelivery {
  notice?: DeliveryState;
  reminder?: DeliveryState;
}

export interface MigrateOptions {
  delivery?: PriceChangeDelivery;
  noticeDays?: number;
}

/** The follow-up recorded on a subscription, if any. */
export interface RecordedReminder {
  sentAt: string | null;
  renewalDate: string | null;
  resendId: string | null;
}

export function recordedReminder(subscription: Pick<SubscriptionLike, 'metadata'>): RecordedReminder | null {
  const metadata = subscription.metadata ?? {};
  const sentAt = metadata[PRICE_REMINDER_SENT_KEY] || null;
  const renewalDate = metadata[PRICE_REMINDER_FOR_KEY] || null;
  const resendId = metadata[PRICE_REMINDER_RESEND_ID_KEY] || null;
  if (!sentAt && !renewalDate && !resendId) return null;
  return { sentAt, renewalDate, resendId };
}

/**
 * The common gate of the follow-up and the move, after the common rules:
 * the notice, the renewal date, and whether the renewal is covered by the
 * first notice at all. `target` and the dates when it passes.
 */
function renewalGate(
  subscription: SubscriptionLike,
  now: Date,
  delivery: PriceChangeDelivery,
  noticeDays: number
): PriceChangeDecision | { target: PriceChangeTarget; renewal: string; effective: string } {
  const common = commonDecision(subscription);
  if ('action' in common) return common;
  const { target } = common;
  // A trial is notified (above) but followed up and moved only once it is paying.
  if (subscription.status !== 'active') return { action: 'skip', reason: `status ${subscription.status}`, target };
  if (subscription.pause_collection) return { action: 'skip', reason: 'collection paused', target };
  const sentAt = subscription.metadata?.[PRICE_NOTICE_SENT_KEY];
  const sentMs = sentAt ? Date.parse(sentAt) : NaN;
  if (!Number.isFinite(sentMs)) {
    return { action: 'needs-owner', reason: 'no notice recorded; run price-change:notify first', target };
  }
  if (delivery.notice === 'bounced') {
    return { action: 'needs-owner', reason: `first notice (${sentAt}) bounced`, target };
  }
  const renewal = renewalDate(subscription);
  if (!renewal) return { action: 'needs-owner', reason: 'no renewal date on the subscription', target };
  const effective = isoDate(priceChangeEffectiveDate(new Date(sentMs), noticeDays));
  if (renewal < effective) {
    return { action: 'skip', reason: `renewal ${renewal} is before ${effective}; it bills the old price`, target };
  }
  const covers = isoDate(priceChangeEffectiveDate(new Date(sentMs), PRICE_NOTICE_MAX_DAYS));
  if (renewal > covers) {
    // A notice covers a renewal at most PRICE_NOTICE_MAX_DAYS ahead, so a new
    // one sent before this day would not cover it either. Until then there is
    // nothing for the owner to do (an annual plan can be months away).
    const newNoticeFrom = addDays(renewal, -PRICE_NOTICE_MAX_DAYS);
    if (billingDay(now) < newNoticeFrom) {
      return {
        action: 'skip',
        reason: `renewal ${renewal} is more than ${PRICE_NOTICE_MAX_DAYS} days after the first notice (${sentAt}); a new notice is due from ${newNoticeFrom}`,
        target,
      };
    }
    return {
      action: 'needs-owner',
      reason: `first notice (${sentAt}) is more than ${PRICE_NOTICE_MAX_DAYS} days before the ${renewal} renewal; send a new notice first (clear ${PRICE_NOTICE_SENT_KEY}, then price-change:notify)`,
      target,
    };
  }
  return { target, renewal, effective };
}

/**
 * Whether to move a subscription to the new price today (the daily pass and
 * scripts/price-change-migrate.ts). Only when its next renewal is at least
 * PRICE_NOTICE_DAYS and at most PRICE_NOTICE_MAX_DAYS after the first
 * notice, the notice period has passed,
 * and a follow-up naming that renewal was sent inside its window
 * (`reminderWindow`), on an earlier day (so its delivery has been read),
 * and did not bounce.
 */
export function migrateDecision(
  subscription: SubscriptionLike,
  now: Date,
  options: MigrateOptions = {}
): PriceChangeDecision {
  const delivery = options.delivery ?? {};
  const gate = renewalGate(subscription, now, delivery, options.noticeDays ?? PRICE_NOTICE_DAYS);
  if ('action' in gate) return gate;
  const { target, renewal, effective } = gate;
  if (isoDate(now) < effective) {
    return { action: 'skip', reason: `notice period ends ${effective}`, target };
  }
  const reminder = recordedReminder(subscription);
  if (!reminder?.renewalDate) {
    return { action: 'skip', reason: `no follow-up sent for the ${renewal} renewal`, target };
  }
  if (reminder.renewalDate !== renewal) {
    return {
      action: 'skip',
      reason: `follow-up named ${reminder.renewalDate} but the renewal is now ${renewal}; no follow-up sent for ${renewal}`,
      target,
    };
  }
  if (!reminder.resendId || reminder.resendId === REMINDER_PENDING_ID) {
    return { action: 'needs-owner', reason: `follow-up for ${renewal} not confirmed as sent (no message id recorded)`, target };
  }
  const window = reminderWindow(renewal);
  if (!reminder.sentAt || !isInReminderWindow(reminder.sentAt, renewal)) {
    return {
      action: 'needs-owner',
      reason: `follow-up for ${renewal} sent on ${reminder.sentAt ?? '?'}, outside ${window.opens}..${window.closes}`,
      target,
    };
  }
  if (delivery.reminder === 'bounced') {
    return { action: 'needs-owner', reason: `follow-up for ${renewal} bounced`, target };
  }
  if (reminder.sentAt.slice(0, 10) >= billingDay(now)) {
    // Moved seconds after sending, a bounce could not show yet. The window
    // closes at least REMINDER_MIN_BUSINESS_DAYS before the renewal, so the
    // next daily run, which reads the follow-up's delivery first, is in time.
    return { action: 'skip', reason: `follow-up for ${renewal} sent today; moves on a later run, after its delivery is checked`, target };
  }
  return { action: 'migrate', reason: `to ${formatUsd(target.newAmountCents)} from the ${renewal} renewal`, target };
}

export type ReminderAction = 'remind' | 'sent' | 'wait' | 'too-late' | 'blocked' | 'needs-owner' | 'none';

export interface ReminderDecision {
  action: ReminderAction;
  reason: string;
  /** The renewal the follow-up is (or would be) for. */
  renewalDate: string | null;
}

export interface ReminderOptions {
  delivery?: PriceChangeDelivery;
  /** Whether the provider details the email must carry are configured (lib/business-details.ts). */
  businessConfigured: boolean;
  /**
   * Why a reply to the follow-up would not reach the provider
   * (lib/email/reply-address.ts), or null when it would. The follow-up tells
   * the subscriber to reply to cancel, so it is not sent while this is set.
   */
  replyProblem: string | null;
  noticeDays?: number;
}

/**
 * Whether to send the follow-up for a subscription's next renewal today:
 *
 *   none        the common rules, the renewal bills the old price anyway, or it
 *               is too far off for a new notice to cover it yet
 *   sent        a follow-up for this renewal is already recorded
 *   wait        the window for this renewal has not opened yet
 *   remind      inside the window: send it
 *   too-late    the window has closed: this renewal bills the old price, the
 *               next one gets its own follow-up
 *   blocked     inside the window, but the business details are not configured,
 *               or a reply to the email would not reach the provider
 *   needs-owner the first notice bounced, or is too old for this renewal and
 *               a new one would cover it, or no renewal date
 *
 * A follow-up for a renewal is sent at most once: any record naming the
 * renewal (even one still `pending`) means `sent`.
 */
export function reminderDecision(subscription: SubscriptionLike, now: Date, options: ReminderOptions): ReminderDecision {
  const gate = renewalGate(subscription, now, options.delivery ?? {}, options.noticeDays ?? PRICE_NOTICE_DAYS);
  if ('action' in gate) {
    return { action: gate.action === 'needs-owner' ? 'needs-owner' : 'none', reason: gate.reason, renewalDate: renewalDate(subscription) };
  }
  const { renewal } = gate;
  const reminder = recordedReminder(subscription);
  if (reminder?.renewalDate === renewal) {
    return { action: 'sent', reason: `follow-up for ${renewal} sent on ${reminder.sentAt ?? '?'}`, renewalDate: renewal };
  }
  const today = billingDay(now);
  const window = reminderWindow(renewal);
  if (today < window.opens) {
    return { action: 'wait', reason: `follow-up for ${renewal} goes out from ${window.opens}`, renewalDate: renewal };
  }
  if (today > window.closes) {
    return {
      action: 'too-late',
      reason: `too late to follow up for ${renewal} (last day ${window.closes}); that renewal bills the old price`,
      renewalDate: renewal,
    };
  }
  const blockers = [options.businessConfigured ? null : 'business details not configured', options.replyProblem].filter(Boolean);
  if (blockers.length) {
    return { action: 'blocked', reason: blockers.join('; '), renewalDate: renewal };
  }
  return { action: 'remind', reason: `follow-up for ${renewal}`, renewalDate: renewal };
}

/** The date of a subscription's next renewal (the end of its current period) in the billing zone, or null. */
export function renewalDate(subscription: SubscriptionLike): string | null {
  const { end } = subscriptionPeriod(subscription);
  return end === null ? null : billingDay(new Date(end * 1000));
}

const billingDayParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: BILLING_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** YYYY-MM-DD of a moment in BILLING_TIME_ZONE. */
export function billingDay(date: Date): string {
  const parts = Object.fromEntries(billingDayParts.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function parseIsoDay(day: string): Date {
  return new Date(`${day.slice(0, 10)}T00:00:00Z`);
}

/** `day` (YYYY-MM-DD) plus `days` calendar days. */
export function addDays(day: string, days: number): string {
  const date = parseIsoDay(day);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

export function isBusinessDay(day: string): boolean {
  const weekday = parseIsoDay(day).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

/** The number of business days d (Mon-Fri) with from <= d < to. */
export function businessDaysBetween(from: string, to: string): number {
  let count = 0;
  for (let day = from.slice(0, 10); day < to; day = addDays(day, 1)) {
    if (isBusinessDay(day)) count += 1;
  }
  return count;
}

/**
 * The days a follow-up for a renewal may go out: from `REMINDER_MAX_DAYS`
 * calendar days before it to the last day that still leaves
 * `REMINDER_MIN_BUSINESS_DAYS` business days before it (both inclusive).
 * For a renewal on Friday 2027-01-15: 2026-12-16 to Thursday 2027-01-07.
 */
export function reminderWindow(renewal: string): { opens: string; closes: string } {
  let closes = renewal.slice(0, 10);
  let counted = 0;
  while (counted < REMINDER_MIN_BUSINESS_DAYS) {
    closes = addDays(closes, -1);
    if (isBusinessDay(closes)) counted += 1;
  }
  return { opens: addDays(renewal, -REMINDER_MAX_DAYS), closes };
}

export function isInReminderWindow(sentAt: string, renewal: string): boolean {
  const sent = sentAt.slice(0, 10);
  const { opens, closes } = reminderWindow(renewal);
  return sent >= opens && sent <= closes;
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
