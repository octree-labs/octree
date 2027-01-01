// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import {
  PRICE_MIGRATED_KEY,
  PRICE_NOTICE_BOUNCED_KEY,
  PRICE_NOTICE_RESEND_ID_KEY,
  PRICE_NOTICE_SENT_KEY,
  PRICE_REMINDER_BOUNCED_KEY,
  PRICE_REMINDER_FOR_KEY,
  PRICE_REMINDER_RESEND_ID_KEY,
  PRICE_REMINDER_SENT_KEY,
  REMINDER_PENDING_ID,
  addDays,
  isInReminderWindow,
} from '@/lib/subscription/price-migration';
import {
  ReminderNotSentError,
  migrationNeedsReport,
  migrationSummary,
  migrationTable,
  redactStripeIds,
  reminderEmailFor,
  runPriceMigration,
  sendReminderWithResend,
  type DeliveryCheck,
  type MigrationStripe,
  type SendReminder,
} from '@/lib/subscription/price-migration-run';
import type { DeliveryState } from '@/lib/email/delivery-status';

const legacyMonthly = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };
const newMonthly = { id: 'price_new_monthly', unit_amount: 2997, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };
const business = { legalName: 'Example Legal Name', postalAddress: '1 Example Street', phone: null };
const replyAddress = { ok: true as const, address: 'founder@replies.example' };
const at = (day: string) => Date.parse(`${day}T10:00:00Z`) / 1000;
const run15 = (day: string) => new Date(`${day}T15:15:00Z`);

/** A subscription renewing on `renewal`, notified on 2026-12-08 unless the metadata says otherwise. */
function sub(id: string, renewal: string, metadata: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return {
    id,
    status: 'active',
    cancel_at_period_end: false,
    customer: { id: `cus_${id}`, email: `${id}@example.com` },
    metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08', [PRICE_NOTICE_RESEND_ID_KEY]: `em_notice_${id}`, ...metadata },
    currency: 'usd',
    current_period_start: at(addDays(renewal, -30)),
    current_period_end: at(renewal),
    items: { data: [{ id: `si_${id}`, price: legacyMonthly }] },
    ...extra,
  } as any;
}

/**
 * A Stripe stand-in that behaves like Stripe where the pass depends on it:
 * metadata merges and '' deletes a key, an item update changes the price.
 */
function fakeStripe(subs: any[]) {
  const update = vi.fn(async (id: string, params: any) => {
    const s = subs.find((x) => x.id === id);
    for (const [key, value] of Object.entries(params.metadata ?? {})) {
      if (value === '') delete s.metadata[key];
      else s.metadata[key] = value;
    }
    if (params.items) s.items.data[0].price = params.items[0].price === newMonthly.id ? newMonthly : { id: params.items[0].price };
    return s;
  });
  const stripe = {
    subscriptions: {
      list: (params: { status?: string; expand?: string[] }) => ({
        async *[Symbol.asyncIterator]() {
          for (const s of subs) if (!params.status || s.status === params.status) yield structuredClone(s);
        },
      }),
      update,
    },
    prices: { list: vi.fn(), create: vi.fn(), retrieve: vi.fn() },
  } as unknown as MigrationStripe;
  return { stripe, update };
}

function fakeMail() {
  const sent: Array<{ to: string; subject: string; key: string }> = [];
  const send: SendReminder = vi.fn(async (to, content, key) => {
    sent.push({ to, subject: content.subject, key });
    return `em_reminder_${sent.length}`;
  });
  return { sent, send };
}

const priceFor = vi.fn(async () => newMonthly.id);
const delivered: DeliveryCheck = async () => 'delivered';

function options(stripe: MigrationStripe, send: SendReminder, day: string, extra: Record<string, unknown> = {}) {
  return { stripe, apply: true, now: run15(day), priceFor, business, replyAddress, sendReminder: send, delivery: delivered, deliveryPauseMs: 0, sendRetryDelaysMs: [0, 0], appUrl: 'https://app.example.com', ...extra };
}

const stamped = (renewal: string, sentAt: string, id = 'em_r') => ({
  [PRICE_REMINDER_SENT_KEY]: sentAt,
  [PRICE_REMINDER_FOR_KEY]: renewal,
  [PRICE_REMINDER_RESEND_ID_KEY]: id,
});

describe('runPriceMigration: the move', () => {
  it('moves nothing before the notice period ends, even when applying', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-06'));
    expect(report.counts.skip).toBe(1);
    expect(report.moved).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('moves a followed-up subscription once the period has passed: new price, no proration, stamped', async () => {
    const subs = [
      sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02')),
      sub('sub_cancel', '2027-01-15', stamped('2027-01-15', '2027-01-02'), { cancel_at_period_end: true }),
    ];
    const { stripe, update } = fakeStripe(subs);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(report.moved).toBe(1);
    expect(report.failed).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', {
      items: [{ id: 'si_sub_1AAAAAAAAAAAAAa', price: 'price_new_monthly' }],
      proration_behavior: 'none',
      metadata: { [PRICE_MIGRATED_KEY]: '2027-01-07' },
    });
    expect(report.rows.find((r) => r.subscriptionId === 'sub_1AAAAAAAAAAAAAa')?.result).toBe('moved');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not move a subscription that has no follow-up for its renewal, when the follow-up step is off', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { steps: { remind: false, move: true } }));
    expect(report.rows[0].reminder.action).toBe('remind');
    expect(report.rows[0].decision).toMatchObject({ action: 'skip', reason: 'no follow-up sent for the 2027-01-15 renewal' });
    expect(update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('is idempotent: a moved subscription is skipped on the next day', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', { ...stamped('2027-01-15', '2027-01-02'), [PRICE_MIGRATED_KEY]: '2027-01-07' })]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-08'));
    expect(update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(report.rows[0].decision.reason).toBe('already moved on 2027-01-07');
  });

  it('a dry run decides both steps but never sends or writes', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15'), sub('sub_1BBBBBBBBBBBBBb', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { apply: false }));
    expect(report.reminderCounts.remind).toBe(1);
    expect(report.rows[0].decision.reason).toContain('sent today');
    expect(report.counts.migrate).toBe(1);
    expect(update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(migrationSummary(report)).toContain('(dry run)');
  });

  it('counts a Stripe failure without stopping the others, and the table shows ids by suffix only', async () => {
    const subs = [
      sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02')),
      sub('sub_1BBBBBBBBBBBBBb', '2027-01-15', stamped('2027-01-15', '2027-01-02')),
    ];
    const { stripe, update } = fakeStripe(subs);
    update.mockRejectedValueOnce(new Error('card_declined: No such subscription: sub_1AAAAAAAAAAAAAa'));
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(report.moved).toBe(1);
    expect(report.failed).toBe(1);
    const table = migrationTable(report);
    expect(table).toContain('failed: card_declined');
    expect(table).not.toContain('sub_1AAAAAAAAAAAAAa');
    expect(table).toContain('sub_…AAAAAa');
    expect(redactStripeIds('No such subscription_item: si_1QxYzAbCdEf; price price_1Uk2 ok')).toBe('No such subscription_item: si_…AbCdEf; price price_1Uk2 ok');
    expect(redactStripeIds('Invalid `to` field: someone.else+x@example.co.uk.')).toBe('Invalid `to` field: [email].');
    expect(table).toContain('sub_1BBBBBBBBBBBBBb'.slice(-6));
  });
});

describe('runPriceMigration: the follow-up', () => {
  it('sends the follow-up, stamps it (pending first, then the id), and moves on the next run, after reading its delivery', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    const { sent, send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(sent).toEqual([{ to: 'sub_1AAAAAAAAAAAAAa@example.com', subject: 'Reminder: your Octree Pro price changes on January 15, 2027', key: 'price-reminder/sub_1AAAAAAAAAAAAAa/2027-01-15' }]);
    expect(update.mock.calls[0]).toEqual(['sub_1AAAAAAAAAAAAAa', { metadata: { [PRICE_REMINDER_SENT_KEY]: '2027-01-07', [PRICE_REMINDER_FOR_KEY]: '2027-01-15', [PRICE_REMINDER_RESEND_ID_KEY]: REMINDER_PENDING_ID } }]);
    expect(update.mock.calls[1]).toEqual(['sub_1AAAAAAAAAAAAAa', { metadata: { [PRICE_REMINDER_RESEND_ID_KEY]: 'em_reminder_1' } }]);
    expect(report.rows[0].reminderResult).toBe('sent');
    expect(report.remindersSent).toBe(1);
    // Not in the same run: a bounce could not have shown yet.
    expect(report.moved).toBe(0);
    expect(report.rows[0].decision).toMatchObject({ action: 'skip', reason: expect.stringContaining('sent today') });
    expect(migrationNeedsReport(report)).toBe(true);

    const delivery = vi.fn(async () => 'delivered' as const);
    const next = await runPriceMigration(options(stripe, send, '2027-01-08', { delivery }));
    expect(delivery).toHaveBeenCalledWith('em_reminder_1');
    expect(next.rows[0].reminderDelivery).toBe('delivered');
    expect(next.moved).toBe(1);
    expect(subs[0].metadata[PRICE_MIGRATED_KEY]).toBe('2027-01-08');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a follow-up that bounces after it was sent stops the move on the next run', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    const { send } = fakeMail();
    await runPriceMigration(options(stripe, send, '2027-01-07'));
    const next = await runPriceMigration(options(stripe, send, '2027-01-08', { delivery: async (id: string | null | undefined) => (String(id).startsWith('em_reminder') ? 'bounced' : 'delivered') }));
    expect(next.rows[0].decision).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('bounced') });
    expect(next.moved).toBe(0);
    expect(update).not.toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', expect.objectContaining({ items: expect.anything() }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a send that ends without an answer leaves the pending stamp: no second follow-up tomorrow, and no move', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    const send: SendReminder = vi.fn(async () => {
      throw new Error('resend down for someone@example.com');
    });
    const report = await runPriceMigration(options(stripe, send, '2027-01-03'));
    expect(send).toHaveBeenCalledTimes(3); // three tries, all with the same idempotency key
    expect(new Set(vi.mocked(send).mock.calls.map((call) => call[2])).size).toBe(1);
    expect(report.rows[0].reminderResult).toBe('failed');
    expect(report.rows[0].reminderError).not.toContain('someone@example.com');
    expect(report.remindersFailed).toBe(1);
    expect(subs[0].metadata[PRICE_REMINDER_RESEND_ID_KEY]).toBe(REMINDER_PENDING_ID);

    const next = fakeMail();
    const tomorrow = await runPriceMigration(options(stripe, next.send, '2027-01-07'));
    expect(next.send).not.toHaveBeenCalled();
    expect(tomorrow.rows[0].reminder.action).toBe('sent');
    expect(tomorrow.rows[0].decision.action).toBe('needs-owner');
    expect(update).not.toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', expect.objectContaining({ items: expect.anything() }));
  });

  it('a send the provider refused outright clears the stamp, and the next run sends it', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
    const { stripe, update } = fakeStripe(subs);
    const refused: SendReminder = vi.fn(async () => {
      throw new ReminderNotSentError('Too many requests for someone@example.com', true);
    });
    const report = await runPriceMigration(options(stripe, refused, '2027-01-07'));
    expect(refused).toHaveBeenCalledTimes(3); // a rate limit is worth the two retries
    expect(report.rows[0].reminderResult).toBe('failed');
    expect(report.rows[0].reminderError).toContain('the next run sends it');
    expect(report.rows[0].reminderError).not.toContain('someone@example.com');
    expect(report.remindersFailed).toBe(1);
    // Nothing went out, so nothing is left on the subscription ...
    expect(subs[0].metadata[PRICE_REMINDER_FOR_KEY]).toBeUndefined();
    expect(subs[0].metadata[PRICE_REMINDER_SENT_KEY]).toBeUndefined();
    expect(subs[0].metadata[PRICE_REMINDER_RESEND_ID_KEY]).toBeUndefined();
    expect(report.rows[0].decision).toMatchObject({ action: 'skip', reason: 'no follow-up sent for the 2027-01-20 renewal' });

    // ... and the next run sends it and, the day after, moves.
    const next = fakeMail();
    const tomorrow = await runPriceMigration(options(stripe, next.send, '2027-01-08'));
    expect(next.sent).toHaveLength(1);
    expect(tomorrow.rows[0].reminderResult).toBe('sent');
    const later = await runPriceMigration(options(stripe, next.send, '2027-01-09'));
    expect(later.moved).toBe(1);
    expect(next.send).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', expect.objectContaining({ items: expect.anything() }));
  });

  it('a refusal that a retry cannot fix (a rejected address) is tried once', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
    const { stripe } = fakeStripe(subs);
    const invalid: SendReminder = vi.fn(async () => {
      throw new ReminderNotSentError('Invalid `to` field', false);
    });
    const report = await runPriceMigration(options(stripe, invalid, '2027-01-03'));
    expect(invalid).toHaveBeenCalledTimes(1);
    expect(report.rows[0].reminderResult).toBe('failed');
    expect(subs[0].metadata[PRICE_REMINDER_FOR_KEY]).toBeUndefined();
  });

  it('without an email key nothing is sent and no stamp is left behind: the next run sends it', async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    try {
      await expect(sendReminderWithResend('someone@example.com', { subject: 's', html: 'h', text: 't' }, 'key')).rejects.toBeInstanceOf(ReminderNotSentError);

      const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
      const { stripe } = fakeStripe(subs);
      const report = await runPriceMigration(options(stripe, sendReminderWithResend, '2027-01-07'));
      expect(report.rows[0].reminderResult).toBe('failed');
      expect(report.rows[0].reminderError).toContain('RESEND_API_KEY is not set');
      expect(report.rows[0].reminderError).toContain('the next run sends it');
      expect(subs[0].metadata[PRICE_REMINDER_FOR_KEY]).toBeUndefined();
      expect(subs[0].metadata[PRICE_REMINDER_RESEND_ID_KEY]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a rate limit followed by a success is a sent follow-up', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
    const { stripe } = fakeStripe(subs);
    const send = vi.fn<SendReminder>(async () => 'em_after_retry');
    send.mockRejectedValueOnce(new ReminderNotSentError('Too many requests', true));
    const report = await runPriceMigration(options(stripe, send, '2027-01-03'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(report.rows[0].reminderResult).toBe('sent');
    expect(subs[0].metadata[PRICE_REMINDER_RESEND_ID_KEY]).toBe('em_after_retry');
  });

  it('one try without an answer is enough to keep the stamp, even when the later tries were refused', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
    const { stripe } = fakeStripe(subs);
    const send = vi.fn<SendReminder>(async () => {
      throw new ReminderNotSentError('Too many requests', true);
    });
    send.mockRejectedValueOnce(new Error('the request never resolved'));
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(send).toHaveBeenCalledTimes(3);
    // The first try may have gone out: not sent again, not moved, the owner checks.
    expect(subs[0].metadata[PRICE_REMINDER_RESEND_ID_KEY]).toBe(REMINDER_PENDING_ID);
    expect(report.rows[0].reminderError).toContain('check Resend');
    expect(report.rows[0].decision.action).toBe('needs-owner');
  });

  it('a refused send whose stamp cannot be cleared says which keys to delete', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20')];
    const { stripe, update } = fakeStripe(subs);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementationOnce(realUpdate).mockRejectedValueOnce(new Error('stripe down'));
    const refused: SendReminder = vi.fn(async () => {
      throw new ReminderNotSentError('Invalid `to` field', false);
    });
    const report = await runPriceMigration(options(stripe, refused, '2027-01-07'));
    expect(report.rows[0].reminderError).toContain('could not be cleared');
    expect(report.rows[0].reminderError).toContain(PRICE_REMINDER_FOR_KEY);
    expect(report.rows[0].decision.action).toBe('needs-owner');
  });

  it('spaces every call to the email provider, reads and sends alike', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-20'), sub('sub_1BBBBBBBBBBBBBb', '2027-01-26')];
    const { stripe } = fakeStripe(subs);
    const calls: number[] = [];
    const delivery: DeliveryCheck = async () => {
      calls.push(Date.now());
      return 'delivered';
    };
    const send: SendReminder = async () => {
      calls.push(Date.now());
      return 'em_paced';
    };
    await runPriceMigration(options(stripe, send, '2027-01-03', { delivery, deliveryPauseMs: 25 }));
    expect(calls).toHaveLength(4); // read, send, read, send
    for (let i = 1; i < calls.length; i += 1) expect(calls[i] - calls[i - 1]).toBeGreaterThanOrEqual(24);
  });

  it('sends nothing when the pending stamp cannot be written', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    update.mockRejectedValueOnce(new Error('stripe down'));
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(send).not.toHaveBeenCalled();
    expect(report.rows[0].reminderResult).toBe('failed');
    expect(report.moved).toBe(0);
  });

  it('a follow-up sent whose id could not be recorded is not sent again and does not move', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementationOnce(realUpdate).mockRejectedValueOnce(new Error('stripe down'));
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(report.rows[0].reminderResult).toBe('sent_unrecorded');
    expect(report.rows[0].decision.action).toBe('needs-owner');
    expect(report.moved).toBe(0);
  });

  it('blocks every follow-up, and so every move, while the business details are missing', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15'), sub('sub_1BBBBBBBBBBBBBb', '2027-01-20')]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { business: null }));
    expect(report.rows.map((r) => r.reminder)).toEqual([
      expect.objectContaining({ action: 'blocked', reason: 'business details not configured' }),
      expect.objectContaining({ action: 'blocked', reason: 'business details not configured' }),
    ]);
    expect(report.counts.migrate).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(report.businessConfigured).toBe(false);
    expect(migrationSummary(report)).toContain('business details not configured');
    expect(migrationNeedsReport(report)).toBe(true);
  });

  it('blocks every follow-up, and so every move, while a reply to it could not be delivered', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15'), sub('sub_1BBBBBBBBBBBBBb', '2027-01-20')]);
    const { send } = fakeMail();
    const problem = 'replies cannot be delivered: replies.example publishes no mail servers (EMAIL_REPLY_TO)';
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { replyAddress: { ok: false, problem } }));
    expect(report.rows.map((r) => r.reminder.action)).toEqual(['blocked', 'blocked']);
    expect(report.rows[0].reminder.reason).toBe(problem);
    expect(report.counts.migrate).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(report.replyProblem).toBe(problem);
    expect(migrationSummary(report)).toContain(`${problem}: no follow-up is sent and nobody is moved`);
    expect(migrationNeedsReport(report)).toBe(true);

    // Once it is fixed, both follow-ups go out, and the report says nothing about replies.
    const next = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(next.remindersSent).toBe(2);
    expect(next.replyProblem).toBeNull();
    expect(migrationSummary(next)).not.toContain('EMAIL_REPLY_TO');
  });

  it('prints the checked reply address as the provider\'s, and tells a December recipient their reply was lost', () => {
    const base = { currentCents: 999, currency: 'usd', newAmountCents: 2997, period: 'month', renewalDate: '2027-01-15', business, replyAddress: 'founder@replies.example', appUrl: 'https://app.example.com' };
    const december = reminderEmailFor({ ...base, noticeDate: '2026-12-08' });
    expect(december.text).toContain('founder@replies.example');
    expect(december.text).toContain('If you replied to that email and did not hear back, your reply did not reach me');
    expect(december.html).toContain('Replies to this email do reach me.');
    // A first notice sent once replies were checked: nothing to apologise for.
    const later = reminderEmailFor({ ...base, renewalDate: '2027-03-15', noticeDate: '2027-02-01' });
    expect(later.text).toContain('founder@replies.example');
    expect(later.text).not.toContain('did not reach me');
  });

  it('reports a subscription without a customer email to the owner and does not move it', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', {}, { customer: 'cus_unexpanded' })]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(report.rows[0].reminder).toMatchObject({ action: 'needs-owner', reason: 'no customer email' });
    expect(report.rows[0].decision.action).toBe('skip');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('runPriceMigration: delivery', () => {
  const states = (notice: DeliveryState, reminder: DeliveryState): DeliveryCheck => async (id) =>
    String(id).startsWith('em_notice') ? notice : reminder;

  it('shows the state of the first notice and of the follow-up in the table', async () => {
    const { stripe } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: states('delivered', 'pending') }));
    expect(report.rows[0]).toMatchObject({ noticeDelivery: 'delivered', reminderDelivery: 'pending' });
    const header = migrationTable(report).split('\n')[0];
    expect(header).toContain('notice');
    expect(header).toContain('follow-up delivery');
  });

  it('a bounced first notice: no follow-up and no move, reported to the owner', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: states('bounced', 'delivered') }));
    expect(send).not.toHaveBeenCalled();
    // One write: the bounce is recorded. No follow-up stamp, no move.
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', { metadata: { [PRICE_NOTICE_BOUNCED_KEY]: 'em_notice_sub_1AAAAAAAAAAAAAa' } });
    expect(report.rows[0].reminder.action).toBe('needs-owner');
    expect(report.rows[0].decision.action).toBe('needs-owner');
    expect(report.bounced).toBe(1);
    expect(migrationNeedsReport(report)).toBe(true);
  });

  it('a bounced follow-up: no move, reported to the owner, and no second follow-up', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: states('delivered', 'bounced') }));
    // One write: the bounce is recorded. No move.
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('sub_1AAAAAAAAAAAAAa', { metadata: { [PRICE_REMINDER_BOUNCED_KEY]: 'em_r' } });
    expect(send).not.toHaveBeenCalled();
    expect(report.rows[0].decision).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('bounced') });
    expect(report.bounced).toBe(1);
  });

  it('unknown and unreadable do not block, but are reported', async () => {
    const { stripe } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: states('unreadable', 'unknown') }));
    expect(report.moved).toBe(1);
    expect(migrationSummary(report)).toContain('delivery not confirmed 1');
  });

  it('a bounced first notice still blocks once the provider no longer holds the email (it keeps 30 days)', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')];
    const { stripe, update } = fakeStripe(subs);
    const { send } = fakeMail();
    await runPriceMigration(options(stripe, send, '2027-01-04', { delivery: states('bounced', 'delivered') }));
    expect(subs[0].metadata[PRICE_NOTICE_BOUNCED_KEY]).toBe('em_notice_sub_1AAAAAAAAAAAAAa');

    // 30 days after the notice the provider answers "no such message".
    update.mockClear();
    const gone = vi.fn(async () => 'unknown' as const);
    const report = await runPriceMigration(options(stripe, send, '2027-01-08', { delivery: gone }));
    expect(gone).not.toHaveBeenCalled();
    expect(report.rows[0].noticeDelivery).toBe('bounced');
    expect(report.rows[0].reminder).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('bounced') });
    expect(report.rows[0].decision.action).toBe('needs-owner');
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(migrationNeedsReport(report)).toBe(true);
  });

  it('a bounced follow-up still blocks the move once the provider no longer holds it', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2026-12-16'))];
    const { stripe } = fakeStripe(subs);
    const { send } = fakeMail();
    await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: states('delivered', 'bounced') }));
    const report = await runPriceMigration(options(stripe, send, '2027-01-15', { delivery: async () => 'unknown' }));
    expect(report.rows[0].reminderDelivery).toBe('bounced');
    expect(report.rows[0].decision).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('bounced') });
    expect(report.moved).toBe(0);
  });

  it('a recorded bounce names one message: a notice sent again starts clean', async () => {
    const subs = [sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', { [PRICE_NOTICE_BOUNCED_KEY]: 'em_notice_old', ...stamped('2027-01-15', '2027-01-02') })];
    const { stripe } = fakeStripe(subs);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07'));
    expect(report.rows[0].noticeDelivery).toBe('delivered');
    expect(report.moved).toBe(1);
  });

  it('a dry run reads a bounce but records nothing', async () => {
    const { stripe, update } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15')]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { apply: false, delivery: states('bounced', 'delivered') }));
    expect(report.rows[0].noticeDelivery).toBe('bounced');
    expect(update).not.toHaveBeenCalled();
  });

  it('a delivery check that throws reads as unknown', async () => {
    const { stripe } = fakeStripe([sub('sub_1AAAAAAAAAAAAAa', '2027-01-15', stamped('2027-01-15', '2027-01-02'))]);
    const { send } = fakeMail();
    const report = await runPriceMigration(options(stripe, send, '2027-01-07', { delivery: async () => { throw new Error('boom'); } }));
    expect(report.rows[0].noticeDelivery).toBe('unknown');
    expect(report.moved).toBe(1);
  });
});

/**
 * A timeline with made-up subscriptions: notified on 2026-12-08 at
 * $9.99/month, renewing on 2027-01-15, -20, -26, -27 and -29.
 * Each day at 15:15 UTC: first any renewal that is due happens (recording
 * the price it billed), then the daily pass runs.
 */
describe('timeline scenarios', () => {
  const RENEWALS = ['2027-01-15', '2027-01-20', '2027-01-26', '2027-01-27', '2027-01-29'];

  async function runDays(firstRun: string, lastRun: string) {
    const subs = RENEWALS.map((renewal, i) => sub(`sub_timeline${i}AAAAAA`, renewal));
    const { stripe } = fakeStripe(subs);
    const { sent, send } = fakeMail();
    const charges: Array<{ id: string; date: string; cents: number }> = [];
    const sentOn: Array<{ id: string; renewal: string; day: string }> = [];
    const movedOn: Record<string, string> = {};
    for (let today = firstRun; today <= lastRun; today = addDays(today, 1)) {
      for (const s of subs) {
        const renewal = new Date(s.current_period_end * 1000).toISOString().slice(0, 10);
        if (renewal <= today) {
          charges.push({ id: s.id, date: renewal, cents: s.items.data[0].price.unit_amount });
          const next = new Date(s.current_period_end * 1000);
          next.setUTCMonth(next.getUTCMonth() + 1);
          s.current_period_start = s.current_period_end;
          s.current_period_end = next.getTime() / 1000;
        }
      }
      const count = sent.length;
      const report = await runPriceMigration(options(stripe, send, today));
      for (const msg of sent.slice(count)) sentOn.push({ id: msg.key.split('/')[1], renewal: msg.key.split('/')[2], day: today });
      for (const row of report.rows) if (row.result === 'moved') movedOn[row.subscriptionId] = today;
    }
    return { subs, sent, charges, sentOn, movedOn };
  }

  /** Each subscription's first charge at the new price had an in-window follow-up for that renewal, and the first notice was 30+ days old. */
  function expectEveryIncreasedChargeCovered(world: Awaited<ReturnType<typeof runDays>>) {
    const firstIncreased = world.subs
      .map((s) => world.charges.find((c) => c.id === s.id && c.cents > 999))
      .filter((c): c is NonNullable<typeof c> => Boolean(c));
    expect(firstIncreased).toHaveLength(world.subs.length);
    for (const charge of firstIncreased) {
      const followUp = world.sentOn.find((m) => m.id === charge.id && m.renewal === charge.date);
      expect(followUp, `${charge.id} charged ${charge.date}`).toBeDefined();
      expect(isInReminderWindow(followUp!.day, charge.date)).toBe(true);
      expect(charge.date >= '2027-01-07').toBe(true);
    }
    const keys = world.sentOn.map((m) => `${m.id}/${m.renewal}`);
    expect(new Set(keys).size).toBe(keys.length); // never two follow-ups for one renewal
  }

  it('daily runs from 2027-01-02 send all five follow-ups on the first run and move all five on 2027-01-07', async () => {
    const world = await runDays('2027-01-02', '2027-02-28');
    expect(world.sentOn.filter((m) => m.day === '2027-01-02').map((m) => m.renewal)).toEqual(RENEWALS);
    expect(world.sentOn).toHaveLength(5);
    expect(Object.values(world.movedOn)).toEqual(Array(5).fill('2027-01-07'));
    // Every January renewal bills the new price.
    expect(world.charges.filter((c) => c.date < '2027-02-01').map((c) => c.cents)).toEqual(Array(5).fill(2997));
    expectEveryIncreasedChargeCovered(world);
  });

  it('a first run on 2027-01-08 defers the earliest renewal by one cycle and handles the other four normally', async () => {
    const world = await runDays('2027-01-08', '2027-02-28');
    const earliest = world.subs[0].id;
    // The four later renewals: follow-up on the first run, move on the next one (after the delivery check).
    expect(world.sentOn.filter((m) => m.day === '2027-01-08').map((m) => m.renewal)).toEqual(RENEWALS.slice(1));
    for (const s of world.subs.slice(1)) expect(world.movedOn[s.id]).toBe('2027-01-09');
    // All four renewals bill the new price.
    for (const s of world.subs.slice(1)) expect(world.charges.find((c) => c.id === s.id && c.date < '2027-02-01')?.cents).toBe(2997);
    // The earliest: its 2027-01-15 renewal bills the old price ...
    expect(world.charges.find((c) => c.id === earliest && c.date === '2027-01-15')?.cents).toBe(999);
    // ... then the 2027-02-15 renewal gets its own follow-up as its window opens, and the move.
    expect(world.sentOn.filter((m) => m.id === earliest)).toEqual([{ id: earliest, renewal: '2027-02-15', day: '2027-01-16' }]);
    expect(world.movedOn[earliest]).toBe('2027-01-17');
    expect(world.charges.find((c) => c.id === earliest && c.date === '2027-02-15')?.cents).toBe(2997);
    expectEveryIncreasedChargeCovered(world);
  });
});
