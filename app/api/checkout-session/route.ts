import { NextResponse } from 'next/server';
import { headers } from 'next/headers';

import { stripe } from '@/lib/stripe';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { resolveStripeCustomer } from '@/lib/stripe-customer';
import { getOrCreatePrice } from '@/lib/stripe-prices';
import {
  buildCheckoutSessionParams,
  isPassPlan,
  isSubscriptionPlan,
  lookupKeyForPlan,
  resolveCheckoutPlan,
} from '@/lib/checkout-plans';
import { ensureOfferCoupon, retireLegacyPromotionCodesOnce } from '@/lib/checkout-offers-stripe';
import { NO_INTRO_OFFERS, resolveIntroOffers } from '@/lib/first-purchase-offer-server';
import { hasUnlimitedEdits } from '@/lib/paywall';
import { octreeSubscriptionsOf } from '@/lib/octree-subscription';
import { TRIAL_UNAVAILABLE_MESSAGE, isTrialPlan, type TrialRow } from '@/lib/trial';
import { countryFromHeaders, priceTierForCountry } from '@/lib/regional-pricing';
import { EXPORT_ALREADY_UNLOCKED_MESSAGE, readExportUnlocked } from '@/lib/export-unlock';
import { AnalyticsEvents } from '@/lib/analytics/events';
import { hasLiveSubscription, passTrialEnd, type BillingRow } from '@/lib/subscription/pass-trial';
import { effectiveOfferVariant, isEnrolledInOfferExperiment, offerVariantTag } from '@/lib/offer-v2/variant';
import {
  captureServerEventAfterResponse,
  captureServerExceptionAfterResponse,
} from '@/lib/posthog-server';

/**
 * Starts a Stripe Checkout Session.
 *
 * Body: `{ plan: 'monthly' | 'annual' | 'semester' | 'credits_100', withTrial?,
 * source?, entry?, offer? }`. `source` (which button) and `entry` (how /generate was
 * reached) are attribution only: validated, written to the Stripe metadata
 * and read back by the webhook; an unknown value is dropped, not refused.
 * The legacy `{ annual: true }` body (older clients) still buys the monthly
 * plan; `annual: false` / `plan: 'weekly'` asked for the retired weekly plan
 * and gets a 400. See lib/checkout-plans.ts for the mapping.
 *
 * `successPath` (an in-app path, `resolveReturnPath`) is where /success
 * continues to after a subscription is paid; the onboarding paywall sends
 * the page the user was headed for (a tools draft's project, /generate).
 * `onboardingPaywall: true` with `source: 'onboarding'` tags
 * `checkout_started` with `onboarding_paywall`.
 *
 * Introductory offers are for a first-time buyer, and a checkout takes at
 * most one of them. "First-time" is decided here, on the server: nothing
 * bought by our own tables (lib/first-purchase-offer.ts `neverPurchased`,
 * the rule the pages show the offers by) and no Octree subscription, past
 * or present, on the user's Stripe customer (which catches a subscription
 * whose webhook has not landed yet, or never did).
 *
 * - `withTrial: true` asks for the free trial of the onboarding plan step
 *   (lib/trial.ts; monthly and annual). It is a request, not a grant: an
 *   eligible account gets `trial_period_days`, any other gets a 409 with
 *   TRIAL_UNAVAILABLE_MESSAGE and no session, so nobody who was promised a
 *   free week lands on a page that charges today. A trial session carries
 *   no discount.
 * - `offer` names a discount from lib/checkout-offers.ts (`welcome30`, the
 *   first-purchase offer; `welcome50`, the link in offer emails sent before
 *   2026-12-26). An unknown id is a 400; a known one for a plan it does not
 *   cover (both are monthly only) is dropped. For a first-time buyer the
 *   session opens with the offer's coupon applied (`discounts`); for anyone
 *   else, or when Stripe will not apply it, it opens at full price: the
 *   user always reaches checkout, and Stripe shows the price before they pay.
 *
 * `plan: 'export_single'` also takes `projectId` (required, a uuid): the
 * project whose export the one-off purchase unlocks. It is read with the
 * user's own client (RLS) and filtered on `user_id`, so a project that is
 * not theirs, or does not exist, is a 404 and no session is opened; a
 * project already unlocked is a 409 (it cannot be bought twice).
 *
 * Prices are looked up by Stripe `lookup_key` and created on first use
 * (lib/stripe-prices.ts). The visitor's country (Vercel's IP country header)
 * picks the regional price tier (lib/regional-pricing.ts): the same rule GET
 * /api/pricing gives the browser, so the price shown is the price charged. When the user already has a Stripe customer
 * (user_usage.stripe_customer_id, or found by email) the session is opened
 * on it so one user stays one customer.
 *
 * `checkout_started` is captured here, server side, once Stripe has opened
 * the session: a browser that blocks analytics scripts still reaches this
 * route, so the event cannot be lost the way a client capture is.
 */
export async function POST(request: Request) {
  try {
    const headersList = await headers();
    // Browsers send Origin on a POST, but a client that does not (a privacy
    // extension, a proxy stripping it) would otherwise get relative
    // success/cancel URLs, which Stripe refuses: the user never reaches
    // checkout. Fall back to the request's own origin.
    const origin = headersList.get('origin') || new URL(request.url).origin;

    const supabase = await createClient();

    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const resolved = resolveCheckoutPlan(body);
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: 400 });
    }

    // The onboarding plan step can be reached again while a payment is still
    // landing (webhook lag, a back button from Stripe, a second tab, a
    // delayed payment method): a second subscription would be charged.
    if (
      resolved.source === 'onboarding' &&
      isSubscriptionPlan(resolved.plan) &&
      (await hasSubscriptionInFlight(supabase, user.id))
    ) {
      return NextResponse.json({ error: ALREADY_SUBSCRIBED_MESSAGE }, { status: 409 });
    }

    // A Deadline Pass on top of a live (active/trialing) subscription buys
    // nothing: they are Pro already. A failed renewal (past_due, unpaid,
    // incomplete) or a stale is_pro does not block it: that user is not Pro.
    // Also carries the stored onboarding-offer-v2 arm (assigned by GET
    // /api/offer); checkout never evaluates the flag itself.
    const billingRow = await readBillingRow(supabase, user.id);
    const offerVariant = effectiveOfferVariant(billingRow?.offer_variant, process.env.NEXT_PUBLIC_OFFER_V2);
    // Whether the experiment assigned that variant; analytics tags the sale
    // `unassigned` when it did not (lib/offer-v2/variant.ts).
    const offerEnrolled = isEnrolledInOfferExperiment(billingRow?.offer_variant, process.env.NEXT_PUBLIC_OFFER_V2);
    if (isPassPlan(resolved.plan) && hasLiveSubscription(billingRow)) {
      return NextResponse.json({ error: PASS_WHILE_SUBSCRIBED_MESSAGE }, { status: 409 });
    }
    // Subscribing while a Deadline Pass runs: billing starts when the pass
    // ends (trial_end), computed from the database row, never the client.
    const trialEnd = isSubscriptionPlan(resolved.plan) ? passTrialEnd(billingRow?.pro_until) : null;

    if (resolved.projectId) {
      const { data: project, error: projectError } = await supabase
        .from('projects')
        .select('id')
        .eq('id', resolved.projectId)
        .eq('user_id', user.id)
        .maybeSingle();
      if (projectError) throw projectError;
      if (!project) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
      // project_id is unique in project_export_unlocks: a second payment for
      // an unlocked project would be charged and grant nothing. (The paywall
      // does not open for an unlocked project, but a stale tab, a second
      // tab or a direct call can still get here.)
      if (await readExportUnlocked(supabase, resolved.projectId)) {
        return NextResponse.json({ error: EXPORT_ALREADY_UNLOCKED_MESSAGE }, { status: 409 });
      }
    }

    const lookupKey = lookupKeyForPlan(resolved.plan);
    const country = countryFromHeaders(headersList);
    let priceTier = priceTierForCountry(country);
    const wantsIntroOffer = resolved.withTrial || !!resolved.offer;
    const [priceId, customer, couponId, intro] = await Promise.all([
      // A regional price that cannot be resolved (Stripe hiccup, creation
      // refused) must not cost the visitor their checkout: open it at the
      // list price instead, which Stripe shows them before they pay.
      getOrCreatePrice(lookupKey, stripe, priceTier).catch((error) => {
        if (priceTier === 'standard') throw error;
        console.error(`[checkout] regional price ${priceTier} for ${lookupKey} failed; using list price:`, error);
        priceTier = 'standard';
        return getOrCreatePrice(lookupKey, stripe);
      }),
      resolveStripeCustomer(supabase, user).catch((error) => {
        console.error('Could not resolve Stripe customer for checkout:', error);
        return null;
      }),
      resolved.offer ? ensureOfferCoupon(resolved.offer, stripe) : Promise.resolve(null),
      // The purchase ledgers are read only when an introductory offer was
      // asked for, and only for a row that passes every other check.
      wantsIntroOffer
        ? resolveIntroOffers(createAdminClient(), user.id, billingRow, { hasUnlimited: hasUnlimitedEdits(user.email) })
        : Promise.resolve(NO_INTRO_OFFERS),
      // WELCOME50 can no longer be typed in once this version has served a checkout.
      retireLegacyPromotionCodesOnce(stripe),
    ]);

    // First-time buyer: nothing bought by our tables, and no Octree
    // subscription on the user's Stripe customer (the promotion code this
    // replaces was restricted to first-time transactions by Stripe itself).
    const stripeHistory =
      intro.firstPurchase && customer ? await octreeSubscriptionHistory(customer.customerId, user.id) : 'none';
    // The plan step's guard above reads our row, and Stripe can know of the
    // subscription first (its webhook still on its way). Answering "no trial
    // for this account" here would drop the page to pay-today prices, and
    // the next click would buy a second subscription.
    if (stripeHistory === 'live' && resolved.source === 'onboarding' && isSubscriptionPlan(resolved.plan)) {
      return NextResponse.json({ error: ALREADY_SUBSCRIBED_MESSAGE }, { status: 409 });
    }
    const firstTimeBuyer = intro.firstPurchase && stripeHistory === 'none';
    const trialDays =
      resolved.withTrial && firstTimeBuyer && isTrialPlan(resolved.plan) && !trialEnd ? intro.trialDays : 0;
    if (resolved.withTrial && trialDays === 0) {
      console.warn(`[checkout] trial asked for on ${resolved.plan} by an account that does not get one`);
      return NextResponse.json({ error: TRIAL_UNAVAILABLE_MESSAGE, code: 'trial_unavailable' }, { status: 409 });
    }

    const sessionInput = {
      plan: resolved.plan,
      priceId,
      userId: user.id,
      customerId: customer?.customerId ?? null,
      email: user.email,
      origin,
      ...(trialDays > 0 ? { trialDays } : {}),
      source: resolved.source,
      entry: resolved.entry,
      ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
      ...(resolved.returnPath ? { returnPath: resolved.returnPath } : {}),
      ...(resolved.successPath ? { successPath: resolved.successPath } : {}),
      priceTier,
      country,
      ...(trialEnd ? { trialEnd } : {}),
      offerVariant,
      offerEnrolled,
    };
    // A trial session takes no discount; neither does a buyer who is not first-time.
    let offerApplied = !!resolved.offer && !!couponId && firstTimeBuyer && trialDays === 0;
    if (resolved.offer && !offerApplied) {
      console.warn(
        `[checkout] offer ${resolved.offer} not applied (${
          !couponId ? 'no coupon' : !firstTimeBuyer ? 'not a first-time buyer' : 'trial'
        }); opening checkout without it`
      );
    }

    let session;
    try {
      session = await stripe.checkout.sessions.create(
        buildCheckoutSessionParams(offerApplied ? { ...sessionInput, offer: resolved.offer, couponId } : sessionInput)
      );
    } catch (error) {
      if (!offerApplied || !isRefusedDiscount(error)) throw error;
      // The coupon was refused (deleted, expired, ...): the user still gets
      // a checkout, at full price.
      console.warn(
        `[checkout] Stripe refused offer ${resolved.offer}; retrying without it:`,
        (error as { code?: string; message?: string }).code ?? (error as Error).message
      );
      offerApplied = false;
      session = await stripe.checkout.sessions.create(buildCheckoutSessionParams(sessionInput));
    }

    if (!session.url) {
      throw new Error('No session URL');
    }

    captureServerEventAfterResponse(user.id, AnalyticsEvents.CHECKOUT_STARTED, {
      plan: resolved.plan,
      source: resolved.source ?? 'unknown',
      entry: resolved.entry,
      with_trial: trialDays > 0,
      ...(trialDays > 0 ? { trial_days: trialDays } : {}),
      mode: isSubscriptionPlan(resolved.plan) ? 'subscription' : 'payment',
      price_lookup_key: lookupKey,
      price_tier: priceTier,
      country,
      session_id: session.id,
      captured: 'server',
      ...(trialEnd ? { trial_until_pass_end: true } : {}),
      offer_variant: offerVariantTag(offerVariant, offerEnrolled),
      ...(resolved.offer ? { offer: offerApplied ? resolved.offer : undefined, offer_applied: offerApplied } : {}),
      ...(isOnboardingPaywallCheckout(body, resolved.source) ? { onboarding_paywall: true } : {}),
    });

    return new NextResponse(session.url, { status: 200 });
  } catch (err: any) {
    captureServerExceptionAfterResponse(err, { route: 'api/checkout-session' });
    return NextResponse.json(
      { error: err?.message || 'An error occurred' },
      { status: err?.statusCode || 500 }
    );
  }
}

const ALREADY_SUBSCRIBED_MESSAGE =
  'You already have an Octree Pro subscription (it can take a minute to activate). Refresh the page in a moment.';

const PASS_WHILE_SUBSCRIBED_MESSAGE =
  'You already have Octree Pro through your subscription, so a Deadline Pass would add nothing.';

/**
 * The user's user_usage row: the columns the pass guard and the pass trial
 * read, the stored experiment arm, and what the first-time rule reads
 * (lib/first-purchase-offer.ts). Null on any error: that never blocks a
 * sale, and it grants no introductory offer.
 */
async function readBillingRow(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string
): Promise<(BillingRow & TrialRow) | null> {
  try {
    const { data } = await (supabase.from('user_usage') as any).select('*').eq('user_id', userId).maybeSingle();
    return (data as (BillingRow & TrialRow) | null) ?? null;
  } catch (error) {
    console.error('[checkout] could not read the billing row:', error);
    return null;
  }
}

/** Subscription states in which another onboarding checkout would charge twice. */
const IN_FLIGHT_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'incomplete', 'past_due']);

/**
 * The Octree subscriptions the Stripe customer has ever had: `none`, `past`
 * (all of them over) or `live` (one is running or settling, by
 * IN_FLIGHT_SUBSCRIPTION_STATUSES). Asked only for an account our tables
 * call a first-time buyer that nevertheless has a Stripe customer: a
 * subscription whose webhook is still on its way (a second click on the
 * plan step must not start a second trial, nor a second subscription), one
 * whose webhook never landed, or a customer of the other product on this
 * Stripe account, who is a first-time buyer here. A failed read answers
 * `none`: the tables already said first-time, and a Stripe hiccup must not
 * cost the user their checkout.
 */
async function octreeSubscriptionHistory(customerId: string, userId: string): Promise<'none' | 'past' | 'live'> {
  try {
    const subscriptions = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
    // The same rule as the routes that decide who is Pro. A subscription
    // that rule cannot place is left out here: counting it would refuse the
    // offer, or the checkout itself, to a first-time buyer.
    const octree = await octreeSubscriptionsOf(subscriptions.data, userId, { whenUnsure: 'drop' });
    if (octree.length === 0) return 'none';
    return octree.some((subscription) => IN_FLIGHT_SUBSCRIPTION_STATUSES.has(subscription.status)) ? 'live' : 'past';
  } catch (error) {
    console.error('[checkout] could not read the subscription history of the Stripe customer:', error);
    return 'none';
  }
}

/**
 * Whether the user is Pro already or has a subscription Stripe is still
 * settling. A failed read lets the checkout through (never blocks a sale).
 */
async function hasSubscriptionInFlight(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string
): Promise<boolean> {
  try {
    const { data } = await (supabase.from('user_usage') as any)
      .select('is_pro, subscription_status')
      .eq('user_id', userId)
      .maybeSingle();
    if (!data) return false;
    return !!data.is_pro || IN_FLIGHT_SUBSCRIPTION_STATUSES.has(data.subscription_status ?? '');
  } catch (error) {
    console.error('[checkout] could not read the subscription state:', error);
    return false;
  }
}

/** The onboarding plan step with no free path (`onboardingPaywall` in the body). */
function isOnboardingPaywallCheckout(body: unknown, source: string | undefined): boolean {
  return (
    source === 'onboarding' &&
    !!body &&
    typeof body === 'object' &&
    (body as Record<string, unknown>).onboardingPaywall === true
  );
}

/**
 * Whether a failed create may be retried without the discount: only a
 * StripeInvalidRequestError (HTTP 400). A refused coupon is one:
 * `coupon_expired`, `resource_missing`
 * (https://docs.stripe.com/error-codes). The retry is
 * kept broad within 400s on purpose: a 400 unrelated to the discount fails
 * the retry too and surfaces as before, while an unlisted refusal code
 * would otherwise cost the user their checkout. Auth (401), permission
 * (403), idempotency, rate-limit (429), connection and API (5xx) errors are
 * never retried.
 */
function isRefusedDiscount(error: unknown): boolean {
  const e = error as { type?: string; statusCode?: number } | null;
  if (e?.type !== 'StripeInvalidRequestError') return false;
  return e.statusCode === undefined || e.statusCode === 400;
}
