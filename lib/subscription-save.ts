import { NextResponse } from 'next/server';
import type Stripe from 'stripe';

import { createClient } from '@/lib/supabase/server';
import { stripe } from '@/lib/stripe';
import { placeSubscriptions } from '@/lib/octree-subscription';
import { resolveStripeCustomer } from '@/lib/stripe-customer';
import {
  SAVE_COUPON_ID,
  SAVE_COUPON_MONTHS,
  SAVE_COUPON_PERCENT_OFF,
  SAVE_ONCE_COUPON_ID,
  SAVE_ONCE_PERCENT_OFF,
  isSubscriptionOfUser,
  pausePaidThrough,
  pauseResumesAt,
  subscriptionPeriod,
} from '@/lib/stripe-subscription';

/**
 * Shared server side of the cancel-flow routes (app/api/subscription/* and
 * app/api/cancel-subscription). Every route needs the same three steps: the
 * signed-in user, their Stripe customer, and that customer's live
 * subscription. The subscription is always looked up *by customer*, never
 * taken from the request, so a caller can only ever act on their own.
 */

export interface OwnedSubscription {
  user: { id: string; email?: string | null };
  customerId: string;
  subscription: Stripe.Subscription;
}

export type OwnedSubscriptionResult =
  | { ok: true; value: OwnedSubscription }
  | { ok: false; response: NextResponse };

function fail(status: number, error: string): OwnedSubscriptionResult {
  return { ok: false, response: NextResponse.json({ error }, { status }) };
}

/** Answered when the live subscription could not be told from another product's (see `findLiveSubscription`). */
export const SUBSCRIPTION_CHECK_UNAVAILABLE_MESSAGE =
  'We could not check your subscription just now. Please try again in a minute.';

/**
 * The user's active Octree subscription on this customer, else their
 * trialing one, else null.
 *
 * The customer is found by email on a Stripe account shared with another
 * product, so it can carry a subscription that is not the user's Octree
 * plan. Only a subscription placed as Octree's for sure is a candidate
 * (lib/octree-subscription.ts): these routes cancel, pause and discount, and
 * must never do that to another product's subscription. Among them, one
 * that names the user (`isSubscriptionOfUser`) comes first, active before
 * trialing: "Cancel trial" has to act on the user's own trial. Otherwise the
 * newest active one, then the newest trialing one.
 *
 * `unsure` is true when nothing was found but a live subscription could not
 * be placed (Stripe could not say which products are Octree's): the caller
 * asks the user to try again instead of saying they have no subscription.
 */
export async function findLiveSubscription(
  customerId: string,
  userId: string
): Promise<{ subscription: Stripe.Subscription | null; unsure: boolean }> {
  let fallback: Stripe.Subscription | null = null;
  let unsure = false;
  for (const status of ['active', 'trialing'] as const) {
    const subs = await stripe.subscriptions.list({ customer: customerId, status, limit: 10 });
    const placed = await placeSubscriptions(subs.data, userId);
    const octree = placed.filter((entry) => entry.as === 'octree').map((entry) => entry.subscription);
    const own = octree.find((sub) => isSubscriptionOfUser(sub, userId));
    if (own) return { subscription: own, unsure: false };
    fallback ??= octree[0] ?? null;
    unsure ||= placed.some((entry) => entry.as === 'unsure');
  }
  return { subscription: fallback, unsure: !fallback && unsure };
}

export async function requireOwnedSubscription(): Promise<OwnedSubscriptionResult> {
  const supabase = await createClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) return fail(401, 'Unauthorized');

  const customer = await resolveStripeCustomer(supabase, user);
  if (!customer) return fail(404, 'No customer found for this user');

  const { subscription, unsure } = await findLiveSubscription(customer.customerId, user.id);
  if (!subscription) {
    return unsure
      ? fail(503, SUBSCRIPTION_CHECK_UNAVAILABLE_MESSAGE)
      : fail(404, 'No active subscription found');
  }

  if (subscription.customer !== customer.customerId) {
    // Cannot happen for a list-by-customer result; kept as a hard guard.
    return fail(403, 'Subscription does not belong to this customer');
  }

  return { ok: true, value: { user, customerId: customer.customerId, subscription } };
}

function stripeErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/**
 * The save coupon, created on first use. The fixed id makes this idempotent
 * across requests and across environments (test and live each get their own).
 */
export async function ensureSaveCoupon(): Promise<Stripe.Coupon> {
  return ensureCoupon({
    id: SAVE_COUPON_ID,
    name: `${SAVE_COUPON_PERCENT_OFF}% off for ${SAVE_COUPON_MONTHS} months`,
    percent_off: SAVE_COUPON_PERCENT_OFF,
    duration: 'repeating',
    duration_in_months: SAVE_COUPON_MONTHS,
  });
}

/** The save step's coupon (50% off the next invoice only), created on first use. */
export async function ensureSaveOnceCoupon(): Promise<Stripe.Coupon> {
  return ensureCoupon({
    id: SAVE_ONCE_COUPON_ID,
    name: `${SAVE_ONCE_PERCENT_OFF}% off your next payment`,
    percent_off: SAVE_ONCE_PERCENT_OFF,
    duration: 'once',
  });
}

async function ensureCoupon(params: Stripe.CouponCreateParams & { id: string }): Promise<Stripe.Coupon> {
  try {
    return await stripe.coupons.retrieve(params.id);
  } catch (error) {
    if (stripeErrorCode(error) !== 'resource_missing') throw error;
  }

  try {
    return await stripe.coupons.create(params);
  } catch (error) {
    // Two requests raced past the retrieve; the other one won.
    if (stripeErrorCode(error) === 'resource_already_exists') {
      return stripe.coupons.retrieve(params.id);
    }
    throw error;
  }
}

export function subscriptionSummary(subscription: Stripe.Subscription) {
  return {
    id: subscription.id,
    status: subscription.status,
    cancel_at_period_end: subscription.cancel_at_period_end,
    current_period_end: subscriptionPeriod(subscription).end,
    paused_until: pauseResumesAt(subscription),
    pause_paid_through: pausePaidThrough(subscription),
  };
}
