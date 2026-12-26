import { redirect } from 'next/navigation';
import Link from 'next/link';
import type Stripe from 'stripe';
import { CheckCircle, ArrowRight } from 'lucide-react';

import { stripe } from '../../lib/stripe';
import { resolveReturnPath } from '@/lib/checkout-plans';
import {
  checkoutAttributionFromMetadata,
  grantProPass,
  isOctreeCheckoutSession,
  isProPassSession,
  offerVariantFromMetadata,
  proPassDaysFromSession,
  shownOfferVariantFromMetadata,
  trialDaysFromMetadata,
} from '@/lib/stripe-webhook';
import { guaranteeLine } from '@/lib/offer-v2/offer';
import { formatUsd } from '@/lib/regional-pricing';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { AnalyticsEvents } from '@/lib/analytics/events';
import { captureServerEventAfterResponse } from '@/lib/posthog-server';
import { Button } from '@/components/ui/button';
import { PassEndDate } from '@/components/subscription/pass-end-date';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

interface SuccessPageProps {
  searchParams: Promise<{ session_id?: string; next?: string }>;
}

export default async function Success({ searchParams }: SuccessPageProps) {
  const { session_id, next } = await searchParams;
  // Set by the onboarding paywall: the page the buyer was headed for.
  const continuePath = resolveReturnPath(next);

  if (!session_id)
    throw new Error('Please provide a valid session_id (`cs_test_...`)');

  const session = await stripe.checkout.sessions.retrieve(session_id, {
    expand: ['line_items', 'payment_intent', 'subscription'],
  });

  if (session.status === 'open') {
    return redirect('/');
  }

  if (session.status === 'complete') {
    await markOnboardedAfterPayment(session);
    // Decided from the session's metadata alone, so a pass (paid or still
    // settling) never falls through to the credit-pack copy.
    const isPass = isProPassSession(session);
    const passEnd = isPass ? await grantPassAfterPayment(session) : null;
    // "Active" only while the pass end is still ahead (not refunded, not lapsed).
    const passActive = !!passEnd && Date.parse(passEnd) > Date.now();
    // A subscription that started with the free trial: nothing was charged.
    const trial = trialOnSession(session);
    // The guarantee was promised on the offer_v2 paywall and at Checkout:
    // repeat it here for a Pro purchase (subscription or pass) made under
    // it. By the paywall the buyer saw, whether or not the experiment
    // counted them; and never for a trial, which was not promised it
    // (nothing is charged in the week it covers).
    const showGuarantee =
      !trial &&
      shownOfferVariantFromMetadata(session.metadata) === 'offer_v2' &&
      (isPass || session.mode === 'subscription');

    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-b from-neutral-50 to-neutral-100 p-4">
        <Card className="w-full max-w-lg py-8">
          <CardHeader className="pt-6 text-center">
            <div className="flex items-center justify-center gap-2">
              <CheckCircle className="h-6 w-6 text-green-600" />
              <CardTitle className="text-xl font-bold">
                {trial ? 'Your free trial has started' : 'Payment Successful'}
              </CardTitle>
            </div>
            <CardDescription className="text-base">
              {trial ? 'Nothing was charged today' : 'Thank you for your purchase'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="rounded-lg bg-neutral-50 p-4 text-center border">
              <p className="text-left text-sm text-neutral-600">
                {isPass && passActive && passEnd ? (
                  <>
                    Your <b>Deadline Pass</b> is active: you have <b>Pro</b> until{' '}
                    <b>
                      <PassEndDate iso={passEnd} />
                    </b>
                    . Nothing renews; it simply ends.
                  </>
                ) : isPass ? (
                  <>
                    Thanks for buying the <b>Deadline Pass</b>. It is being activated and can take a
                    minute: refresh this page, or check Settings → Billing. If it does not show up,
                    contact support.
                  </>
                ) : session.mode === 'payment' ? (
                  <>
                    <b>{session.metadata?.credits ?? '100'} AI edits</b> have been added to your
                    account. They never expire and are used once your plan&apos;s edits run out.
                  </>
                ) : trial ? (
                  <>
                    You have full <b>Pro</b> access now. Your {trial.days}-day free trial ends on{' '}
                    <b>
                      <PassEndDate iso={trial.endIso} />
                    </b>
                    . Your plan starts then and your card is charged
                    {trial.charge ? (
                      <>
                        {' '}
                        <b>{trial.charge}</b>
                      </>
                    ) : null}
                    . Cancel before then in Settings, under Billing, and you pay nothing.
                  </>
                ) : (
                  <>
                    Your subscription is now active. You can start using all{' '}
                    <b>Pro</b> features immediately.
                  </>
                )}
              </p>
            </div>

            {showGuarantee && (
              <p className="text-center text-xs text-neutral-600">{guaranteeLine()}</p>
            )}

            <div className="flex gap-2">
              <Button asChild className="flex-1" variant="gradient">
                <Link href={continuePath ?? '/'}>
                  {continuePath ? 'Continue' : 'Go to Dashboard'}
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </Button>
              <Button asChild variant="outline-gradient" className="flex-1">
                <Link href="/settings">View Subscription</Link>
              </Button>
            </div>

            <p className="text-center text-xs text-neutral-500">
              Need help?{' '}
              <Link
                href="/help"
                className="font-medium text-neutral-700 hover:underline"
              >
                Contact support
              </Link>
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }
}

/**
 * The free trial a completed session started (lib/trial.ts), or null: when
 * it ends, which is the first charge, and what the plan costs from then on.
 * Read from the session itself (the trialing subscription and the price of
 * its line item), so the page states what Stripe will do, not what the
 * catalog says today. A trial since cancelled or already converted is not
 * "started": the page falls back to its ordinary copy.
 */
function trialOnSession(session: Stripe.Checkout.Session): { days: number; endIso: string; charge: string | null } | null {
  if (session.mode !== 'subscription' || session.payment_status !== 'no_payment_required') return null;
  const days = trialDaysFromMetadata(session.metadata);
  const subscription = session.subscription;
  if (days === 0 || !subscription || typeof subscription === 'string') return null;
  if (subscription.status !== 'trialing' || typeof subscription.trial_end !== 'number') return null;
  return {
    days,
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

/**
 * A paid Deadline Pass: grant it here as well as in the webhook, so the
 * buyer is Pro (and past the onboarding paywall) the moment they land, even
 * if the webhook is late. grant_pro_pass is idempotent per session id, so
 * whichever runs second grants nothing. Only for the signed-in buyer's own
 * Octree session. Returns the pass end (ISO) to show, or null. Never throws.
 */
async function grantPassAfterPayment(session: Stripe.Checkout.Session): Promise<string | null> {
  try {
    if (proPassDaysFromSession(session) === 0 || !isOctreeCheckoutSession(session)) return null;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user || session.metadata?.user_id !== user.id) return null;
    const admin = createAdminClient();
    const result = await grantProPass(admin, session);
    if (result.granted) {
      captureServerEventAfterResponse(user.id, AnalyticsEvents.PRO_PASS_PURCHASED, {
        plan: 'deadline_pass',
        days: result.days,
        pro_until: result.proUntil,
        session_id: session.id,
        amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
        currency: session.currency ? session.currency.toUpperCase() : null,
        granted_by: 'success_page',
        ...checkoutAttributionFromMetadata(session.metadata),
        ...offerVariantFromMetadata(session.metadata),
      });
      return result.proUntil;
    }
    const { data } = await admin.from('user_usage').select('pro_until').eq('user_id', user.id).maybeSingle();
    return (data as { pro_until: string | null } | null)?.pro_until ?? null;
  } catch (error) {
    console.error('[success] could not grant the Deadline Pass:', error);
    return null;
  }
}

/**
 * The Stripe webhook sets onboarding_completed for a paid subscription, but
 * it can land after the buyer clicks on from here; under the onboarding
 * paywall (data/constants.ts) they would then be sent back to the plan step
 * and could pay twice. A completed, paid subscription session of Octree's
 * that belongs to the signed-in user is proof enough to set the same flag
 * now (the user's own session may write it: the free path does too). Never
 * throws; the webhook stays the source of truth for is_pro.
 */
async function markOnboardedAfterPayment(session: Stripe.Checkout.Session): Promise<void> {
  try {
    if (session.mode !== 'subscription' || session.payment_status === 'unpaid') return;
    if (!isOctreeCheckoutSession(session)) return;
    // An old completed session (a subscription since canceled) proves nothing.
    const subscription = session.subscription;
    if (!subscription || typeof subscription === 'string') return;
    if (subscription.status !== 'active' && subscription.status !== 'trialing') return;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user || session.metadata?.user_id !== user.id) return;
    const { error } = await (supabase.from('user_usage') as any).upsert(
      { user_id: user.id, onboarding_completed: true },
      { onConflict: 'user_id' }
    );
    if (error) console.error('[success] could not mark onboarding completed:', error);
  } catch (error) {
    console.error('[success] could not mark onboarding completed:', error);
  }
}
