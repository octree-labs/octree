import type Stripe from 'stripe';

import { PRICE_INCREASE_REFUND_DAYS } from '@/data/constants';
import { formatUsd } from '@/lib/regional-pricing';
import { PRICE_MIGRATED_KEY } from '@/lib/subscription/price-migration';

/**
 * The refund promised after a price increase (Refund Policy, "Price
 * increases"): a subscriber moved to a higher price who cancels within
 * PRICE_INCREASE_REFUND_DAYS of the first charge at that price gets the
 * unused part of that period back, pro rata.
 *
 * Nothing here moves money. The Stripe webhook uses it to tell the owner
 * (ops email) what to refund by hand in Stripe, whichever way the
 * subscription was cancelled, and POST /api/cancel-subscription to tell the
 * subscriber that the refund is coming
 * (lib/subscription/price-increase-refund-alert.ts).
 */

export { PRICE_INCREASE_REFUND_DAYS };
const DAY_SECONDS = 24 * 60 * 60;
/**
 * "Within 14 days of the charge" is read in calendar days: a cancellation
 * counts through the end of the fourteenth day after the day of the charge,
 * in the subscriber's own time zone, which the app does not know. One more
 * day of seconds covers that day's end in every zone, so the window never
 * closes on someone who is still inside it where they live.
 */
const REFUND_WINDOW_SECONDS = (PRICE_INCREASE_REFUND_DAYS + 1) * DAY_SECONDS;

export type RefundInvoice = Pick<Stripe.Invoice, 'id' | 'amount_paid' | 'currency' | 'created'> &
  Partial<Pick<Stripe.Invoice, 'billing_reason' | 'status'>> & {
    status_transitions?: { paid_at?: number | null } | null;
    lines?: { data?: Array<{ period?: { start?: number | null; end?: number | null } | null }> | null } | null;
  };

export interface PriceIncreaseRefund {
  /** Unix seconds the first charge at the increased price was paid. */
  chargedAt: number;
  amountCents: number;
  currency: string;
  periodStart: number;
  periodEnd: number;
  /** Whole days left in that period at the moment of cancelling. */
  unusedDays: number;
  periodDays: number;
  /** unusedDays / periodDays x amount paid, rounded to cents. */
  refundCents: number;
}

/**
 * The refund owed when a subscription is cancelled at `now`, or null:
 * never moved, no paid renewal at the new price yet, or cancelled after the
 * fourteenth day following that charge (REFUND_WINDOW_SECONDS). `invoices` are the subscription's
 * paid invoices, any order; `fallbackPeriod` (unix seconds) is used when the
 * invoice line carries no period.
 */
export function priceIncreaseRefund(input: {
  metadata: Record<string, string> | null | undefined;
  invoices: RefundInvoice[];
  now: Date;
  fallbackPeriod?: { start: number | null; end: number | null };
}): PriceIncreaseRefund | null {
  const migratedAt = input.metadata?.[PRICE_MIGRATED_KEY];
  const migratedMs = migratedAt ? Date.parse(`${migratedAt.slice(0, 10)}T00:00:00Z`) : NaN;
  if (!Number.isFinite(migratedMs)) return null;
  const migratedSeconds = migratedMs / 1000;
  const paidAt = (invoice: RefundInvoice) => invoice.status_transitions?.paid_at ?? invoice.created;

  // The move is billed at the next renewal (no proration), so the first
  // paid renewal invoice on or after the move is the first charge at the new price.
  const first = input.invoices
    .filter(
      (invoice) =>
        (invoice.status ?? 'paid') === 'paid' &&
        invoice.amount_paid > 0 &&
        (invoice.billing_reason ?? 'subscription_cycle') === 'subscription_cycle' &&
        paidAt(invoice) >= migratedSeconds
    )
    .sort((a, b) => paidAt(a) - paidAt(b))[0];
  if (!first) return null;

  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  const chargedAt = paidAt(first);
  if (nowSeconds - chargedAt >= REFUND_WINDOW_SECONDS) return null;

  const line = first.lines?.data?.find((l) => l?.period?.start && l?.period?.end)?.period;
  const periodStart = line?.start ?? input.fallbackPeriod?.start ?? null;
  const periodEnd = line?.end ?? input.fallbackPeriod?.end ?? null;
  if (!periodStart || !periodEnd || periodEnd <= periodStart) return null;

  const periodDays = Math.max(1, Math.round((periodEnd - periodStart) / DAY_SECONDS));
  const unusedDays = Math.min(periodDays, Math.max(0, Math.floor((periodEnd - nowSeconds) / DAY_SECONDS)));
  const refundCents = Math.round((first.amount_paid * unusedDays) / periodDays);
  return {
    chargedAt,
    amountCents: first.amount_paid,
    currency: first.currency,
    periodStart,
    periodEnd,
    unusedDays,
    periodDays,
    refundCents,
  };
}

function formatMoney(cents: number, currency: string): string {
  return currency.toLowerCase() === 'usd' ? formatUsd(cents) : `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

/**
 * The owner's alert: ids by their last six characters, no email address.
 * `earlierAlertOn` (ISO date) is set when the owner was already told about
 * an earlier cancellation of the same subscription, which was then set to
 * renew again and has now been cancelled once more.
 */
export function priceIncreaseRefundAlert(
  subscriptionId: string,
  refund: PriceIncreaseRefund,
  earlierAlertOn?: string | null
): { subject: string; html: string } {
  const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const suffix = subscriptionId.slice(-6);
  const amount = formatMoney(refund.refundCents, refund.currency);
  return {
    subject: `Octree refund due: ${amount} to sub …${suffix} (cancelled within ${PRICE_INCREASE_REFUND_DAYS} days of a price increase)`,
    html: [
      `<p>A subscriber moved to the new price cancelled within ${PRICE_INCREASE_REFUND_DAYS} days of the first charge at it. The Refund Policy promises the unused part of that period back. Issue it by hand in Stripe, within 5 business days: open the subscription, open that payment, and refund ${amount} of it.</p>`,
      '<p>A subscriber who cancelled in the app was told they keep Pro until the period ends, so leave the subscription to end by itself. If you already refunded this while cancelling the subscription in Stripe, there is nothing more to do.</p>',
      ...(earlierAlertOn
        ? [
            `<p>You were told about an earlier cancellation of this subscription on ${earlierAlertOn.slice(0, 10)}. It was set to renew again after that and has now been cancelled again, and the subscriber was told again that a refund is coming. Check that payment in Stripe first: if you refunded it then, nothing more is due.</p>`,
          ]
        : []),
      '<ul>',
      `<li>Subscription: …${suffix}</li>`,
      `<li>Charge: ${formatMoney(refund.amountCents, refund.currency)} on ${day(refund.chargedAt)}</li>`,
      `<li>Period: ${day(refund.periodStart)} to ${day(refund.periodEnd)} (${refund.periodDays} days)</li>`,
      `<li>Unused: ${refund.unusedDays} whole days</li>`,
      `<li>Refund: ${amount} (${refund.unusedDays}/${refund.periodDays} of ${formatMoney(refund.amountCents, refund.currency)})</li>`,
      '</ul>',
    ].join('\n'),
  };
}
