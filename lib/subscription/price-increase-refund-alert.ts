import type Stripe from 'stripe';

import { configuredReplyAddress } from '@/lib/email/addresses';
import { subscriptionPeriod } from '@/lib/stripe-subscription';
import { PRICE_MIGRATED_KEY, isoDate } from '@/lib/subscription/price-migration';
import {
  priceIncreaseRefund,
  priceIncreaseRefundAlert,
  type PriceIncreaseRefund,
  type RefundInvoice,
} from '@/lib/subscription/price-increase-refund';

/**
 * Finding the refund owed after a price increase, and telling the owner
 * about it once (the rule itself is lib/subscription/price-increase-refund.ts).
 *
 * The owner is told from the Stripe webhook, on every subscription update,
 * and not from the cancel route: a subscription can be cancelled from the
 * app's dialog, from Stripe's billing portal (Settings links to it), or by
 * the owner in the dashboard, and the webhook sees all three. A stamp on
 * the subscription keeps it to one alert per cancellation.
 */

/** When the owner was told a refund is due (ISO timestamp; a bare date on older stamps), on the subscription's metadata. */
export const PRICE_REFUND_ALERTED_KEY = 'octree_price_refund_alerted_at';

/** The slice of the Stripe client this needs; faked in tests. */
export interface RefundStripe {
  invoices: { list(params: { subscription: string; status: 'paid'; limit: number }): Promise<{ data: unknown[] }> };
  subscriptions: { update(id: string, params: { metadata: Record<string, string> }): Promise<unknown> };
}

export type RefundSubscription = Pick<Stripe.Subscription, 'id' | 'status'> &
  Partial<Pick<Stripe.Subscription, 'metadata' | 'cancel_at_period_end' | 'cancel_at' | 'canceled_at'>> &
  Parameters<typeof subscriptionPeriod>[0];

export type OpsEmailSender = (input: { subject: string; html: string; alsoTo?: string | null }) => Promise<{ sent: boolean; reason?: string }>;

/** Cancelled, or set to end: at the period end, or on a date. */
export function isEndingSubscription(subscription: RefundSubscription): boolean {
  return subscription.status === 'canceled' || Boolean(subscription.cancel_at_period_end) || typeof subscription.cancel_at === 'number';
}

/**
 * The refund owed on a subscription that was moved to an increased price,
 * or null. Judged at the moment the subscriber cancelled (Stripe's
 * `canceled_at`), so a webhook delivered late gives the same answer; `now`
 * only stands in when Stripe recorded no such moment.
 */
export async function priceIncreaseRefundOwed(
  stripe: Pick<RefundStripe, 'invoices'>,
  subscription: RefundSubscription,
  now: Date = new Date()
): Promise<PriceIncreaseRefund | null> {
  if (!subscription.metadata?.[PRICE_MIGRATED_KEY]) return null;
  const invoices = await stripe.invoices.list({ subscription: subscription.id, status: 'paid', limit: 10 });
  const cancelledAt = typeof subscription.canceled_at === 'number' ? new Date(subscription.canceled_at * 1000) : now;
  return priceIncreaseRefund({
    metadata: subscription.metadata,
    invoices: invoices.data as RefundInvoice[],
    now: cancelledAt,
    fallbackPeriod: subscriptionPeriod(subscription),
  });
}

export type RefundAlertResult = 'none' | 'already' | 'sent' | 'failed';

/**
 * Whether the stamp belongs to an earlier cancellation: the subscription
 * was cancelled (Stripe's `canceled_at`) after the owner was last told. A
 * cancelled subscription can be set to renew again (the pause and discount
 * offers and the billing portal all do that) and then be cancelled once
 * more inside the 14 days; the cancel route promises the refund each time,
 * so the owner has to hear about each one.
 *
 * The stamp is never earlier than the cancellation it answers (see below),
 * so the cancellation that was alerted never reads as a later one. A stamp
 * that is a bare date is compared by day.
 */
function cancelledAfterAlert(subscription: RefundSubscription, alertedAt: string): boolean {
  if (typeof subscription.canceled_at !== 'number') return false;
  const cancelledMs = subscription.canceled_at * 1000;
  if (alertedAt.length <= 10) return isoDate(new Date(cancelledMs)) > alertedAt;
  const alertedMs = Date.parse(alertedAt);
  return Number.isFinite(alertedMs) ? cancelledMs > alertedMs : false;
}

/**
 * Tells the owner, once per cancellation, that a cancelled subscription is
 * owed the refund after a price increase:
 *
 *   none     never moved to a new price, not ending, or no refund owed
 *   already  the owner was told about this cancellation before (the stamp)
 *   sent     told now, and stamped
 *   failed   could not check or could not send; nothing is stamped, so the
 *            next update of the subscription tries again
 *
 * Never throws: it runs inside the webhook, whose own work must not fail
 * because an alert did.
 */
export async function alertPriceIncreaseRefund(
  stripe: RefundStripe,
  subscription: RefundSubscription,
  deps: { sendOpsEmail?: OpsEmailSender; now?: Date } = {}
): Promise<RefundAlertResult> {
  if (!subscription.metadata?.[PRICE_MIGRATED_KEY] || !isEndingSubscription(subscription)) return 'none';
  const alertedOn = subscription.metadata[PRICE_REFUND_ALERTED_KEY] || null;
  if (alertedOn && !cancelledAfterAlert(subscription, alertedOn)) return 'already';
  const suffix = subscription.id.slice(-6);
  const now = deps.now ?? new Date();
  try {
    const refund = await priceIncreaseRefundOwed(stripe, subscription, now);
    if (!refund) return 'none';

    // Loaded here: lib/email/client.ts builds the Resend client on import
    // and throws without a key.
    const sendOpsEmail = deps.sendOpsEmail ?? (await import('@/lib/ops/alert-email')).sendOpsEmail;
    // Also to the customer-reply inbox: the refund is a promise to the subscriber, and nothing checks OPS_ALERT_EMAIL.
    const sent = await sendOpsEmail({ ...priceIncreaseRefundAlert(subscription.id, refund, alertedOn), alsoTo: configuredReplyAddress() });
    if (!sent.sent) {
      console.error(`[price-change] refund alert for sub …${suffix} not sent: ${sent.reason ?? 'unknown reason'}`);
      return 'failed';
    }

    try {
      // Never earlier than the cancellation it answers, whatever the two clocks say.
      const cancelledMs = typeof subscription.canceled_at === 'number' ? subscription.canceled_at * 1000 : 0;
      const alertedAt = new Date(Math.max(now.getTime(), cancelledMs)).toISOString();
      await stripe.subscriptions.update(subscription.id, { metadata: { [PRICE_REFUND_ALERTED_KEY]: alertedAt } });
    } catch (stampError) {
      // Told, but not stamped: a later update may tell the owner again, which is better than not at all.
      console.error(`[price-change] refund alert for sub …${suffix} sent but not stamped:`, stampError);
    }
    return 'sent';
  } catch (error) {
    console.error(`[price-change] could not check or send the price-increase refund alert for sub …${suffix}:`, error);
    return 'failed';
  }
}
