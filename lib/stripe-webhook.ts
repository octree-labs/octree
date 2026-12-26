import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';

import { trackRedditConversion } from '@/lib/reddit-capi';
import {
  AnalyticsEvents,
  isCheckoutSource,
  isGenerateEntry,
  type AnalyticsEvent,
  type AnalyticsEventProperties,
  type CheckoutPlan,
  type CheckoutSource,
  type GenerateEntry,
} from '@/lib/analytics/events';
import { OCTREE_STRIPE_APP, isSubscriptionPlan, isPurchasePlan, isProjectId } from '@/lib/checkout-plans';
import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import { PRICE_LOOKUP_KEYS, PRICE_METADATA_KEY, isPriceLookupKey } from '@/lib/stripe-prices';
import { baseLookupKey, formatUsd } from '@/lib/regional-pricing';
import { isMissingExportUnlockSchema } from '@/lib/export-unlock';
import { UNASSIGNED_OFFER_VARIANT, isOfferVariant, type OfferVariant, type OfferVariantTag } from '@/lib/offer-v2/variant';

/** One server-side analytics event with its typed properties. */
export type ServerAnalyticsEvent = {
  [E in AnalyticsEvent]: { event: E; properties: AnalyticsEventProperties[E] };
}[AnalyticsEvent];

type SubscriptionInterval = AnalyticsEventProperties['subscription_started']['interval'];

const DELINQUENT_STATUSES = new Set(['past_due', 'unpaid']);
const RECOVERABLE_STATUSES = new Set(['past_due', 'unpaid', 'incomplete']);

const PLAN_BY_LOOKUP_KEY: Record<string, CheckoutPlan> = {
  [PRICE_LOOKUP_KEYS.monthly]: 'monthly',
  [PRICE_LOOKUP_KEYS.annual]: 'annual',
  [PRICE_LOOKUP_KEYS.semester]: 'semester',
};

/**
 * Which plan a Stripe price is. New prices are recognised by their
 * `lookup_key` or `metadata.octree_plan` (lib/stripe-prices.ts), never by a
 * hard-coded id; the two pre-existing prices (monthly, and the retired
 * weekly plan that existing subscribers are still on) fall back to the ids
 * in lib/stripe-config.ts.
 */
export function planFromPrice(
  price: Pick<Stripe.Price, 'id'> & Partial<Pick<Stripe.Price, 'lookup_key' | 'metadata'>> | null | undefined
): CheckoutPlan | 'unknown' {
  if (!price) return 'unknown';
  // A regional price (lib/regional-pricing.ts) is the same plan as its list
  // price: strip the tier suffix from its lookup key.
  const rawKey = price.lookup_key ?? price.metadata?.[PRICE_METADATA_KEY];
  const key = typeof rawKey === 'string' ? baseLookupKey(rawKey) : rawKey;
  if (isPriceLookupKey(key) && key in PLAN_BY_LOOKUP_KEY) return PLAN_BY_LOOKUP_KEY[key];
  if (price.id === STRIPE_PRICE_IDS.proAnnual) return 'monthly';
  if (price.id === STRIPE_PRICE_IDS.pro) return 'weekly';
  return 'unknown';
}

/**
 * The attribution lib/checkout-plans.ts wrote on the Checkout Session and
 * copied to the subscription: which button started the checkout and, from
 * /generate, how the visitor got there. Only the known values come back;
 * absent on sessions from before the metadata existed.
 */
export function checkoutAttributionFromMetadata(
  metadata: Stripe.Metadata | null | undefined
): { source?: CheckoutSource; entry?: GenerateEntry } {
  const attribution: { source?: CheckoutSource; entry?: GenerateEntry } = {};
  if (isCheckoutSource(metadata?.source)) attribution.source = metadata.source;
  if (isGenerateEntry(metadata?.entry)) attribution.entry = metadata.entry;
  return attribution;
}

/**
 * The `onboarding-offer-v2` variant the buyer was shown at checkout
 * (`metadata.offer_variant`), when valid. For what a page displays (the
 * guarantee on /success); events use `offerVariantFromMetadata`.
 */
export function shownOfferVariantFromMetadata(metadata: Stripe.Metadata | null | undefined): OfferVariant | null {
  const value = metadata?.offer_variant;
  return isOfferVariant(value) ? value : null;
}

/**
 * `offer_variant` for an analytics event about this checkout: the arm when
 * the experiment assigned it, `unassigned` when the checkout says it did not
 * (`metadata.offer_enrolled === '0'`, lib/checkout-plans.ts). Objects from
 * before that key existed carry only the variant and keep it.
 */
export function offerVariantFromMetadata(
  metadata: Stripe.Metadata | null | undefined
): { offer_variant?: OfferVariantTag } {
  const variant = shownOfferVariantFromMetadata(metadata);
  if (!variant) return {};
  return { offer_variant: metadata?.offer_enrolled === '0' ? UNASSIGNED_OFFER_VARIANT : variant };
}

/** Days of free trial the checkout granted (`metadata.trial_days`, lib/checkout-plans.ts); 0 for none. */
export function trialDaysFromMetadata(metadata: Stripe.Metadata | null | undefined): number {
  const days = Number.parseInt(String(metadata?.trial_days ?? ''), 10);
  return Number.isInteger(days) && days > 0 ? days : 0;
}

/** `metadata.plan` when it names a recurring plan; the Checkout Session wrote it. */
export function subscriptionPlanFromMetadata(metadata: Stripe.Metadata | null | undefined): CheckoutPlan | null {
  const plan = metadata?.plan;
  return isPurchasePlan(plan) && isSubscriptionPlan(plan) ? plan : null;
}

function intervalFromPrice(price: Stripe.Price | null | undefined): SubscriptionInterval {
  const interval = price?.recurring?.interval;
  return interval === 'month' || interval === 'week' || interval === 'year' || interval === 'day'
    ? interval
    : 'unknown';
}

/**
 * The price a Checkout Session sold. The line item is fetched from Stripe
 * because the webhook payload does not include it; any failure is null.
 */
async function checkoutSessionPrice(
  stripe: Pick<Stripe, 'checkout'>,
  session: Stripe.Checkout.Session
): Promise<Stripe.Price | null> {
  try {
    const items = await stripe.checkout.sessions.listLineItems(session.id, {
      limit: 1,
      expand: ['data.price'],
    });
    return items.data[0]?.price ?? null;
  } catch (error) {
    console.error('Could not read checkout line items for analytics:', error);
    return null;
  }
}

/** The price is the truth; the object's own metadata fills in when the price is not known. */
function planOf(price: Stripe.Price | null | undefined, metadata: Stripe.Metadata | null | undefined) {
  const fromPrice = planFromPrice(price);
  return fromPrice === 'unknown' ? (subscriptionPlanFromMetadata(metadata) ?? 'unknown') : fromPrice;
}

/**
 * The `subscription_started` properties for a paid Checkout Session; any
 * failure degrades to `unknown` rather than throwing.
 */
export async function describeCheckoutSessionPlan(
  stripe: Pick<Stripe, 'checkout'>,
  session: Stripe.Checkout.Session
): Promise<AnalyticsEventProperties['subscription_started']> {
  const price = await checkoutSessionPrice(stripe, session);
  return {
    plan: planOf(price, session.metadata),
    interval: intervalFromPrice(price),
    amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
    currency: session.currency ? session.currency.toUpperCase() : null,
    ...checkoutAttributionFromMetadata(session.metadata),
    ...offerVariantFromMetadata(session.metadata),
  };
}

/**
 * Whether a completed Checkout Session started the free trial and charged
 * nothing: a subscription session the route tagged `metadata.trial_days`
 * (lib/checkout-plans.ts) whose total is zero.
 *
 * The payment status cannot tell a trial start from a purchase: Stripe
 * reports a completed trial session as `payment_status: 'paid'` (the $0
 * trial invoice counts as paid) with `amount_total: 0`. Checked against
 * Stripe in test mode on 2026-12-26; the API reference says the same.
 * `no_payment_required` is accepted too, in case that ever changes.
 *
 * False for a subscription bought during a Deadline Pass: its first charge
 * is only deferred (`trial_end`), it carries no `trial_days`, and it is
 * counted as a purchase at checkout, as it always was.
 */
export function isTrialStartSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'payment_status' | 'metadata' | 'amount_total'>
): boolean {
  return (
    session.mode === 'subscription' &&
    session.payment_status !== 'unpaid' &&
    trialDaysFromMetadata(session.metadata) > 0 &&
    (session.amount_total ?? 0) === 0
  );
}

/**
 * The `trial_started` properties for a Checkout Session that completed with
 * the free trial (`isTrialStartSession`), or null for any other session: a
 * paid one, or a subscription bought during a Deadline Pass, whose first
 * charge is only deferred. `amount` is the plan's price, not the session
 * total (which is 0).
 */
export async function describeCheckoutSessionTrial(
  stripe: Pick<Stripe, 'checkout'>,
  session: Stripe.Checkout.Session
): Promise<AnalyticsEventProperties['trial_started'] | null> {
  if (!isTrialStartSession(session)) return null;
  const trialDays = trialDaysFromMetadata(session.metadata);
  const price = await checkoutSessionPrice(stripe, session);
  return {
    plan: planOf(price, session.metadata),
    interval: intervalFromPrice(price),
    trial_days: trialDays,
    amount: typeof price?.unit_amount === 'number' ? price.unit_amount / 100 : null,
    currency: (price?.currency ?? session.currency)?.toUpperCase() ?? null,
    ...checkoutAttributionFromMetadata(session.metadata),
    ...offerVariantFromMetadata(session.metadata),
  };
}

/**
 * The free trial a completed session started (lib/trial.ts), for the
 * /success page, or null: when it ends, which is the first charge, and what
 * the plan costs from then on. Read from the session itself (expanded with
 * its `subscription` and `line_items`), so the page states what Stripe will
 * do, not what the catalog says today. A trial since cancelled or already
 * converted is not "started": the page falls back to its ordinary copy.
 */
export function trialStartedBySession(
  session: Stripe.Checkout.Session
): { days: number; endIso: string; charge: string | null } | null {
  // Not by payment status: Stripe reports a trial start as `paid`.
  if (!isTrialStartSession(session)) return null;
  const subscription = session.subscription;
  if (!subscription || typeof subscription === 'string') return null;
  if (subscription.status !== 'trialing' || typeof subscription.trial_end !== 'number') return null;
  return {
    days: trialDaysFromMetadata(session.metadata),
    endIso: new Date(subscription.trial_end * 1000).toISOString(),
    charge: recurringCharge(session.line_items?.data[0]?.price),
  };
}

/** "$29.97 a month", "$237 a year", "$87 every 4 months" (before tax); null when the price is not a known USD recurring one. */
function recurringCharge(price: Stripe.Price | null | undefined): string | null {
  const recurring = price?.recurring;
  if (!price || !recurring || typeof price.unit_amount !== 'number' || price.currency !== 'usd') return null;
  const count = recurring.interval_count ?? 1;
  const period = count === 1 ? `a ${recurring.interval}` : `every ${count} ${recurring.interval}s`;
  return `${formatUsd(price.unit_amount)} ${period}`;
}

/** How far a trial end and the start of the first paid period may differ and still be the same moment. */
const TRIAL_END_TOLERANCE_SECONDS = 60 * 60;

/**
 * The subscription an invoice bills, and the copy of that subscription's
 * metadata Stripe keeps on the invoice. Both payload shapes are read:
 * `parent.subscription_details` (API 2025-03-31 and later, which the
 * production endpoint is pinned to) and the older top-level `subscription` /
 * `subscription_details`, which the SDK types still describe.
 */
export function invoiceSubscription(invoice: object): { id: string | null; metadata: Stripe.Metadata | null } {
  const raw = invoice as any;
  const details = raw?.parent?.subscription_details ?? null;
  const ref = details?.subscription ?? raw?.subscription ?? null;
  const id = typeof ref === 'string' ? ref : typeof ref?.id === 'string' ? ref.id : null;
  return { id, metadata: details?.metadata ?? raw?.subscription_details?.metadata ?? null };
}

/**
 * The subscription to look up for a paid invoice that could be the first
 * charge of a free trial, or null when the payload already rules that out:
 * nothing was paid (the $0 invoice a trial starts with is `paid` too), the
 * invoice bills no subscription, or Stripe's copy of the subscription
 * metadata shows no Octree trial. Every other product's invoice on the
 * shared account stops here, without a call to Stripe.
 */
export function trialConversionCandidate(invoice: Pick<Stripe.Invoice, 'amount_paid'>): string | null {
  if (!((invoice.amount_paid ?? 0) > 0)) return null;
  const { id, metadata } = invoiceSubscription(invoice);
  if (!id) return null;
  if (metadata && (trialDaysFromMetadata(metadata) === 0 || !isOctreeSubscription({ metadata }))) return null;
  return id;
}

/**
 * The `subscription_started` properties for the paid invoice that is the
 * first charge of a free trial, or null for any other invoice. Pure: the
 * invoice is the `invoice.paid` payload, the subscription the one it bills.
 *
 * The sale is the invoice being paid, not the subscription turning
 * `active`. When a trial ends Stripe makes the subscription `active` at
 * once, with the first invoice still a draft, and charges the card about an
 * hour later: a card that declines then moves it to `past_due`. So the
 * status says a trial was not cancelled, never that it was paid for.
 * (Replayed with a Stripe test clock on 2026-12-26.)
 *
 * It is the first charge when money was paid and the invoice bills the
 * period that begins where the trial ended; every later renewal bills a
 * later period. A first charge that failed and was paid on a retry is the
 * same invoice, counted when it is paid. Only for a subscription the
 * checkout tagged `metadata.trial_days`: that checkout sent `trial_started`
 * and no `subscription_started` (`isTrialStartSession`). A subscription
 * bought during a Deadline Pass also bills from a `trial_end`, but it was
 * counted at checkout, so its first charge is not counted again.
 *
 * `amount` is what was paid, tax included, like the Checkout total of a
 * subscription that started paid.
 */
export function trialConversionFromInvoice(
  invoice: Pick<Stripe.Invoice, 'amount_paid' | 'currency' | 'lines'>,
  subscription: Pick<Stripe.Subscription, 'metadata' | 'trial_end' | 'items'>
): AnalyticsEventProperties['subscription_started'] | null {
  const amountPaid = invoice.amount_paid ?? 0;
  const trialDays = trialDaysFromMetadata(subscription.metadata);
  const trialEnd = subscription.trial_end;
  if (!(amountPaid > 0) || trialDays === 0 || typeof trialEnd !== 'number') return null;
  if (!isOctreeSubscription(subscription)) return null;

  const billsFirstPaidPeriod = (invoice.lines?.data ?? []).some(
    (line) =>
      typeof line.period?.start === 'number' &&
      Math.abs(line.period.start - trialEnd) <= TRIAL_END_TOLERANCE_SECONDS
  );
  if (!billsFirstPaidPeriod) return null;

  const price = subscription.items?.data?.[0]?.price;
  return {
    plan: planOf(price, subscription.metadata),
    interval: intervalFromPrice(price),
    amount: amountPaid / 100,
    currency: invoice.currency ? invoice.currency.toUpperCase() : null,
    from_trial: true,
    trial_days: trialDays,
    ...checkoutAttributionFromMetadata(subscription.metadata),
    ...offerVariantFromMetadata(subscription.metadata),
  };
}


export type SubscriptionUpdatedEvent = {
  type: string;
  data: {
    object: Pick<Stripe.Subscription, 'status'> & Partial<Stripe.Subscription>;
    previous_attributes?: Partial<Stripe.Subscription> | null;
  };
};

/**
 * True for the one `customer.subscription.updated` that moves a subscription
 * INTO past_due / unpaid from a status that was not delinquent: the moment a
 * renewal charge failed and Smart Retries began. Later updates while it stays
 * past_due (retries, metadata, the status going back to active) are not
 * transitions. Stripe's `previous_attributes` carries the old status only
 * when it changed, so a redelivered event answers the same as the first.
 *
 * The endpoint does not receive `invoice.payment_failed`, which is why the
 * dunning email keys on this transition instead.
 */
export function enteredDelinquency(event: SubscriptionUpdatedEvent): boolean {
  if (event.type !== 'customer.subscription.updated') return false;
  const status = event.data.object.status;
  const previous = event.data.previous_attributes?.status;
  if (typeof previous !== 'string' || previous === status) return false;
  return DELINQUENT_STATUSES.has(status) && !DELINQUENT_STATUSES.has(previous);
}

/**
 * Maps a `customer.subscription.*` event to the lifecycle events the funnel
 * needs (churn and recovery). Pure, so it is unit-testable; the route is
 * responsible for sending them.
 *
 * - created (active/trialing)      -> onboarding_completed { plan: 'pro' }
 * - updated, renewal switched off  -> subscription_canceled { at_period_end }
 * - deleted                        -> subscription_canceled { deleted }
 * - updated, status -> past_due    -> subscription_past_due
 * - updated, renewal switched back on, or status past_due -> active
 *                                  -> subscription_reactivated
 *
 * `onboarding_completed` fires for every first subscription of a customer
 * record, so a user who re-subscribes months later counts again; the paid
 * onboarding path has no other server-side signal. It carries the plan and
 * the checkout attribution from the subscription metadata so a sale can be
 * read against the paywall, /buy, settings or an email without a join.
 */
export function subscriptionLifecycleEvents(event: {
  type: string;
  data: {
    object: Stripe.Subscription;
    previous_attributes?: Partial<Stripe.Subscription> | null;
  };
}): ServerAnalyticsEvent[] {
  const subscription = event.data.object;
  const previous = event.data.previous_attributes ?? {};
  const status = subscription.status;
  const events: ServerAnalyticsEvent[] = [];

  if (event.type === 'customer.subscription.created') {
    if (status === 'active' || status === 'trialing') {
      const checkoutPlan = subscriptionPlanFromMetadata(subscription.metadata);
      events.push({
        event: AnalyticsEvents.ONBOARDING_COMPLETED,
        properties: {
          plan: 'pro',
          ...(checkoutPlan ? { checkout_plan: checkoutPlan } : {}),
          ...checkoutAttributionFromMetadata(subscription.metadata),
        },
      });
    }
    return events;
  }

  if (event.type === 'customer.subscription.deleted') {
    events.push({
      event: AnalyticsEvents.SUBSCRIPTION_CANCELED,
      properties: { kind: 'deleted', status },
    });
    return events;
  }

  if (event.type !== 'customer.subscription.updated') return events;

  const renewalChanged = typeof previous.cancel_at_period_end === 'boolean';
  if (renewalChanged && subscription.cancel_at_period_end) {
    events.push({
      event: AnalyticsEvents.SUBSCRIPTION_CANCELED,
      properties: { kind: 'at_period_end', status },
    });
  } else if (renewalChanged && !subscription.cancel_at_period_end && status === 'active') {
    events.push({
      event: AnalyticsEvents.SUBSCRIPTION_REACTIVATED,
      properties: { previous_status: previous.status ?? status, status },
    });
  }

  const statusChanged = typeof previous.status === 'string' && previous.status !== status;
  if (statusChanged && DELINQUENT_STATUSES.has(status)) {
    events.push({
      event: AnalyticsEvents.SUBSCRIPTION_PAST_DUE,
      properties: { status },
    });
  } else if (
    statusChanged &&
    status === 'active' &&
    previous.status &&
    RECOVERABLE_STATUSES.has(previous.status)
  ) {
    events.push({
      event: AnalyticsEvents.SUBSCRIPTION_REACTIVATED,
      properties: { previous_status: previous.status, status },
    });
  }

  return events;
}

/**
 * Records a Stripe event id so retried deliveries are processed once.
 * Returns true when this is the first time the event is seen.
 *
 * Fails open: if the insert errors for any reason other than a duplicate key
 * (e.g. the table is missing, PostgREST cannot reach the database), the event
 * is treated as new so a storage problem never silently drops webhooks.
 */
export async function recordStripeEvent(
  supabase: SupabaseClient<any, any, any>,
  event: Pick<Stripe.Event, 'id' | 'type'>
): Promise<boolean> {
  try {
    const { error } = await supabase
      .from('stripe_webhook_events')
      .insert({ id: event.id, type: event.type });

    if (!error) return true;

    // 23505 = unique_violation: Stripe re-delivered an event we already handled.
    if (error.code === '23505') return false;

    console.error('Failed to record Stripe webhook event:', error);
    return true;
  } catch (error) {
    console.error('Failed to record Stripe webhook event:', error);
    return true;
  }
}

/**
 * The generation credits a Checkout Session bought, or 0 when it is not a
 * paid, payment-mode session carrying `metadata.generation_credits`
 * (app/api/checkout-session sets that for the single-generation one-off).
 */
export function generationCreditsFromSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'payment_status' | 'metadata'>
): number {
  if (session.mode !== 'payment' || session.payment_status !== 'paid') return 0;
  const raw = session.metadata?.generation_credits;
  if (raw == null) return 0;
  const credits = Number.parseInt(String(raw), 10);
  return Number.isInteger(credits) && credits > 0 ? credits : 0;
}

export type GrantGenerationCreditsResult =
  | { granted: true; userId: string; credits: number }
  | { granted: false; reason: 'not_a_credit_purchase' | 'missing_user' | 'already_granted' };

/**
 * Grants the credits a paid one-off Checkout Session bought. Runs with the
 * service-role client through the service-role-only
 * `grant_generation_purchase` RPC, which writes the `generation_purchases`
 * ledger row (unique per session id) and moves the balance in ONE
 * transaction and returns NULL when the session was already credited. So a
 * redelivered event grants once, and a failure (thrown here, 500 from the
 * webhook) commits nothing: Stripe's retry grants cleanly instead of finding
 * a ledger row without its balance.
 */
export async function grantGenerationCredits(
  supabase: SupabaseClient<any, any, any>,
  session: Stripe.Checkout.Session
): Promise<GrantGenerationCreditsResult> {
  const credits = generationCreditsFromSession(session);
  if (credits === 0) return { granted: false, reason: 'not_a_credit_purchase' };

  const userId = session.metadata?.user_id;
  if (!userId) return { granted: false, reason: 'missing_user' };

  const { data, error } = await supabase.rpc('grant_generation_purchase', {
    p_user_id: userId,
    p_checkout_session_id: session.id,
    p_credits: credits,
    p_amount_cents: typeof session.amount_total === 'number' ? session.amount_total : null,
    p_currency: session.currency ?? null,
  });
  if (error) throw error;
  if (data === null || data === undefined) return { granted: false, reason: 'already_granted' };

  return { granted: true, userId, credits };
}

/**
 * Sends the Reddit `Purchase` conversion for a paid Checkout Session.
 * The session id is the conversion id, so Reddit also dedupes on its side.
 * Returns false when the session is not a paid one: `unpaid`, or one that
 * started the free trial and charged nothing (`isTrialStartSession`; Stripe
 * calls that `paid` too). A trial's purchase is sent when it converts
 * (`trackPurchaseFromTrialConversion`).
 */
export async function trackPurchaseFromCheckoutSession(
  session: Stripe.Checkout.Session
): Promise<boolean> {
  if (session.payment_status !== 'paid' || isTrialStartSession(session)) return false;

  const email =
    session.customer_details?.email ?? session.customer_email ?? undefined;
  const externalId = session.metadata?.user_id || undefined;

  await trackRedditConversion({
    eventName: 'Purchase',
    conversionId: session.id,
    email,
    externalId,
    value:
      typeof session.amount_total === 'number'
        ? session.amount_total / 100
        : undefined,
    currency: session.currency ? session.currency.toUpperCase() : undefined,
  });

  return true;
}

/**
 * The Reddit `Purchase` conversion for a trial that turned into a paid
 * subscription (`trialConversionFromInvoice`): the checkout that started it
 * sent none, because nothing was charged. The subscription id is the
 * conversion id, so one subscription is one purchase.
 */
export async function trackPurchaseFromTrialConversion(
  invoice: Pick<Stripe.Invoice, 'customer_email'>,
  subscription: Pick<Stripe.Subscription, 'id' | 'metadata'>,
  conversion: Pick<AnalyticsEventProperties['subscription_started'], 'amount' | 'currency'>
): Promise<void> {
  await trackRedditConversion({
    eventName: 'Purchase',
    conversionId: subscription.id,
    email: invoice.customer_email ?? undefined,
    externalId: subscription.metadata?.user_id || undefined,
    value: conversion.amount ?? undefined,
    currency: conversion.currency ?? undefined,
  });
}

/*
 * The Stripe account is shared with another product (filerenamerai.com) that
 * has its own webhook endpoint, so Stripe delivers ITS events here too. Its
 * Checkout Sessions are `mode: 'payment'` with `metadata.user_id` (a user
 * that does not exist in Octree) and `metadata.credits`, which is exactly the
 * shape of an Octree credit pack; granting one fails on the user_usage
 * foreign key, the route answers 500 and Stripe retries for days.
 *
 * Since `checkoutMetadata()` (lib/checkout-plans.ts) started writing
 * `metadata.app = 'octree'`, every new Octree session, subscription and
 * payment intent is tagged. The rule below is transitional, for objects
 * created before that tag existed:
 *
 * - `metadata.app === 'octree'`        -> ours.
 * - `metadata.app` set to anything else -> another app's.
 * - `metadata.app` absent (legacy):
 *   - subscription-mode session -> ours when it has `metadata.user_id`
 *     (legacy Octree subscription sessions carry only user_id, sometimes
 *     plan/source/entry);
 *   - any other session -> ours only when it has `metadata.plan` (every
 *     legacy Octree one-off session carries plan, since the credits feature
 *     shipped on 2026-10-18; the other product's sessions never do).
 */
function octreeAppTag(metadata: Stripe.Metadata | null | undefined): boolean | null {
  const app = metadata?.app;
  if (app === undefined || app === null || app === '') return null;
  return app === OCTREE_STRIPE_APP;
}

/** Whether a Checkout Session belongs to Octree (see the rule above). */
export function isOctreeCheckoutSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'metadata'>
): boolean {
  const tagged = octreeAppTag(session.metadata);
  if (tagged !== null) return tagged;
  return session.mode === 'subscription'
    ? Boolean(session.metadata?.user_id)
    : Boolean(session.metadata?.plan);
}

/**
 * Whether a Subscription belongs to Octree. Tagged -> the tag decides;
 * untagged (every subscription before the tag, which carry only `user_id`)
 * -> ours when it names a user. A subscription without a user (a comped
 * subscription created by hand in the dashboard) has nothing to update, so
 * the route acknowledges it instead of answering 4xx, which Stripe would
 * retry forever.
 */
export function isOctreeSubscription(subscription: Pick<Stripe.Subscription, 'metadata'>): boolean {
  const tagged = octreeAppTag(subscription.metadata);
  if (tagged !== null) return tagged;
  return Boolean(subscription.metadata?.user_id);
}

/** The credit pack a paid Checkout Session carries, or null for anything else. */
export function creditsFromCheckoutSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'payment_status' | 'metadata'>
): { userId: string; credits: number } | null {
  if (session.mode !== 'payment' || session.payment_status !== 'paid') return null;
  const userId = session.metadata?.user_id;
  const credits = Number(session.metadata?.credits);
  if (!userId || !Number.isInteger(credits) || credits <= 0) return null;
  return { userId, credits };
}

export type CreditGrantResult =
  | { granted: true; userId: string; credits: number; balance: number | null }
  | { granted: false; reason: 'not_credits' | 'duplicate' };

/**
 * Credits a paid credit-pack Checkout Session to the buyer through one
 * service-role RPC (`grant_credit_purchase`): the ledger row
 * (`credit_purchases`, unique on the session id) and the balance bump happen
 * in a single transaction, so a retry can never find a ledger row without
 * its credits. A session already in the ledger returns NULL from the RPC and
 * grants nothing, which makes the ledger, not the webhook event log, the
 * idempotency guard. Any database error is thrown so Stripe retries.
 */
export async function grantCreditsFromCheckoutSession(
  supabase: SupabaseClient<any, any, any>,
  session: Pick<Stripe.Checkout.Session, 'id' | 'mode' | 'payment_status' | 'metadata' | 'amount_total' | 'currency'>
): Promise<CreditGrantResult> {
  const pack = creditsFromCheckoutSession(session);
  if (!pack) return { granted: false, reason: 'not_credits' };

  const { data, error } = await supabase.rpc('grant_credit_purchase', {
    p_user_id: pack.userId,
    p_checkout_session_id: session.id,
    p_credits: pack.credits,
    p_amount_cents: typeof session.amount_total === 'number' ? session.amount_total : 0,
    p_currency: session.currency ?? 'usd',
  });
  if (error) throw error;

  if (data === null || data === undefined) return { granted: false, reason: 'duplicate' };

  return {
    granted: true,
    userId: pack.userId,
    credits: pack.credits,
    balance: typeof data === 'number' ? data : null,
  };
}

/**
 * The project a Checkout Session unlocks export for, or null when it is
 * not a paid, payment-mode session carrying a uuid in
 * `metadata.export_project_id` (app/api/checkout-session sets that for the
 * one-off `export_single`). A non-uuid is ignored rather than passed to the
 * RPC, where it would fail the uuid cast (22P02), return 500 and be retried
 * by Stripe forever.
 *
 * Only `checkout.session.completed` fulfils, like the other one-offs: the
 * session is created without delayed payment methods in mind (cards and
 * wallets settle synchronously, so `payment_status` is already `paid`).
 * If a delayed method (ACH, SEPA, ...) is ever enabled on the account, a
 * `checkout.session.async_payment_succeeded` handler is needed for all
 * one-offs, this one included.
 */
export function exportProjectFromSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'payment_status' | 'metadata'>
): string | null {
  if (session.mode !== 'payment' || session.payment_status !== 'paid') return null;
  const projectId = session.metadata?.export_project_id;
  return isProjectId(projectId) ? projectId : null;
}

export type GrantExportUnlockResult =
  | { granted: true; userId: string; projectId: string }
  | {
      granted: false;
      /**
       * `already_unlocked`: this session was granted before (a redelivery).
       * `not_granted`: a paid session that unlocked nothing, because the
       * project was already unlocked by another session or is not (or no
       * longer) the buyer's. Logged as an error: the payment needs a refund.
       */
      reason: 'not_an_export_purchase' | 'missing_user' | 'already_unlocked' | 'not_granted' | 'schema_missing';
    };

/**
 * Unlocks export for the project a paid `export_single` Checkout Session
 * bought, through the service-role-only `grant_export_unlock` RPC (one
 * project_export_unlocks row, unique per session id AND per project). The
 * RPC returns false for a session or project already unlocked, so a
 * redelivered event grants once.
 *
 * Until 20261021150000_project_export_unlocks.sql is applied the RPC does
 * not exist: that is logged (with the session id, for a manual grant) and
 * reported as `schema_missing` instead of thrown, so the webhook still
 * answers 200. Any other database error is thrown so Stripe retries.
 */
export async function grantExportUnlock(
  supabase: SupabaseClient<any, any, any>,
  session: Stripe.Checkout.Session
): Promise<GrantExportUnlockResult> {
  const projectId = exportProjectFromSession(session);
  if (!projectId) return { granted: false, reason: 'not_an_export_purchase' };

  const userId = session.metadata?.user_id;
  if (!userId) return { granted: false, reason: 'missing_user' };

  const { data, error } = await supabase.rpc('grant_export_unlock', {
    p_user_id: userId,
    p_project_id: projectId,
    p_session_id: session.id,
    p_amount_cents: typeof session.amount_total === 'number' ? session.amount_total : 0,
  });
  if (error) {
    if (isMissingExportUnlockSchema(error)) {
      console.error(
        `[export-unlock] project_export_unlocks migration not applied; session ${session.id} (project ${projectId}) was NOT unlocked`,
        error
      );
      return { granted: false, reason: 'schema_missing' };
    }
    throw error;
  }
  if (data !== true) {
    // The RPC answers false both for a redelivery (harmless) and for a paid
    // session that can never unlock anything (a second purchase for the
    // same project, or a project deleted after checkout). Tell them apart
    // so the second case is logged for a refund; never throw here, a retry
    // cannot change the outcome.
    const { data: row, error: readError } = await supabase
      .from('project_export_unlocks')
      .select('stripe_session_id')
      .eq('stripe_session_id', session.id)
      .maybeSingle();
    if (!readError && row) return { granted: false, reason: 'already_unlocked' };
    console.error(
      `[export-unlock] paid session ${session.id} (user ${userId}, project ${projectId}) unlocked nothing: ` +
        'the project is already unlocked by another purchase, or is not the buyer\'s (deleted?). Refund it.',
      readError ?? ''
    );
    return { granted: false, reason: 'not_granted' };
  }

  return { granted: true, userId, projectId };
}

/** `metadata.pro_pass_days` as a day count (1..366, like the RPC), else 0. */
function passDaysFromMetadata(metadata: Stripe.Metadata | null | undefined): number {
  const raw = metadata?.pro_pass_days;
  if (raw == null) return 0;
  const days = Number.parseInt(String(raw), 10);
  return Number.isInteger(days) && days > 0 && days <= 366 ? days : 0;
}

/**
 * Whether a session is a Deadline Pass checkout at all (paid or not):
 * payment mode with `metadata.pro_pass_days`. /success decides its copy on
 * this, so a pass never reads as a credit pack.
 */
export function isProPassSession(session: Pick<Stripe.Checkout.Session, 'mode' | 'metadata'>): boolean {
  return session.mode === 'payment' && passDaysFromMetadata(session.metadata) > 0;
}

/** Settled sessions: paid, or nothing to pay (a 100%-off session). */
const SETTLED_PAYMENT_STATUSES: ReadonlySet<string> = new Set(['paid', 'no_payment_required']);

/**
 * The days of Pro a settled Deadline Pass session bought, or 0 when it is
 * not a paid (or `no_payment_required`), payment-mode session carrying
 * `metadata.pro_pass_days` (lib/checkout-plans.ts sets it for
 * `deadline_pass`). Bounded like the RPC (1..366) so a malformed value is
 * ignored rather than retried forever.
 */
export function proPassDaysFromSession(
  session: Pick<Stripe.Checkout.Session, 'mode' | 'payment_status' | 'metadata'>
): number {
  if (session.mode !== 'payment' || !SETTLED_PAYMENT_STATUSES.has(session.payment_status)) return 0;
  return passDaysFromMetadata(session.metadata);
}

function paymentIntentIdOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id ?? null;
}

export type GrantProPassResult =
  | { granted: true; userId: string; days: number; proUntil: string }
  | { granted: false; reason: 'not_a_pass_purchase' | 'missing_user' | 'already_granted' };

/**
 * Extends the buyer's `user_usage.pro_until` by the pass's days through the
 * service-role-only `grant_pro_pass` RPC: one pro_pass_purchases row (unique
 * per session id) and the new end in ONE transaction, stacked onto a pass
 * still running (supabase/migrations/20261130000000_deadline_pass.sql). The
 * RPC returns NULL for a session already granted, so the webhook and the
 * /success page can both call this and the pass is granted once. A database
 * error is thrown so Stripe retries the webhook.
 */
export async function grantProPass(
  supabase: SupabaseClient<any, any, any>,
  session: Pick<Stripe.Checkout.Session, 'id' | 'mode' | 'payment_status' | 'metadata' | 'amount_total' | 'currency'> &
    Partial<Pick<Stripe.Checkout.Session, 'payment_intent'>>
): Promise<GrantProPassResult> {
  const days = proPassDaysFromSession(session);
  if (days === 0) return { granted: false, reason: 'not_a_pass_purchase' };

  const userId = session.metadata?.user_id;
  if (!userId) return { granted: false, reason: 'missing_user' };

  const { data, error } = await supabase.rpc('grant_pro_pass', {
    p_user_id: userId,
    p_checkout_session_id: session.id,
    p_days: days,
    p_amount_cents: typeof session.amount_total === 'number' ? session.amount_total : null,
    p_currency: session.currency ?? null,
    // Stored on the ledger so a refund or dispute (charge events carry the
    // payment intent, not the session) can find the pass.
    p_payment_intent_id: paymentIntentIdOf(session.payment_intent),
  });
  if (error) throw error;
  if (data === null || data === undefined) return { granted: false, reason: 'already_granted' };

  return { granted: true, userId, days, proUntil: String(data) };
}

export type RevokeProPassResult =
  | { revoked: true; userId: string; sessionId: string; proUntil: string }
  | { revoked: false; reason: 'not_a_pass' | 'already_revoked' };

/** The subset of Stripe the revoke needs (sessions by payment intent); mockable. */
export type PassRefundStripe = {
  checkout: {
    sessions: {
      list(params: { payment_intent: string; limit: number }): Promise<{
        data: Array<Pick<Stripe.Checkout.Session, 'id' | 'mode' | 'metadata'>>;
      }>;
    };
  };
};

/**
 * Rolls back the Deadline Pass a payment intent paid for, after a full
 * refund (`charge.refunded`) or a dispute (`charge.dispute.created`).
 *
 * The ledger row is found by the payment intent stored at grant time; for
 * a row without it, Stripe is asked for the Checkout Session of that
 * payment intent. Anything that is not an Octree pass (a subscription
 * invoice, a credit pack, the other app on this Stripe account) is
 * `not_a_pass` and nothing changes. `revoke_pro_pass` is idempotent per
 * session (`already_revoked` on a redelivery). Database errors are thrown
 * so Stripe retries.
 */
export async function revokeProPassForPaymentIntent(
  supabase: SupabaseClient<any, any, any>,
  stripe: PassRefundStripe,
  paymentIntentId: string,
  reason: 'refund' | 'dispute'
): Promise<RevokeProPassResult> {
  const { data: row, error: readError } = await supabase
    .from('pro_pass_purchases')
    .select('checkout_session_id, user_id')
    .eq('payment_intent_id', paymentIntentId)
    .maybeSingle();
  if (readError) throw readError;

  let sessionId: string | null = row?.checkout_session_id ?? null;
  let userId: string | null = row?.user_id ?? null;
  if (!sessionId) {
    const { data: sessions } = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
    const session = sessions[0];
    if (!session || !isProPassSession(session) || !isOctreeCheckoutSession(session)) {
      return { revoked: false, reason: 'not_a_pass' };
    }
    sessionId = session.id;
    userId = session.metadata?.user_id ?? null;
  }

  const { data, error } = await supabase.rpc('revoke_pro_pass', {
    p_checkout_session_id: sessionId,
    p_reason: reason,
  });
  if (error) throw error;
  if (data === null || data === undefined) {
    return row ? { revoked: false, reason: 'already_revoked' } : { revoked: false, reason: 'not_a_pass' };
  }
  return { revoked: true, userId: userId ?? '', sessionId, proUntil: String(data) };
}
