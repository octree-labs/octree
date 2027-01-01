// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  PRICE_REFUND_ALERTED_KEY,
  alertPriceIncreaseRefund,
  isEndingSubscription,
  priceIncreaseRefundOwed,
  type OpsEmailSender,
  type RefundStripe,
} from '@/lib/subscription/price-increase-refund-alert';

const at = (iso: string) => Date.parse(iso) / 1000;

/** Moved on 2027-01-07, first charged $29.97 on 2027-01-15 for the month to 2027-02-15. */
const increasedInvoice = {
  id: 'in_new',
  status: 'paid',
  billing_reason: 'subscription_cycle',
  amount_paid: 2997,
  currency: 'usd',
  created: at('2027-01-15T09:00:00Z'),
  status_transitions: { paid_at: at('2027-01-15T10:00:00Z') },
  lines: { data: [{ period: { start: at('2027-01-15T10:00:00Z'), end: at('2027-02-15T10:00:00Z') } }] },
};
const oldInvoice = { ...increasedInvoice, id: 'in_old', amount_paid: 999, created: at('2026-12-15T09:00:00Z'), status_transitions: { paid_at: at('2026-12-15T10:00:00Z') } };

function moved(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_1ABCDEFGHIJK9x8y7z',
    status: 'active',
    cancel_at_period_end: true,
    cancel_at: null,
    canceled_at: at('2027-01-20T12:00:00Z'),
    metadata: { user_id: 'user-1', octree_price_migrated_at: '2027-01-07' },
    current_period_start: at('2027-01-15T10:00:00Z'),
    current_period_end: at('2027-02-15T10:00:00Z'),
    items: { data: [] },
    ...overrides,
  } as any;
}

function fakes(invoices: unknown[] = [increasedInvoice, oldInvoice]) {
  const list = vi.fn(async () => ({ data: invoices }));
  const update = vi.fn(async () => ({}));
  const stripe: RefundStripe = { invoices: { list }, subscriptions: { update } };
  const sendOpsEmail = vi.fn<OpsEmailSender>(async () => ({ sent: true }));
  return { stripe, list, update, sendOpsEmail };
}

describe('alertPriceIncreaseRefund', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The webhook is delivered some time after the subscriber cancelled.
  const now = new Date('2027-01-20T12:00:05Z');

  it('tells the owner the pro-rata amount, once, and stamps the subscription', async () => {
    const { stripe, list, update, sendOpsEmail } = fakes();
    await expect(alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now })).resolves.toBe('sent');

    expect(list).toHaveBeenCalledWith({ subscription: 'sub_1ABCDEFGHIJK9x8y7z', status: 'paid', limit: 10 });
    expect(sendOpsEmail).toHaveBeenCalledTimes(1);
    const { subject, html } = sendOpsEmail.mock.calls[0][0];
    // 25 whole days left of 31, of $29.97: $24.17.
    expect(subject).toContain('$24.17');
    expect(subject).toContain('9x8y7z');
    expect(html).toContain('$29.97 on 2027-01-15');
    expect(html).toContain('25/31');
    expect(html).toContain('refund $24.17 of it');
    expect(html).toContain('keep Pro until the period ends');
    expect(`${subject}${html}`).not.toContain('sub_1ABCDEFGHIJK9x8y7z');
    // Stamped with the moment the owner was told, which is after the cancellation it answers.
    expect(update).toHaveBeenCalledWith('sub_1ABCDEFGHIJK9x8y7z', { metadata: { [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T12:00:05.000Z' } });
  });

  it('does not tell the owner twice: the stamp it wrote comes back on the next update', async () => {
    const { stripe, list, update, sendOpsEmail } = fakes();
    const stamped = moved({ metadata: { octree_price_migrated_at: '2027-01-07', [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T12:00:05.000Z' } });
    await expect(alertPriceIncreaseRefund(stripe, stamped, { sendOpsEmail, now })).resolves.toBe('already');
    // Also when the subscription finally ends: Stripe keeps the moment of the request in canceled_at.
    await expect(alertPriceIncreaseRefund(stripe, { ...stamped, status: 'canceled' }, { sendOpsEmail, now: new Date('2027-02-15T10:00:03Z') })).resolves.toBe('already');
    expect(list).not.toHaveBeenCalled();
    expect(sendOpsEmail).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('tells the owner again when the subscription is cancelled a second time on the same day', async () => {
    // Cancelled at 12:00 (owner told at 12:00:05), set to renew again, cancelled again at 18:30.
    const { stripe, update, sendOpsEmail } = fakes();
    const again = moved({
      canceled_at: at('2027-01-20T18:30:00Z'),
      metadata: { octree_price_migrated_at: '2027-01-07', [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T12:00:05.000Z' },
    });
    await expect(alertPriceIncreaseRefund(stripe, again, { sendOpsEmail, now: new Date('2027-01-20T18:30:04Z') })).resolves.toBe('sent');
    expect(sendOpsEmail.mock.calls[0][0].html).toContain('earlier cancellation of this subscription on 2027-01-20');
    expect(update).toHaveBeenCalledWith('sub_1ABCDEFGHIJK9x8y7z', { metadata: { [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T18:30:04.000Z' } });
  });

  it('never stamps earlier than the cancellation it answers, so a slow clock cannot cause a second alert', async () => {
    // This server's clock reads two seconds before Stripe's cancellation time.
    const { stripe, update, sendOpsEmail } = fakes();
    const slow = new Date('2027-01-20T11:59:58Z');
    await expect(alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now: slow })).resolves.toBe('sent');
    expect(update).toHaveBeenCalledWith('sub_1ABCDEFGHIJK9x8y7z', { metadata: { [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T12:00:00.000Z' } });
    const stamped = moved({ metadata: { octree_price_migrated_at: '2027-01-07', [PRICE_REFUND_ALERTED_KEY]: '2027-01-20T12:00:00.000Z' } });
    await expect(alertPriceIncreaseRefund(stripe, stamped, { sendOpsEmail, now: slow })).resolves.toBe('already');
    expect(sendOpsEmail).toHaveBeenCalledTimes(1);
  });

  it('copies the alert to the customer-reply inbox when one is configured', async () => {
    const before = process.env.EMAIL_REPLY_TO;
    process.env.EMAIL_REPLY_TO = ' replies@inbox.example ';
    try {
      const { stripe, sendOpsEmail } = fakes();
      await alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now });
      expect(sendOpsEmail.mock.calls[0][0].alsoTo).toBe('replies@inbox.example');
    } finally {
      if (before === undefined) delete process.env.EMAIL_REPLY_TO;
      else process.env.EMAIL_REPLY_TO = before;
    }
    const { stripe, sendOpsEmail } = fakes();
    await alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now });
    expect(sendOpsEmail.mock.calls[0][0].alsoTo ?? null).toBeNull();
  });

  it('reads an older stamp, a bare date, by day: cancelled again on a later day means told again', async () => {
    // Cancelled on 2027-01-20 (owner told, stamped), renewal turned back on, cancelled again on 2027-01-25.
    const { stripe, update, sendOpsEmail } = fakes();
    const again = moved({
      canceled_at: at('2027-01-25T12:00:00Z'),
      metadata: { octree_price_migrated_at: '2027-01-07', [PRICE_REFUND_ALERTED_KEY]: '2027-01-20' },
    });
    const later = new Date('2027-01-25T12:00:05Z');
    await expect(alertPriceIncreaseRefund(stripe, again, { sendOpsEmail, now: later })).resolves.toBe('sent');
    const { subject, html } = sendOpsEmail.mock.calls[0][0];
    // 20 whole days left of 31, of $29.97.
    expect(subject).toContain('$19.34');
    expect(html).toContain('earlier cancellation of this subscription on 2027-01-20');
    expect(update).toHaveBeenCalledWith('sub_1ABCDEFGHIJK9x8y7z', { metadata: { [PRICE_REFUND_ALERTED_KEY]: '2027-01-25T12:00:05.000Z' } });

    // The stamp it wrote now covers this cancellation.
    const stamped = moved({
      canceled_at: at('2027-01-25T12:00:00Z'),
      metadata: { octree_price_migrated_at: '2027-01-07', [PRICE_REFUND_ALERTED_KEY]: '2027-01-25' },
    });
    await expect(alertPriceIncreaseRefund(stripe, stamped, { sendOpsEmail, now: later })).resolves.toBe('already');
    expect(sendOpsEmail).toHaveBeenCalledTimes(1);
  });

  it('a first alert does not mention an earlier one', async () => {
    const { stripe, sendOpsEmail } = fakes();
    await alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now });
    expect(sendOpsEmail.mock.calls[0][0].html).not.toContain('earlier cancellation');
  });

  it('covers every way of cancelling: at period end, on a date, and cancelled outright', async () => {
    for (const shape of [
      { cancel_at_period_end: true },
      { cancel_at_period_end: false, cancel_at: at('2027-02-01T00:00:00Z') },
      { cancel_at_period_end: false, status: 'canceled' },
    ]) {
      const { stripe, sendOpsEmail } = fakes();
      expect(isEndingSubscription(moved(shape))).toBe(true);
      await expect(alertPriceIncreaseRefund(stripe, moved(shape), { sendOpsEmail, now })).resolves.toBe('sent');
    }
  });

  it('does nothing for a subscription that is not ending, or was never moved to a new price', async () => {
    const { stripe, list, sendOpsEmail } = fakes();
    const renewing = moved({ cancel_at_period_end: false, canceled_at: null });
    expect(isEndingSubscription(renewing)).toBe(false);
    await expect(alertPriceIncreaseRefund(stripe, renewing, { sendOpsEmail, now })).resolves.toBe('none');
    await expect(alertPriceIncreaseRefund(stripe, moved({ metadata: { user_id: 'user-1' } }), { sendOpsEmail, now })).resolves.toBe('none');
    expect(list).not.toHaveBeenCalled();
    expect(sendOpsEmail).not.toHaveBeenCalled();
  });

  it('judges the 14 days at the moment of cancelling, not when the webhook arrives', async () => {
    // Cancelled on day 5; the event is redelivered three weeks later.
    const late = new Date('2027-02-10T00:00:00Z');
    const first = fakes();
    await expect(alertPriceIncreaseRefund(first.stripe, moved(), { sendOpsEmail: first.sendOpsEmail, now: late })).resolves.toBe('sent');
    expect(first.sendOpsEmail.mock.calls[0][0].subject).toContain('$24.17');

    // Cancelled late on the fourteenth day after the charge (charged January 15 at 10:00): still owed.
    const lastDay = fakes();
    const day14 = moved({ canceled_at: at('2027-01-29T22:00:00Z') });
    await expect(alertPriceIncreaseRefund(lastDay.stripe, day14, { sendOpsEmail: lastDay.sendOpsEmail, now: late })).resolves.toBe('sent');

    // Cancelled once that day has ended everywhere: nothing is owed, however soon the event arrives.
    const second = fakes();
    const tooLate = moved({ canceled_at: at('2027-01-30T10:00:00Z') });
    await expect(alertPriceIncreaseRefund(second.stripe, tooLate, { sendOpsEmail: second.sendOpsEmail, now })).resolves.toBe('none');
    expect(second.sendOpsEmail).not.toHaveBeenCalled();
    expect(second.update).not.toHaveBeenCalled();
  });

  it('owes nothing before the first charge at the new price', async () => {
    const { stripe, sendOpsEmail, update } = fakes([oldInvoice]);
    const early = moved({ canceled_at: at('2027-01-10T12:00:00Z') });
    await expect(alertPriceIncreaseRefund(stripe, early, { sendOpsEmail, now })).resolves.toBe('none');
    expect(sendOpsEmail).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('an alert that is not sent is not stamped, so the next update tries again', async () => {
    const { stripe, update } = fakes();
    const unsent = vi.fn<OpsEmailSender>(async () => ({ sent: false, reason: 'OPS_ALERT_EMAIL is not set' }));
    await expect(alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail: unsent, now })).resolves.toBe('failed');
    expect(update).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OPS_ALERT_EMAIL is not set'));
  });

  it('never throws: a Stripe or email failure is logged and answered as failed', async () => {
    const down = fakes();
    down.list.mockRejectedValue(new Error('stripe down'));
    await expect(alertPriceIncreaseRefund(down.stripe, moved(), { sendOpsEmail: down.sendOpsEmail, now })).resolves.toBe('failed');

    const mail = fakes();
    const throwing = vi.fn<OpsEmailSender>(async () => {
      throw new Error('resend down');
    });
    await expect(alertPriceIncreaseRefund(mail.stripe, moved(), { sendOpsEmail: throwing, now })).resolves.toBe('failed');
    expect(mail.update).not.toHaveBeenCalled();
  });

  it('an alert that was sent but could not be stamped still counts as sent', async () => {
    const { stripe, update, sendOpsEmail } = fakes();
    update.mockRejectedValue(new Error('stripe down'));
    await expect(alertPriceIncreaseRefund(stripe, moved(), { sendOpsEmail, now })).resolves.toBe('sent');
    expect(sendOpsEmail).toHaveBeenCalledTimes(1);
  });
});

describe('priceIncreaseRefundOwed', () => {
  it('uses now when Stripe recorded no cancellation moment', async () => {
    const { stripe } = fakes();
    const owed = await priceIncreaseRefundOwed(stripe, moved({ canceled_at: null }), new Date('2027-01-20T12:00:00Z'));
    expect(owed).toMatchObject({ refundCents: 2417, unusedDays: 25, periodDays: 31 });
  });

  it('never looks up invoices for a subscription that was not moved', async () => {
    const { stripe, list } = fakes();
    await expect(priceIncreaseRefundOwed(stripe, moved({ metadata: {} }))).resolves.toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});
