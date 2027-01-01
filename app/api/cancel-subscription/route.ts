import { NextResponse } from 'next/server';

import type Stripe from 'stripe';

import { stripe } from '@/lib/stripe';
import { requireOwnedSubscription, subscriptionSummary } from '@/lib/subscription-save';
import {
  cancellationComment,
  isCancelFeedback,
  subscriptionPeriod,
  trimCancelComment,
  trimMissingFeature,
} from '@/lib/stripe-subscription';
import { PRICE_MIGRATED_KEY } from '@/lib/subscription/price-migration';
import {
  priceIncreaseRefund,
  priceIncreaseRefundAlert,
  type RefundInvoice,
} from '@/lib/subscription/price-increase-refund';
import { AnalyticsEvents } from '@/lib/analytics/events';
import {
  captureServerEventAfterResponse,
  captureServerExceptionAfterResponse,
} from '@/lib/posthog-server';

/**
 * A subscription moved to an increased price and cancelled within 14 days
 * of the first charge at it is owed the unused part of that period
 * (lib/subscription/price-increase-refund.ts). The owner is told by ops
 * email and issues the refund in Stripe by hand; nothing here moves money.
 * Never throws: a failure is logged and the cancellation stands.
 */
async function priceIncreaseRefundFor(subscription: Stripe.Subscription): Promise<{ amountCents: number; currency: string } | null> {
  if (!subscription.metadata?.[PRICE_MIGRATED_KEY]) return null;
  const suffix = subscription.id.slice(-6);
  try {
    const invoices = await stripe.invoices.list({ subscription: subscription.id, status: 'paid', limit: 10 });
    const refund = priceIncreaseRefund({
      metadata: subscription.metadata,
      invoices: invoices.data as unknown as RefundInvoice[],
      now: new Date(),
      fallbackPeriod: subscriptionPeriod(subscription),
    });
    if (!refund) return null;
    try {
      // Loaded here: lib/email/client.ts builds the Resend client on import
      // and throws without a key, which must never stop a cancellation.
      const { sendOpsEmail } = await import('@/lib/ops/alert-email');
      const sent = await sendOpsEmail(priceIncreaseRefundAlert(subscription.id, refund));
      if (!sent.sent) console.error(`[price-change] refund alert for sub …${suffix} not sent: ${sent.reason}`);
    } catch (emailError) {
      console.error(`[price-change] refund alert for sub …${suffix} not sent:`, emailError);
    }
    return { amountCents: refund.refundCents, currency: refund.currency };
  } catch (error) {
    console.error(`[price-change] could not check the price-increase refund for sub …${suffix}:`, error);
    return null;
  }
}

/**
 * Turns renewal off at the end of the current period, recording why on the
 * Stripe subscription (`cancellation_details`). The reason is required: the
 * cancel dialog collects it before the button is enabled. Idempotent: a
 * subscription whose renewal is already off is returned as is.
 *
 * `priceIncreaseRefund` is set when the cancellation falls within 14 days
 * of the first charge at an increased price: the dialog then says the
 * unused part will be refunded (see `priceIncreaseRefundFor`).
 */
export async function POST(request: Request) {
  try {
    let body: { feedback?: unknown; comment?: unknown; missingFeature?: unknown; saveOfferShown?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { feedback } = body;
    if (!isCancelFeedback(feedback)) {
      return NextResponse.json({ error: 'A cancellation reason is required' }, { status: 400 });
    }
    // "Which feature?" (missing_features only): kept with the reason on
    // Stripe's cancellation_details.comment and on the event.
    const missingFeature = feedback === 'missing_features' ? trimMissingFeature(body.missingFeature) : undefined;
    const comment = cancellationComment(trimCancelComment(body.comment), missingFeature);

    const owned = await requireOwnedSubscription();
    if (!owned.ok) return owned.response;
    const { user, subscription } = owned.value;

    if (subscription.cancel_at_period_end) {
      return NextResponse.json({
        success: true,
        alreadyCanceled: true,
        subscription: subscriptionSummary(subscription),
      });
    }

    // Cancel the subscription at the end of the current period
    const canceledSubscription = await stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: true,
      cancellation_details: { feedback, ...(comment ? { comment } : {}) },
    });

    const priceIncreaseRefund = await priceIncreaseRefundFor(canceledSubscription);

    captureServerEventAfterResponse(user.id, AnalyticsEvents.SUBSCRIPTION_CANCEL_CONFIRMED, {
      feedback,
      has_comment: Boolean(trimCancelComment(body.comment)),
      ...(missingFeature ? { missing_feature: missingFeature } : {}),
      ...(typeof body.saveOfferShown === 'boolean' ? { save_offer_shown: body.saveOfferShown } : {}),
    });

    return NextResponse.json({
      success: true,
      alreadyCanceled: false,
      subscription: subscriptionSummary(canceledSubscription),
      priceIncreaseRefund,
    });
  } catch (error) {
    console.error('Error canceling subscription:', error);
    captureServerExceptionAfterResponse(error, { route: 'api/cancel-subscription' });
    return NextResponse.json(
      { error: 'Failed to cancel subscription' },
      { status: 500 }
    );
  }
}
