import { describe, it, expect } from 'vitest';

import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import {
  PRICE_CHANGE_ACK_KEY,
  PRICE_MIGRATED_KEY,
  PRICE_NOTICE_SENT_KEY,
  PRICE_REMINDER_FOR_KEY,
  PRICE_REMINDER_RESEND_ID_KEY,
  PRICE_REMINDER_SENT_KEY,
  REMINDER_PENDING_ID,
  addDays,
  billingDay,
  businessDaysBetween,
  isBusinessDay,
  isInReminderWindow,
  migrateDecision,
  reminderDecision,
  reminderWindow,
  renewalDate,
  type SubscriptionLike,
} from '@/lib/subscription/price-migration';

const legacyMonthly = { id: STRIPE_PRICE_IDS.proAnnual, unit_amount: 999, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } as any;
const at = (day: string) => Date.parse(`${day}T10:00:00Z`) / 1000;
const day = (d: string) => new Date(`${d}T15:15:00Z`);

function sub(renewal: string | null, metadata: Record<string, string> = {}, overrides: Partial<SubscriptionLike> = {}): SubscriptionLike {
  return {
    id: 'sub_1',
    status: 'active',
    cancel_at_period_end: false,
    metadata: { [PRICE_NOTICE_SENT_KEY]: '2026-12-08', ...metadata },
    ...(renewal ? { current_period_end: at(renewal) } : {}),
    items: { data: [{ id: 'si_1', price: legacyMonthly }] },
    ...overrides,
  };
}

const reminderFor = (renewal: string, sentAt: string, id = 'em_1') => ({
  [PRICE_REMINDER_SENT_KEY]: sentAt,
  [PRICE_REMINDER_FOR_KEY]: renewal,
  [PRICE_REMINDER_RESEND_ID_KEY]: id,
});

const configured = { businessConfigured: true, replyProblem: null };

describe('business-day arithmetic', () => {
  it('knows the weekend', () => {
    expect(isBusinessDay('2027-01-08')).toBe(true); // Friday
    expect(isBusinessDay('2027-01-09')).toBe(false); // Saturday
    expect(isBusinessDay('2027-01-10')).toBe(false); // Sunday
    expect(isBusinessDay('2027-01-11')).toBe(true); // Monday
  });

  it('counts business days d with from <= d < to', () => {
    expect(businessDaysBetween('2027-01-07', '2027-01-15')).toBe(6); // Thu 7, Fri 8, Mon 11 .. Thu 14
    expect(businessDaysBetween('2027-01-08', '2027-01-15')).toBe(5);
    expect(businessDaysBetween('2027-01-09', '2027-01-15')).toBe(4); // from a Saturday
    expect(businessDaysBetween('2027-01-15', '2027-01-15')).toBe(0);
    expect(businessDaysBetween('2027-01-14', '2027-01-15')).toBe(1);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-15', -30)).toBe('2026-12-16');
  });

  it('the window for a Friday 2027-01-15 renewal runs from 2026-12-16 to Thursday 2027-01-07', () => {
    expect(reminderWindow('2027-01-15')).toEqual({ opens: '2026-12-16', closes: '2027-01-07' });
    expect(isInReminderWindow('2027-01-07', '2027-01-15')).toBe(true);
    expect(isInReminderWindow('2027-01-08', '2027-01-15')).toBe(false);
    expect(isInReminderWindow('2026-12-16', '2027-01-15')).toBe(true);
    expect(isInReminderWindow('2026-12-15', '2027-01-15')).toBe(false);
  });

  it('the last day of every window leaves at least six business days, and the next day does not', () => {
    for (let renewal = '2027-01-01'; renewal < '2027-03-01'; renewal = addDays(renewal, 1)) {
      const { opens, closes } = reminderWindow(renewal);
      expect(businessDaysBetween(closes, renewal)).toBeGreaterThanOrEqual(6);
      expect(businessDaysBetween(addDays(closes, 1), renewal)).toBeLessThan(6);
      expect(opens).toBe(addDays(renewal, -30));
    }
  });

  it('reads the renewal date from the subscription, or from the item on newer API versions', () => {
    expect(renewalDate(sub('2027-01-15'))).toBe('2027-01-15');
    const itemShape = sub(null);
    itemShape.items.data[0] = { ...itemShape.items.data[0], current_period_start: at('2026-12-15'), current_period_end: at('2027-01-15') };
    expect(renewalDate(itemShape)).toBe('2027-01-15');
    expect(renewalDate(sub(null))).toBeNull();
  });
});

describe('dates are read in the billing time zone (Eastern)', () => {
  const atMoment = (iso: string) => Date.parse(iso) / 1000;

  it('an evening renewal in North America is named by its local day, not the UTC day after', () => {
    // 8:15 pm Eastern on January 15 is already January 16 in UTC.
    expect(billingDay(new Date('2027-01-16T01:15:00Z'))).toBe('2027-01-15');
    expect(renewalDate(sub(null, {}, { current_period_end: atMoment('2027-01-16T01:15:00Z') }))).toBe('2027-01-15');
    // In summer the zone is four hours behind UTC, not five.
    expect(billingDay(new Date('2027-07-16T03:30:00Z'))).toBe('2027-07-15');
    expect(billingDay(new Date('2027-07-16T04:30:00Z'))).toBe('2027-07-16');
    expect(billingDay(new Date('2027-01-15T15:15:00Z'))).toBe('2027-01-15');
  });

  it('the window follows the local day: that renewal is followed up by January 7, not January 8', () => {
    const evening = sub(null, {}, { current_period_end: atMoment('2027-01-16T01:15:00Z') });
    expect(reminderDecision(evening, day('2027-01-07'), configured)).toMatchObject({ action: 'remind', renewalDate: '2027-01-15' });
    expect(reminderDecision(evening, day('2027-01-08'), configured)).toMatchObject({ action: 'too-late' });
  });

  it('today is the local day too: a run late in the Eastern evening still belongs to that day', () => {
    // 9 pm Eastern on January 7 (02:00 UTC on the 8th): the last day of the window, not the day after.
    expect(reminderDecision(sub('2027-01-15'), new Date('2027-01-08T02:00:00Z'), configured).action).toBe('remind');
    // And a follow-up stamped that local day does not move until the next local day.
    const stamped = sub('2027-01-15', reminderFor('2027-01-15', '2027-01-07'));
    expect(migrateDecision(stamped, new Date('2027-01-08T02:00:00Z'))).toMatchObject({ action: 'skip', reason: expect.stringContaining('sent today') });
    expect(migrateDecision(stamped, new Date('2027-01-08T15:15:00Z')).action).toBe('migrate');
  });
});

describe('a first notice covers renewals from 30 to 90 days after it', () => {
  // Notified on 2026-12-08: covers renewals from 2027-01-07 to 2027-03-08.
  it('the last covered day is followed up and moved as usual', () => {
    expect(reminderDecision(sub('2027-03-08'), day('2027-02-20'), configured)).toMatchObject({ action: 'remind', renewalDate: '2027-03-08' });
    expect(migrateDecision(sub('2027-03-08', reminderFor('2027-03-08', '2027-02-20')), day('2027-02-21')).action).toBe('migrate');
  });

  it('a renewal after that needs a new notice: no follow-up, no move, and the owner is told how', () => {
    const late = sub('2027-03-09');
    expect(reminderDecision(late, day('2027-02-20'), configured)).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('more than 90 days') });
    const decision = migrateDecision(sub('2027-03-09', reminderFor('2027-03-09', '2027-02-20')), day('2027-02-21'));
    expect(decision).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('send a new notice first') });
    expect(decision.reason).toContain(PRICE_NOTICE_SENT_KEY);
  });

  it('a renewal too far off for a new notice to cover it (an annual plan) is left alone until one would', () => {
    // Renews on 2027-09-01: a new notice covers it from 2027-06-03 (90 days before).
    const annual = sub('2027-09-01');
    for (const today of ['2027-01-02', '2027-06-02']) {
      expect(reminderDecision(annual, day(today), configured)).toMatchObject({ action: 'none', reason: expect.stringContaining('a new notice is due from 2027-06-03') });
      expect(migrateDecision(annual, day(today))).toMatchObject({ action: 'skip', reason: expect.stringContaining('a new notice is due from 2027-06-03') });
    }
    expect(reminderDecision(annual, day('2027-06-03'), configured)).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('send a new notice first') });
    expect(migrateDecision(annual, day('2027-06-03'))).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('send a new notice first') });
  });
});

describe('reminderDecision', () => {
  it('does nothing for a renewal before the notice period ends (it bills the old price)', () => {
    expect(reminderDecision(sub('2027-01-06'), day('2027-01-02'), configured)).toMatchObject({ action: 'none', reason: expect.stringContaining('before 2027-01-07') });
  });

  it('waits until the window opens', () => {
    expect(reminderDecision(sub('2027-02-15'), day('2027-01-02'), configured)).toMatchObject({ action: 'wait', reason: expect.stringContaining('2027-01-16'), renewalDate: '2027-02-15' });
  });

  it('sends inside the window, on its first and last day', () => {
    expect(reminderDecision(sub('2027-01-15'), day('2026-12-16'), configured)).toMatchObject({ action: 'remind', renewalDate: '2027-01-15' });
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-07'), configured)).toMatchObject({ action: 'remind' });
  });

  it('is too late after the window closes: that renewal is deferred', () => {
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-08'), configured)).toMatchObject({ action: 'too-late', reason: expect.stringContaining('bills the old price') });
  });

  it('never sends twice for the same renewal, even when the first one is still pending', () => {
    expect(reminderDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02')), day('2027-01-03'), configured)).toMatchObject({ action: 'sent' });
    expect(reminderDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02', REMINDER_PENDING_ID)), day('2027-01-03'), configured).action).toBe('sent');
  });

  it('sends a new one when the renewal date has moved since the last follow-up', () => {
    const moved = sub('2027-02-15', reminderFor('2027-01-15', '2027-01-02'));
    expect(reminderDecision(moved, day('2027-01-20'), configured)).toMatchObject({ action: 'remind', renewalDate: '2027-02-15' });
  });

  it('is blocked when the business details are not configured', () => {
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-02'), { businessConfigured: false, replyProblem: null })).toMatchObject({ action: 'blocked', reason: 'business details not configured' });
  });

  it('is blocked while a reply to the email would not reach the provider, and names every blocker', () => {
    const lost = 'replies cannot be delivered: example.com publishes no mail servers (EMAIL_REPLY_TO)';
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-02'), { businessConfigured: true, replyProblem: lost })).toMatchObject({ action: 'blocked', reason: lost });
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-02'), { businessConfigured: false, replyProblem: lost })).toMatchObject({
      action: 'blocked',
      reason: `business details not configured; ${lost}`,
    });
    // Outside the window nothing is due, so nothing is blocked.
    expect(reminderDecision(sub('2027-02-20'), day('2027-01-02'), { businessConfigured: true, replyProblem: lost })).toMatchObject({ action: 'wait' });
  });

  it('never follows up a bounced first notice', () => {
    expect(reminderDecision(sub('2027-01-15'), day('2027-01-02'), { ...configured, delivery: { notice: 'bounced' } })).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('bounced') });
  });

  it('does not block on an unknown or unreadable delivery', () => {
    for (const notice of ['unknown', 'unreadable', 'pending', 'delivered'] as const) {
      expect(reminderDecision(sub('2027-01-15'), day('2027-01-02'), { ...configured, delivery: { notice } }).action).toBe('remind');
    }
  });

  it('skips what the common rules skip, trials, paused collection, and subscriptions without a renewal date', () => {
    expect(reminderDecision(sub('2027-01-15', {}, { cancel_at_period_end: true }), day('2027-01-02'), configured).action).toBe('none');
    expect(reminderDecision(sub('2027-01-15', { [PRICE_MIGRATED_KEY]: '2027-01-07' }), day('2027-01-02'), configured).action).toBe('none');
    expect(reminderDecision(sub('2027-01-15', { [PRICE_CHANGE_ACK_KEY]: 'x' }), day('2027-01-02'), configured).action).toBe('none');
    expect(reminderDecision(sub('2027-01-15', {}, { status: 'trialing' }), day('2027-01-02'), configured).action).toBe('none');
    expect(reminderDecision(sub('2027-01-15', {}, { pause_collection: { behavior: 'void' } as any }), day('2027-01-02'), configured).action).toBe('none');
    expect(reminderDecision(sub('2027-01-15', { [PRICE_NOTICE_SENT_KEY]: '' }), day('2027-01-02'), configured).action).toBe('needs-owner');
    expect(reminderDecision(sub(null), day('2027-01-02'), configured)).toMatchObject({ action: 'needs-owner', reason: 'no renewal date on the subscription' });
  });
});

describe('migrateDecision requires an in-window follow-up for the next renewal', () => {
  const now = day('2027-01-07');

  it('moves with an in-window follow-up for the renewal', () => {
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02')), now)).toMatchObject({ action: 'migrate', reason: expect.stringContaining('2027-01-15') });
  });

  it('does not move without a follow-up, and says what is missing', () => {
    expect(migrateDecision(sub('2027-01-15'), now)).toMatchObject({ action: 'skip', reason: 'no follow-up sent for the 2027-01-15 renewal' });
  });

  it('does not move when the follow-up named another renewal date', () => {
    expect(migrateDecision(sub('2027-02-15', reminderFor('2027-01-15', '2027-01-02')), now)).toMatchObject({
      action: 'skip',
      reason: expect.stringContaining('no follow-up sent for 2027-02-15'),
    });
  });

  it('does not move when the follow-up went out outside its window (too early or too late)', () => {
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-08')), day('2027-01-08'))).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('outside') });
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2026-12-15')), now)).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('outside') });
  });

  it('does not move when the follow-up is not confirmed as sent', () => {
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02', REMINDER_PENDING_ID)), now).action).toBe('needs-owner');
    const noId = sub('2027-01-15', { [PRICE_REMINDER_SENT_KEY]: '2027-01-02', [PRICE_REMINDER_FOR_KEY]: '2027-01-15' });
    expect(migrateDecision(noId, now).action).toBe('needs-owner');
  });

  it('never moves when either email bounced; unknown and unreadable do not block', () => {
    const ok = sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02'));
    expect(migrateDecision(ok, now, { delivery: { notice: 'bounced' } })).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('first notice') });
    expect(migrateDecision(ok, now, { delivery: { reminder: 'bounced' } })).toMatchObject({ action: 'needs-owner', reason: expect.stringContaining('follow-up for 2027-01-15 bounced') });
    expect(migrateDecision(ok, now, { delivery: { notice: 'unknown', reminder: 'unreadable' } }).action).toBe('migrate');
  });

  it('leaves a renewal before the end of the notice period at the old price', () => {
    expect(migrateDecision(sub('2027-01-06', reminderFor('2027-01-06', '2026-12-20')), now)).toMatchObject({ action: 'skip', reason: expect.stringContaining('bills the old price') });
  });

  it('does not move on the day the follow-up went out (its delivery has not been read yet)', () => {
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-07')), now)).toMatchObject({ action: 'skip', reason: expect.stringContaining('sent today') });
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-07')), day('2027-01-08')).action).toBe('migrate');
  });

  it('does not move a paused subscription', () => {
    expect(migrateDecision(sub('2027-01-15', reminderFor('2027-01-15', '2027-01-02'), { pause_collection: { behavior: 'void' } as any }), now).action).toBe('skip');
  });
});
