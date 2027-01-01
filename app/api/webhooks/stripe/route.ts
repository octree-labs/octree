import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import Stripe from 'stripe';

import { createAdminClient } from '@/lib/supabase/admin';

import {
  checkoutAttributionFromMetadata,
  describeCheckoutSessionPlan,
  describeCheckoutSessionTrial,
  enteredDelinquency,
  exportProjectFromSession,
  generationCreditsFromSession,
  offerVariantFromMetadata,
  proPassDaysFromSession,
  grantCreditsFromCheckoutSession,
  grantExportUnlock,
  grantGenerationCredits,
  grantProPass,
  isOctreeCheckoutSession,
  isOctreeSubscription,
  isTrialStartSession,
  recordStripeEvent,
  revokeProPassForPaymentIntent,
  subscriptionLifecycleEvents,
  trackPurchaseFromCheckoutSession,
  trackPurchaseFromTrialConversion,
  trialConversionCandidate,
  trialConversionFromInvoice,
} from '@/lib/stripe-webhook';
import { AnalyticsEvents, type PurchasePlan } from '@/lib/analytics/events';
import { isPurchasePlan } from '@/lib/checkout-plans';
import { getUnsubscribeSecret } from '@/lib/email/unsubscribe';
import { createLifecycleDeps } from '@/lib/lifecycle/deps';
import { sendCheckoutRecoveryEmail, sendPaymentFailedEmail } from '@/lib/lifecycle/billing-send';
import { describeAbandonedCheckout, introOfferReturnPath } from '@/lib/lifecycle/billing-recovery';
import type { LifecycleSendDeps } from '@/lib/lifecycle/send';
import { effectiveSubscriptionStatus, isProStatus, subscriptionPeriodIso } from '@/lib/stripe-subscription';
import { alertPriceIncreaseRefund } from '@/lib/subscription/price-increase-refund-alert';
import {
  monthlyResetDateFor,
  startsNewBillingPeriod,
  type StoredBillingRow,
} from '@/lib/subscription/billing-period';
import {
  afterResponse,
  captureServerEvent,
  captureServerEventAfterResponse,
  captureServerExceptionAfterResponse,
} from '@/lib/posthog-server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-02-24.acacia',
});

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

/**
 * The mailer/ledger for the billing-recovery emails this route sends at
 * once (lib/lifecycle/billing-send.ts). Null, with a log line, when the
 * unsubscribe secret is not configured: the email is skipped, never the
 * webhook.
 */
function lifecycleDeps(supabase: ReturnType<typeof createAdminClient>): LifecycleSendDeps | null {
  const secret = getUnsubscribeSecret();
  if (!secret) {
    console.error('[billing-recovery] EMAIL_UNSUBSCRIBE_SECRET (or CRON_SECRET) is not set; email skipped');
    return null;
  }
  return createLifecycleDeps(supabase, {
    secret,
    capture: (userId, template) =>
      captureServerEventAfterResponse(userId, AnalyticsEvents.LIFECYCLE_EMAIL_SENT, { template }),
  });
}

/**
 * The Stripe account is shared with another product whose events reach this
 * endpoint too (lib/stripe-webhook.ts, `isOctreeCheckoutSession`). Its
 * objects are acknowledged with a 200 and nothing else: no grant, no
 * analytics, no event log, no email. A 4xx/5xx would only make Stripe retry
 * an event there is nothing to do with.
 */
function ignoreForeignSession(session: Stripe.Checkout.Session) {
  console.log(`[stripe-webhook] ignoring checkout session ${session.id} from another app on this Stripe account`);
  return NextResponse.json({ received: true, ignored: 'foreign_session' });
}

/**
 * Whether a recovery email can follow an expired session: Stripe issued a
 * recovery URL for it, or it carried an introductory offer, whose emails
 * link back into the app (lib/lifecycle/billing-recovery.ts).
 */
function hasWayBack(session: Stripe.Checkout.Session): boolean {
  if (session.after_expiration?.recovery?.url) return true;
  const cart = describeAbandonedCheckout(session);
  return !!cart && introOfferReturnPath(cart) !== null;
}

function purchasePlanOf(value: string | null | undefined): PurchasePlan | 'unknown' {
  return value && isPurchasePlan(value) ? value : 'unknown';
}

export async function POST(request: Request) {
  try {
    const body = await request.text();
    const headersList = await headers();
    const signature = headersList.get('stripe-signature');

    if (!signature) {
      return NextResponse.json(
        { error: 'No signature provided' },
        { status: 400 }
      );
    }

    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    } catch (err) {
      console.error('Webhook signature verification failed:', err);
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
    }

    const supabase = createAdminClient();

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (!isOctreeCheckoutSession(session)) return ignoreForeignSession(session);

        // A paid one-off (`mode: 'payment'`): an AI edit credit pack
        // (`metadata.credits`), a single generation credit
        // (`metadata.generation_credits`) or an export unlock for one project
        // (`metadata.export_project_id`), granted independently. Each grant
        // runs BEFORE the event log below: its own ledger (unique on the
        // session id, written in the same transaction as the balance) is the
        // idempotency guard, and a database failure must reach Stripe (500)
        // so the delivery is retried. If the event id were logged first, that
        // retry would be dropped as a duplicate and the buyer left without
        // their credits.
        if (session.mode === 'payment') {
          const grant = await grantCreditsFromCheckoutSession(supabase, session);
          if (grant.granted) {
            captureServerEventAfterResponse(grant.userId, AnalyticsEvents.CREDITS_PURCHASED, {
              credits: grant.credits,
              amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
              currency: session.currency ? session.currency.toUpperCase() : null,
            });
          }
          if (generationCreditsFromSession(session) > 0) {
            const generation = await grantGenerationCredits(supabase, session);
            if (generation.granted) {
              captureServerEventAfterResponse(generation.userId, AnalyticsEvents.GENERATION_PURCHASED, {
                credits: generation.credits,
                amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
                currency: session.currency ? session.currency.toUpperCase() : null,
              });
            } else if (generation.reason === 'missing_user') {
              console.error('Generation credit purchase without user_id in metadata:', session.id);
            }
          }
          // The one-off export unlock for one project (`metadata.export_project_id`).
          // A missing migration is logged inside and never throws.
          if (exportProjectFromSession(session)) {
            const unlock = await grantExportUnlock(supabase, session);
            if (unlock.granted) {
              captureServerEventAfterResponse(unlock.userId, AnalyticsEvents.EXPORT_UNLOCKED, {
                project_id: unlock.projectId,
                session_id: session.id,
                amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
                ...checkoutAttributionFromMetadata(session.metadata),
              });
            } else if (unlock.reason === 'missing_user') {
              console.error('Export unlock purchase without user_id in metadata:', session.id);
            }
          }
          // The Deadline Pass (`metadata.pro_pass_days`): days of Pro on
          // user_usage.pro_until. /success may have granted it already; the
          // ledger makes the second call a no-op.
          if (proPassDaysFromSession(session) > 0) {
            const pass = await grantProPass(supabase, session);
            if (pass.granted) {
              captureServerEventAfterResponse(pass.userId, AnalyticsEvents.PRO_PASS_PURCHASED, {
                plan: 'deadline_pass',
                days: pass.days,
                pro_until: pass.proUntil,
                session_id: session.id,
                amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
                currency: session.currency ? session.currency.toUpperCase() : null,
                granted_by: 'webhook',
                ...checkoutAttributionFromMetadata(session.metadata),
                ...offerVariantFromMetadata(session.metadata),
              });
            } else if (pass.reason === 'missing_user') {
              console.error('Deadline Pass purchase without user_id in metadata:', session.id);
            }
          }
          try {
            if (await recordStripeEvent(supabase, event)) {
              await trackPurchaseFromCheckoutSession(session);
            }
          } catch (error) {
            console.error('Failed to track purchase conversion:', error);
          }
          break;
        }

        // Reddit `Purchase` fires here, on confirmed payment, not on the
        // checkout button click (see app/onboarding/page.tsx).
        //
        // The conversion is the one side effect that must not run twice, so
        // the idempotency log is consulted only here. The subscription events
        // below are left as they were: re-processing a retry writes the same
        // state again, and a retry after a timeout must still be able to heal
        // user_usage.
        try {
          const isNew = await recordStripeEvent(supabase, event);
          if (!isNew) {
            return NextResponse.json({ received: true, duplicate: true });
          }
          await trackPurchaseFromCheckoutSession(session);
        } catch (error) {
          console.error('Failed to track purchase conversion:', error);
        }
        // PostHog `subscription_started` (the "paid" funnel step), or
        // `trial_started` for a session that completed with the free trial
        // and charged nothing: its `subscription_started` comes when the
        // first invoice after the trial is paid (`invoice.paid` below). The
        // trial is checked first: Stripe reports a trial start as `paid` as
        // well (`isTrialStartSession`). Analytics can never fail the
        // webhook.
        try {
          const userId = session.metadata?.user_id;
          if (userId && isTrialStartSession(session)) {
            afterResponse(async () => {
              const trial = await describeCheckoutSessionTrial(stripe, session);
              if (trial) await captureServerEvent(userId, AnalyticsEvents.TRIAL_STARTED, trial);
            });
          } else if (userId && session.payment_status === 'paid') {
            afterResponse(async () =>
              captureServerEvent(
                userId,
                AnalyticsEvents.SUBSCRIPTION_STARTED,
                await describeCheckoutSessionPlan(stripe, session)
              )
            );
          }
        } catch (error) {
          console.error('PostHog subscription_started failed:', error);
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        const subscription = event.data.object as Stripe.Subscription;
        const userId = subscription.metadata?.user_id;
        const customerId = subscription.customer as string;

        // A subscriber moved to an increased price who cancels within 14
        // days of the first charge at it is owed the unused part of that
        // period (Refund Policy, "Price increases"). The owner is told from
        // here because the webhook sees every way a subscription can be
        // cancelled: the app's dialog, Stripe's billing portal, and the
        // dashboard. It does nothing for a subscription that was never
        // moved, tells the owner once, and never throws.
        if (event.type !== 'customer.subscription.created') {
          await alertPriceIncreaseRefund(stripe, subscription);
        }

        // Another app's subscription, or one with no user to update (a
        // comped subscription created by hand has empty metadata). Answer
        // 200: a 4xx makes Stripe retry an event there is nothing to do with.
        if (!isOctreeSubscription(subscription) || !userId) {
          if (subscription.metadata?.app && !isOctreeSubscription(subscription)) {
            console.log(`[stripe-webhook] ignoring subscription ${subscription.id} from another app on this Stripe account`);
            return NextResponse.json({ received: true, ignored: 'foreign_subscription' });
          }
          console.warn(`[stripe-webhook] no user_id in metadata of subscription ${subscription.id}; ignored`);
          return NextResponse.json({ received: true, ignored: 'missing_user_id' });
        }

        try {
          // The endpoint's API version (2025-03-31.basil and later) renders
          // the billing period on the subscription items, not on the
          // subscription; subscriptionPeriodIso reads either shape.
          const sentPeriod = subscriptionPeriodIso(subscription);

          // A paused subscription (`pause_collection` set) is still `active`
          // to Stripe but `paused` to the app: no Pro while no invoice is
          // collected. Stripe clears the pause at `resumes_at` and sends
          // another `customer.subscription.updated`, which flips it back.
          const effectiveStatus = effectiveSubscriptionStatus(subscription);
          const isActive = isProStatus(effectiveStatus);

          // Stripe sends customer.subscription.updated for renewals, but
          // also for cancel_at_period_end toggles, pauses, discounts and
          // metadata writes. Only a new billing period resets the Pro
          // monthly counter (lib/subscription/billing-period.ts); the
          // other writes keep it.
          const { data: storedRow, error: storedError } = await supabase
            .from('user_usage')
            .select('is_pro, stripe_subscription_id, current_period_start, current_period_end, monthly_reset_date')
            .eq('user_id', userId)
            .maybeSingle();
          if (storedError) {
            // Unknown state: keep the counter. A missed renewal still resets
            // lazily on monthly_reset_date inside increment_edit_count.
            console.error('Failed to read user_usage before subscription update:', storedError);
          }
          // A field Stripe did not send is unknown, not empty: keep what the
          // row already holds instead of writing null over it.
          const stored = storedError ? null : (storedRow as StoredBillingRow | null);
          const currentPeriodStart = sentPeriod.start ?? stored?.current_period_start ?? null;
          const currentPeriodEnd = sentPeriod.end ?? stored?.current_period_end ?? null;
          const resetMonthly = !storedError && startsNewBillingPeriod(stored, {
            customerId,
            subscriptionId: subscription.id,
            status: effectiveStatus,
            isPro: isActive,
            currentPeriodStart,
            currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancel_at_period_end,
          });

          const updateData: any = {
            stripe_customer_id: customerId,
            stripe_subscription_id: subscription.id,
            subscription_status: effectiveStatus,
            cancel_at_period_end: subscription.cancel_at_period_end,
            is_pro: isActive,
            // Stripe can deliver events late or out of order. The user_usage trigger
            // (20261119000000) ignores an update whose event.created is older than the stored one.
            stripe_event_created: event.created,
            updated_at: new Date().toISOString(),
          };
          // Omitted (not nulled) when unknown, so a payload without the
          // period, or a failed pre-read, never erases a stored one.
          if (currentPeriodStart) updateData.current_period_start = currentPeriodStart;
          if (currentPeriodEnd) updateData.current_period_end = currentPeriodEnd;

          if (resetMonthly) {
            updateData.monthly_edit_count = 0;
            updateData.monthly_reset_date = monthlyResetDateFor(currentPeriodEnd);
          }

          const { error: updateError } = await supabase
            .from('user_usage')
            .update(updateData)
            .eq('user_id', userId);

          if (updateError) {
            console.error('Failed to update subscription status:', updateError);
            throw updateError;
          }

          if (isActive) {
            // @ts-ignore
            const { error: upsertError } = await supabase
              .from('user_usage')
              .upsert(
                {
                  user_id: userId,
                  onboarding_completed: true,
                },
                {
                  onConflict: 'user_id',
                }
              );

            if (upsertError) {
              console.error(
                'Failed to update onboarding_completed:',
                upsertError
              );
            }
          }
        } catch (error) {
          console.error('Error updating subscription in database:', error);
        }

        // PostHog churn / recovery events, after the DB writes. Never fails
        // the webhook.
        try {
          for (const lifecycle of subscriptionLifecycleEvents(event as any)) {
            captureServerEventAfterResponse(userId, lifecycle.event, lifecycle.properties);
          }
        } catch (error) {
          console.error('PostHog subscription lifecycle event failed:', error);
        }

        // Dunning: the first update that moves the subscription into
        // past_due / unpaid sends the payment_failed notice for its latest
        // invoice. The ledger (user, template, invoice id) makes a
        // redelivery or a later update of the same delinquency a no-op, and
        // nothing in here can fail the webhook (Stripe would only retry and
        // hit the same ledger row).
        if (enteredDelinquency(event as any)) {
          try {
            const deps = lifecycleDeps(supabase);
            if (deps) {
              const outcome = await sendPaymentFailedEmail({ stripe, supabase, deps, userId, subscription });
              if (outcome.sent) {
                captureServerEventAfterResponse(userId, AnalyticsEvents.PAYMENT_FAILED_EMAIL_SENT, {
                  template: 'payment_failed',
                  amount: outcome.invoice?.amountCents != null ? outcome.invoice.amountCents / 100 : null,
                  currency: outcome.invoice?.currency ? outcome.invoice.currency.toUpperCase() : null,
                  has_retry: outcome.invoice?.nextPaymentAttempt != null,
                });
              } else {
                console.log(`[billing-recovery] payment_failed not sent for ${subscription.id}: ${outcome.reason}`);
              }
            }
          } catch (error) {
            console.error('[billing-recovery] payment_failed email failed:', error);
            captureServerExceptionAfterResponse(error, { route: 'api/webhooks/stripe', extra: { step: 'payment_failed' } });
          }
        }
        break;
      case 'invoice.paid': {
        // The first charge of a free trial is the sale: the checkout that
        // started the trial charged nothing, so `subscription_started` and
        // the Reddit `Purchase` are sent here, when the money arrives
        // (`trialConversionFromInvoice`). Every other paid invoice, ours or
        // another product's, is acknowledged and ignored. Once per event
        // (the idempotency log), so a redelivery does not count the sale
        // twice; analytics can never fail the webhook.
        //
        // The Stripe endpoint must be subscribed to `invoice.paid`: without
        // it no trial is ever reported as paid.
        try {
          const invoice = event.data.object as Stripe.Invoice;
          const subscriptionId = trialConversionCandidate(invoice);
          if (subscriptionId) {
            const subscription = await stripe.subscriptions.retrieve(subscriptionId);
            const conversion = trialConversionFromInvoice(invoice, subscription);
            const userId = subscription.metadata?.user_id;
            if (conversion && userId && (await recordStripeEvent(supabase, event))) {
              captureServerEventAfterResponse(userId, AnalyticsEvents.SUBSCRIPTION_STARTED, conversion);
              await trackPurchaseFromTrialConversion(invoice, subscription, conversion);
            }
          }
        } catch (error) {
          console.error('Trial conversion tracking failed:', error);
          captureServerExceptionAfterResponse(error, { route: 'api/webhooks/stripe', extra: { step: 'trial_conversion' } });
        }
        break;
      }
      case 'charge.refunded':
      case 'charge.dispute.created': {
        // A Deadline Pass that is fully refunded, or disputed, is taken back
        // (revoke_pro_pass: idempotent per session, never below now()).
        // Anything else (subscription invoices, credit packs, partial
        // refunds, the other app on this Stripe account) is acknowledged and
        // left alone. Database errors throw: 500, Stripe retries.
        const isRefund = event.type === 'charge.refunded';
        const object = event.data.object as Stripe.Charge | Stripe.Dispute;
        if (isRefund && !(object as Stripe.Charge).refunded) break;
        const paymentIntent = object.payment_intent;
        const paymentIntentId = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id;
        if (!paymentIntentId) break;
        const revoked = await revokeProPassForPaymentIntent(
          supabase,
          stripe,
          paymentIntentId,
          isRefund ? 'refund' : 'dispute'
        );
        if (revoked.revoked && revoked.userId) {
          captureServerEventAfterResponse(revoked.userId, AnalyticsEvents.PRO_PASS_REVOKED, {
            reason: isRefund ? 'refund' : 'dispute',
            session_id: revoked.sessionId,
            pro_until: revoked.proUntil,
          });
        }
        break;
      }
      case 'checkout.session.expired': {
        // Abandoned checkout. Stripe attaches `after_expiration.recovery.url`
        // when the session was created with recovery enabled
        // (lib/checkout-plans.ts); the recovery email carries it. A session
        // with an introductory offer (free trial, first-purchase discount)
        // has none: its email links back into the app instead
        // (lib/lifecycle/billing-recovery.ts). Keyed on the session id in
        // the ledger, so a redelivery sends nothing.
        const expired = event.data.object as Stripe.Checkout.Session;
        if (!isOctreeCheckoutSession(expired)) return ignoreForeignSession(expired);
        const expiredUserId = expired.metadata?.user_id;
        if (!expiredUserId) break;

        const plan = purchasePlanOf(expired.metadata?.plan);
        captureServerEventAfterResponse(expiredUserId, AnalyticsEvents.CHECKOUT_ABANDONED, {
          plan,
          amount: typeof expired.amount_total === 'number' ? expired.amount_total / 100 : null,
          currency: expired.currency ? expired.currency.toUpperCase() : null,
          mode: expired.mode,
          recoverable: hasWayBack(expired),
        });

        try {
          const deps = lifecycleDeps(supabase);
          if (deps) {
            const outcome = await sendCheckoutRecoveryEmail({ stripe, supabase, deps, session: expired });
            if (outcome.sent) {
              captureServerEventAfterResponse(expiredUserId, AnalyticsEvents.CHECKOUT_RECOVERY_EMAIL_SENT, {
                template: 'checkout_recovery',
                plan,
                has_offer: false,
              });
            } else {
              console.log(`[billing-recovery] checkout_recovery not sent for ${expired.id}: ${outcome.reason}`);
            }
          }
        } catch (error) {
          console.error('[billing-recovery] checkout_recovery email failed:', error);
          captureServerExceptionAfterResponse(error, { route: 'api/webhooks/stripe', extra: { step: 'checkout_recovery' } });
        }
        break;
      }
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('Webhook processing failed:', error);
    captureServerExceptionAfterResponse(error, { route: 'api/webhooks/stripe' });
    return NextResponse.json(
      { error: 'Webhook processing failed' },
      { status: 500 }
    );
  }
}
