import type Stripe from 'stripe';

import { REFUND_POLICY_PATH, TERMS_URL } from '@/data/constants';
import { getBusinessDetails, type BusinessDetails } from '@/lib/business-details';
import { FROM_ADDRESS, replyToAddress } from '@/lib/email/addresses';
import { checkReplyAddress, type ReplyAddress } from '@/lib/email/reply-address';
import { resendDeliveryChecker, type DeliveryState } from '@/lib/email/delivery-status';
import { priceChangeReminderEmail, type LifecycleEmailContent } from '@/lib/email/lifecycle';
import { getAppUrl } from '@/lib/email/unsubscribe';
import { formatUsd } from '@/lib/regional-pricing';
import { getOrCreatePrice, type PriceClient } from '@/lib/stripe-prices';
import {
  BILLING_TIME_ZONE_LABEL,
  NOTICE_REPLIES_LOST_BEFORE,
  PRICE_CHANGE_ACK_KEY,
  PRICE_MIGRATED_KEY,
  PRICE_NOTICE_BOUNCED_KEY,
  PRICE_NOTICE_RESEND_ID_KEY,
  PRICE_NOTICE_SENT_KEY,
  PRICE_REMINDER_BOUNCED_KEY,
  PRICE_REMINDER_FOR_KEY,
  PRICE_REMINDER_RESEND_ID_KEY,
  PRICE_REMINDER_SENT_KEY,
  REMINDER_PENDING_ID,
  billingDay,
  billingPeriodLabel,
  isoDate,
  migrateDecision,
  priceChangeTarget,
  recordedReminder,
  reminderDecision,
  renewalDate,
  type PriceChangeAction,
  type PriceChangeDecision,
  type PriceChangeDelivery,
  type PriceChangeTarget,
  type ReminderAction,
  type ReminderDecision,
} from './price-migration';

/**
 * The daily price-change pass, shared by the cron route
 * (app/api/cron/price-change-migrate) and the hand-run scripts
 * (scripts/price-change-migrate.ts, scripts/price-change-notify.ts --remind).
 * It lists the active subscriptions and, for each one, in order:
 *
 *   1. delivery  reads from Resend whether the first notice (and a recorded
 *                follow-up) was delivered (lib/email/delivery-status.ts),
 *                and, when applying, records a bounce on the subscription
 *                (octree_price_{notice,reminder}_bounced_id): Resend holds
 *                delivery data for 30 days only
 *   2. follow-up decides with `reminderDecision` and, when applying, sends
 *                the follow-up for the next renewal and stamps
 *                octree_price_reminder_{sent_at,for,resend_id}
 *   3. move      decides with `migrateDecision`, which requires an
 *                in-window follow-up for the next renewal, and, when
 *                applying, moves the single item to the current list price
 *                with no proration, so that renewal bills the new amount
 *
 * A follow-up sent in step 2 is moved on in step 3 of a later run, not the
 * same one: only then has step 1 read whether it bounced. The stamps
 * make the pass idempotent: one follow-up per renewal, one move per
 * subscription, and a daily run does nothing on the days nothing is due.
 *
 * The follow-up stamp is written before the email is sent, with the id
 * `pending`, and the id after: if the process dies in between, the renewal
 * is neither followed up twice nor moved (the owner sees it as needs-owner).
 * A send is tried up to three times on one idempotency key. When the
 * provider refused every try outright (a rate limit, a validation error),
 * nothing went out, so the stamp is cleared and the next run sends it; when
 * any try ended without an answer, the email may have gone out, and the
 * stamp stays `pending` for the owner to check.
 *
 * Every call to the email provider (delivery reads and sends) goes through
 * one gate that spaces them, so a run stays under its rate limit.
 */

/** The slice of the Stripe client the pass needs; faked in tests. */
export type MigrationStripe = PriceClient & {
  subscriptions: {
    list(params: Stripe.SubscriptionListParams): AsyncIterable<Stripe.Subscription>;
    update(id: string, params: Stripe.SubscriptionUpdateParams): Promise<unknown>;
  };
};

/**
 * Sends a follow-up and returns the provider's message id. Throws
 * `ReminderNotSentError` when the provider refused it outright, and any
 * other error when it cannot tell whether the email went out.
 */
export type SendReminder = (to: string, content: LifecycleEmailContent, idempotencyKey: string) => Promise<string | null>;

/** The provider answered and refused: nothing was sent. `retryable` for a rate limit. */
export class ReminderNotSentError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'ReminderNotSentError';
  }
}
export type DeliveryCheck = (id: string | null | undefined) => Promise<DeliveryState>;

export interface MigrationRow {
  subscriptionId: string;
  /** The last six characters of the id, the only form that is logged or emailed. */
  suffix: string;
  nowCents: number | null;
  currency: string;
  period: string;
  noticeSentAt: string | null;
  /** The next renewal (end of the current period). */
  renewalDate: string | null;
  /** Delivery of the first notice and of the follow-up for the next renewal; null when not checked. */
  noticeDelivery: DeliveryState | null;
  reminderDelivery: DeliveryState | null;
  reminder: ReminderDecision;
  /** Set when applying: what happened to a `remind` row. */
  reminderResult?: 'sent' | 'failed' | 'sent_unrecorded';
  reminderError?: string;
  decision: PriceChangeDecision;
  /** Set when applying: what happened to a `migrate` row. */
  result?: 'moved' | 'already_on_price' | 'failed';
  error?: string;
}

export interface MigrationReport {
  date: string;
  apply: boolean;
  rows: MigrationRow[];
  counts: Record<PriceChangeAction, number>;
  reminderCounts: Record<ReminderAction, number>;
  moved: number;
  failed: number;
  remindersSent: number;
  remindersFailed: number;
  /** Rows whose first notice or follow-up bounced. */
  bounced: number;
  /** False when BUSINESS_LEGAL_NAME or BUSINESS_POSTAL_ADDRESS is missing. */
  businessConfigured: boolean;
  /** Why a reply to a follow-up would not reach the provider (lib/email/reply-address.ts); null when it would. */
  replyProblem: string | null;
}

export interface RunPriceMigrationOptions {
  stripe: MigrationStripe;
  now?: Date;
  /** False lists and decides only; nothing is sent or written. */
  apply: boolean;
  /** The current list price id for a target; the default provisions it in Stripe. */
  priceFor?: (target: PriceChangeTarget, stripe: MigrationStripe) => Promise<string>;
  /** Provider details for the follow-up; the default reads the environment (null = not configured). */
  business?: BusinessDetails | null;
  /**
   * Where a reply to the follow-up goes, and whether it can be delivered;
   * the default reads EMAIL_REPLY_TO and looks up its domain's mail servers.
   */
  replyAddress?: ReplyAddress;
  /** Delivery state of a sent email; the default reads Resend. */
  delivery?: DeliveryCheck;
  /** Sends a follow-up and returns the provider's message id; the default sends with Resend. */
  sendReminder?: SendReminder;
  /** Least time between two calls to the email provider, reads and sends (its API is rate limited); tests pass 0. */
  deliveryPauseMs?: number;
  /** Waits before the second and third try of a send that failed; tests pass zeros. */
  sendRetryDelaysMs?: number[];
  appUrl?: string;
  /**
   * Which steps run; both by default (the cron). scripts/price-change-notify.ts
   * --remind runs only the follow-up, scripts/price-change-migrate.ts only the
   * move (which still requires a recorded follow-up).
   */
  steps?: { remind?: boolean; move?: boolean };
}

async function listActiveSubscriptions(stripe: MigrationStripe): Promise<Stripe.Subscription[]> {
  const out: Stripe.Subscription[] = [];
  // Trials are listed so a notified one shows up (as a skip) until it is paying.
  // The customer is expanded for the follow-up's address.
  for (const status of ['active', 'trialing'] as const) {
    for await (const sub of stripe.subscriptions.list({ status, limit: 100, expand: ['data.customer', 'data.items.data.price'] })) {
      out.push(sub);
    }
  }
  return out;
}

export function customerEmail(sub: Pick<Stripe.Subscription, 'customer'>): string | null {
  const c = sub.customer;
  return typeof c === 'object' && c && !('deleted' in c && c.deleted) ? (c as Stripe.Customer).email ?? null : null;
}

/** "January 15, 2027". */
export function longDate(day: string | Date): string {
  const date = typeof day === 'string' ? new Date(`${day.slice(0, 10)}T00:00:00Z`) : day;
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** The follow-up for one subscription's renewal. */
export function reminderEmailFor(input: {
  currentCents: number | null | undefined;
  currency: string | null | undefined;
  newAmountCents: number;
  period: string;
  renewalDate: string;
  noticeDate: string;
  business: BusinessDetails;
  /** The checked reply address (lib/email/reply-address.ts): printed as the provider's, and where replies go. */
  replyAddress: string;
  appUrl?: string;
}): LifecycleEmailContent {
  const appUrl = (input.appUrl ?? getAppUrl()).replace(/\/$/, '');
  return priceChangeReminderEmail({
    currentPrice: formatMoney(input.currentCents, input.currency),
    newPrice: formatUsd(input.newAmountCents),
    period: input.period,
    renewalDate: longDate(input.renewalDate),
    timeZoneLabel: BILLING_TIME_ZONE_LABEL,
    noticeDate: longDate(input.noticeDate),
    billingUrl: `${appUrl}/settings`,
    plansUrl: `${appUrl}/buy`,
    refundPolicyUrl: `${appUrl}${REFUND_POLICY_PATH}`,
    termsUrl: TERMS_URL,
    providerEmail: input.replyAddress,
    earlierRepliesLost: input.noticeDate.slice(0, 10) < NOTICE_REPLIES_LOST_BEFORE,
    provider: input.business,
  });
}

/** Sends with the app's Resend client, loaded only when something is sent (it needs RESEND_API_KEY). */
export const sendReminderWithResend: SendReminder = async (to, content, idempotencyKey) => {
  // No request was made, so nothing went out: a refusal, not an unanswered send
  // (which would leave the follow-up stamped `pending` for the owner to clear).
  if (!process.env.RESEND_API_KEY) throw new ReminderNotSentError('RESEND_API_KEY is not set', false);
  const { resend } = await import('@/lib/email/client');
  // replyToAddress() is EMAIL_REPLY_TO here: the pass sends no follow-up
  // unless it is set and its domain receives mail (lib/email/reply-address.ts).
  const { data, error } = await resend.emails.send(
    { from: FROM_ADDRESS, replyTo: replyToAddress(), to, subject: content.subject, html: content.html, text: content.text },
    { idempotencyKey }
  );
  if (error) {
    // A 4xx is an answer: the email was refused and did not go out. Except
    // 409, a repeat of an idempotency key whose first request may still be
    // sending. No status (the request never resolved) or a 5xx is no answer.
    const status = error.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 409) {
      throw new ReminderNotSentError(error.message, status === 429);
    }
    throw new Error(error.message);
  }
  return data?.id ?? null;
};

/** Only these can be followed up or moved, so only these are worth a Resend read. */
function isCandidate(sub: Stripe.Subscription): boolean {
  const m = sub.metadata ?? {};
  return sub.status === 'active' && !sub.cancel_at_period_end && Boolean(m[PRICE_NOTICE_SENT_KEY]) && !m[PRICE_MIGRATED_KEY] && !m[PRICE_CHANGE_ACK_KEY];
}

const errorText = (error: unknown) => redactStripeIds(error instanceof Error ? error.message : String(error));

export async function runPriceMigration(options: RunPriceMigrationOptions): Promise<MigrationReport> {
  const { stripe, apply } = options;
  const now = options.now ?? new Date();
  const today = isoDate(now);
  const priceFor = options.priceFor ?? ((target, client) => getOrCreatePrice(target.lookupKey, client, target.tier));
  const business = options.business === undefined ? getBusinessDetails() : options.business;
  const reply = options.replyAddress ?? (await checkReplyAddress());
  const replyProblem = reply.ok ? null : reply.problem;
  const sendReminder = options.sendReminder ?? sendReminderWithResend;
  const pauseMs = options.deliveryPauseMs ?? 600;
  const sendRetryDelaysMs = options.sendRetryDelaysMs ?? [1500, 4000];
  const remindStep = options.steps?.remind ?? true;
  const moveStep = options.steps?.move ?? true;

  const subs = await listActiveSubscriptions(stripe);
  let check: DeliveryCheck | null = options.delivery ?? null;
  // One gate for every call to the email provider, reads and sends alike.
  let lastProviderCall = 0;
  const pace = async () => {
    const wait = lastProviderCall + pauseMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastProviderCall = Date.now();
  };
  const readDelivery = async (id: string | null | undefined): Promise<DeliveryState> => {
    check ??= await resendDeliveryChecker();
    await pace();
    try {
      return await check(id);
    } catch {
      return 'unknown';
    }
  };
  // A bounce is recorded on the subscription, by message id, and answered
  // from there afterwards: the provider holds delivery data for 30 days
  // only, and a subscription is moved 30 days or more after its first
  // notice, so a bounce read from the provider alone would stop blocking
  // just when it matters.
  const deliveryOf = async (sub: Stripe.Subscription, id: string | null | undefined, bouncedKey: string): Promise<DeliveryState> => {
    if (id && sub.metadata[bouncedKey] === id) return 'bounced';
    const state = await readDelivery(id);
    if (state === 'bounced' && id && apply) {
      try {
        await stripe.subscriptions.update(sub.id, { metadata: { [bouncedKey]: id } });
        sub.metadata[bouncedKey] = id;
      } catch {
        // Not recorded this time: the next run reads it again, while the provider still holds it.
      }
    }
    return state;
  };

  const rows: MigrationRow[] = [];
  const bySub = new Map<string, Stripe.Subscription>();
  let remindersSent = 0;
  let remindersFailed = 0;

  for (const original of subs) {
    // A copy whose metadata follows what this run writes, so the move sees a follow-up sent moments ago.
    const sub: Stripe.Subscription = { ...original, metadata: { ...(original.metadata ?? {}) } };
    bySub.set(sub.id, sub);
    const item = sub.items.data[0];
    const renewal = renewalDate(sub);
    const delivery: PriceChangeDelivery = {};
    let noticeDelivery: DeliveryState | null = null;
    let reminderDelivery: DeliveryState | null = null;
    if (isCandidate(sub)) {
      noticeDelivery = await deliveryOf(sub, sub.metadata[PRICE_NOTICE_RESEND_ID_KEY], PRICE_NOTICE_BOUNCED_KEY);
      delivery.notice = noticeDelivery;
      const recorded = recordedReminder(sub);
      if (recorded?.renewalDate && recorded.renewalDate === renewal && recorded.resendId && recorded.resendId !== REMINDER_PENDING_ID) {
        reminderDelivery = await deliveryOf(sub, recorded.resendId, PRICE_REMINDER_BOUNCED_KEY);
        delivery.reminder = reminderDelivery;
      }
    }

    let reminder = reminderDecision(sub, now, { delivery, businessConfigured: Boolean(business), replyProblem });
    const row: MigrationRow = {
      subscriptionId: sub.id,
      suffix: sub.id.slice(-6),
      nowCents: item?.price.unit_amount ?? null,
      currency: item?.price.currency ?? sub.currency ?? 'usd',
      period: billingPeriodLabel(item?.price.recurring),
      noticeSentAt: sub.metadata[PRICE_NOTICE_SENT_KEY] ?? null,
      renewalDate: renewal,
      noticeDelivery,
      reminderDelivery,
      reminder,
      decision: { action: 'skip', reason: '', target: null },
    };
    rows.push(row);

    if (reminder.action === 'remind' && remindStep) {
      const email = customerEmail(sub);
      const target = priceChangeTarget(item?.price);
      if (!email || !target || !business || !reply.ok || !reminder.renewalDate) {
        reminder = { ...reminder, action: 'needs-owner', reason: email ? 'follow-up could not be built' : 'no customer email' };
        row.reminder = reminder;
      } else {
        const stamp = { [PRICE_REMINDER_SENT_KEY]: billingDay(now), [PRICE_REMINDER_FOR_KEY]: reminder.renewalDate };
        if (!apply) {
          // A dry run decides the move as if the follow-up had gone out.
          Object.assign(sub.metadata, stamp, { [PRICE_REMINDER_RESEND_ID_KEY]: 'dry-run' });
        } else {
          const result = await sendOneReminder({
            stripe, sub, email, stamp, sendReminder, pace, retryDelaysMs: sendRetryDelaysMs,
            content: reminderEmailFor({
              currentCents: item.price.unit_amount,
              currency: item.price.currency,
              newAmountCents: target.newAmountCents,
              period: row.period,
              renewalDate: reminder.renewalDate,
              noticeDate: sub.metadata[PRICE_NOTICE_SENT_KEY],
              business,
              replyAddress: reply.address,
              appUrl: options.appUrl,
            }),
          });
          row.reminderResult = result.result;
          if (result.error) row.reminderError = result.error;
          if (result.result === 'sent') remindersSent += 1;
          else remindersFailed += 1;
        }
      }
    }

    row.decision = migrateDecision(sub, now, { delivery });
  }

  const counts: Record<PriceChangeAction, number> = { notify: 0, migrate: 0, skip: 0, 'needs-owner': 0 };
  const reminderCounts: Record<ReminderAction, number> = { remind: 0, sent: 0, wait: 0, 'too-late': 0, blocked: 0, 'needs-owner': 0, none: 0 };
  for (const row of rows) {
    counts[row.decision.action] += 1;
    reminderCounts[row.reminder.action] += 1;
  }
  const bounced = rows.filter((r) => r.noticeDelivery === 'bounced' || r.reminderDelivery === 'bounced').length;

  let moved = 0;
  let failed = 0;
  if (apply && moveStep) {
    for (const row of rows) {
      if (row.decision.action !== 'migrate' || !row.decision.target) continue;
      const sub = bySub.get(row.subscriptionId)!;
      const item = sub.items.data[0];
      try {
        const priceId = await priceFor(row.decision.target, stripe);
        if (priceId === item.price.id) {
          row.result = 'already_on_price';
          continue;
        }
        await stripe.subscriptions.update(sub.id, {
          items: [{ id: item.id, price: priceId }],
          proration_behavior: 'none',
          metadata: { [PRICE_MIGRATED_KEY]: today },
        });
        row.result = 'moved';
        moved += 1;
      } catch (error) {
        row.result = 'failed';
        row.error = errorText(error);
        failed += 1;
      }
    }
  }

  return {
    date: today,
    apply,
    rows,
    counts,
    reminderCounts,
    moved,
    failed,
    remindersSent,
    remindersFailed,
    bounced,
    businessConfigured: Boolean(business),
    replyProblem,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Stamp (`pending`), send, record the id. The stamp goes first so a crash or
 * a failed write can never lead to a second follow-up for the renewal; the
 * id goes last so a follow-up is counted as sent only once it is.
 */
async function sendOneReminder(input: {
  stripe: MigrationStripe;
  sub: Stripe.Subscription;
  email: string;
  stamp: Record<string, string>;
  content: LifecycleEmailContent;
  sendReminder: SendReminder;
  pace: () => Promise<void>;
  retryDelaysMs: number[];
}): Promise<{ result: 'sent' | 'failed' | 'sent_unrecorded'; error?: string }> {
  const { stripe, sub, email, stamp, content, sendReminder, pace, retryDelaysMs } = input;
  const pending = { ...stamp, [PRICE_REMINDER_RESEND_ID_KEY]: REMINDER_PENDING_ID };
  try {
    await stripe.subscriptions.update(sub.id, { metadata: pending });
  } catch (error) {
    return { result: 'failed', error: `not sent, stamp failed: ${errorText(error)}` };
  }
  Object.assign(sub.metadata, pending);

  // Every try carries the same idempotency key: the provider answers a
  // repeat with the first send's result instead of sending again.
  const idempotencyKey = `price-reminder/${sub.id}/${stamp[PRICE_REMINDER_FOR_KEY]}`;
  let sent: { id: string | null } | null = null;
  let lastError: unknown = null;
  // False once any try ended without the provider's answer.
  let everyTryRefused = true;
  for (let attempt = 0; attempt <= retryDelaysMs.length && !sent; attempt += 1) {
    if (attempt > 0) await sleep(retryDelaysMs[attempt - 1]);
    await pace();
    try {
      sent = { id: await sendReminder(email, content, idempotencyKey) };
    } catch (error) {
      lastError = error;
      if (!(error instanceof ReminderNotSentError)) everyTryRefused = false;
      else if (!error.retryable) break;
    }
  }

  if (!sent) {
    const keys = `${PRICE_REMINDER_FOR_KEY}/${PRICE_REMINDER_SENT_KEY}/${PRICE_REMINDER_RESEND_ID_KEY}`;
    if (everyTryRefused) {
      // Nothing went out. Clear the stamp so the next run sends it.
      try {
        await stripe.subscriptions.update(sub.id, {
          metadata: { [PRICE_REMINDER_SENT_KEY]: '', [PRICE_REMINDER_FOR_KEY]: '', [PRICE_REMINDER_RESEND_ID_KEY]: '' },
        });
      } catch (clearError) {
        return {
          result: 'failed',
          error: `not sent, the provider refused it (${errorText(lastError)}), and the stamp could not be cleared (${errorText(clearError)}): delete the ${keys} keys to let the next run send it`,
        };
      }
      delete sub.metadata[PRICE_REMINDER_SENT_KEY];
      delete sub.metadata[PRICE_REMINDER_FOR_KEY];
      delete sub.metadata[PRICE_REMINDER_RESEND_ID_KEY];
      return { result: 'failed', error: `not sent, the provider refused it (${errorText(lastError)}); the next run sends it` };
    }
    // The stamp stays: a send that ended without an answer may still have
    // gone out, and a second follow-up for the same renewal is worse than
    // none (no follow-up, no move). The owner checks Resend and either
    // records the id or deletes the three keys to let the next run try again.
    return {
      result: 'failed',
      error: `send failed (${errorText(lastError)}); stamp left as ${REMINDER_PENDING_ID}: check Resend, then set ${PRICE_REMINDER_RESEND_ID_KEY} or delete the ${keys} keys`,
    };
  }

  const id = sent.id || 'no-id';
  try {
    await stripe.subscriptions.update(sub.id, { metadata: { [PRICE_REMINDER_RESEND_ID_KEY]: id } });
  } catch (error) {
    return { result: 'sent_unrecorded', error: `sent, but the message id was not recorded (set ${PRICE_REMINDER_RESEND_ID_KEY}=${id}): ${errorText(error)}` };
  }
  sub.metadata[PRICE_REMINDER_RESEND_ID_KEY] = id;
  return { result: 'sent' };
}

/**
 * Stripe error messages quote object ids; keep only each id's last six
 * characters, like the table. Email addresses (a provider error may quote
 * the recipient) are replaced outright.
 */
export function redactStripeIds(text: string): string {
  return text
    .replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(sub|si|price|cus|in|pi|ch)_[A-Za-z0-9]{7,}/g, (id) => `${id.slice(0, id.indexOf('_'))}_…${id.slice(-6)}`);
}

export function formatMoney(cents: number | null | undefined, currency: string | null | undefined): string {
  if (typeof cents !== 'number') return '?';
  const code = (currency ?? 'usd').toUpperCase();
  return code === 'USD' ? formatUsd(cents) : `${(cents / 100).toFixed(2)} ${code}`;
}

/** The report as a Markdown table; ids appear only as their last six characters, and no email address. */
export function migrationTable(report: MigrationReport): string {
  const header = ['sub (last 6)', 'now', 'new', 'period', 'notice sent', 'notice', 'renews', 'follow-up', 'follow-up delivery', 'action', 'reason', 'result'];
  const lines = report.rows.map((r) => [
    r.suffix,
    formatMoney(r.nowCents, r.currency),
    r.decision.target ? formatUsd(r.decision.target.newAmountCents) : '-',
    r.period,
    r.noticeSentAt ?? '-',
    r.noticeDelivery ?? '-',
    r.renewalDate ?? '-',
    `${r.reminder.action}: ${r.reminder.reason}` + (r.reminderResult ? ` -> ${r.reminderError ? `${r.reminderResult}: ${r.reminderError}` : r.reminderResult}` : ''),
    r.reminderDelivery ?? '-',
    r.decision.action,
    r.decision.reason,
    r.result ? (r.error ? `${r.result}: ${r.error}` : r.result) : '-',
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  return [fmt(header), `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`, ...lines.map(fmt)].join('\n');
}

/** One line for logs and the ops email. */
export function migrationSummary(report: MigrationReport): string {
  const { counts, reminderCounts: rc } = report;
  const notReadable = report.rows.filter((r) => r.noticeDelivery === 'unreadable' || r.noticeDelivery === 'unknown' || r.reminderDelivery === 'unreadable' || r.reminderDelivery === 'unknown').length;
  return (
    `${report.rows.length} active subscriptions; ` +
    `follow-up: send ${rc.remind}, already sent ${rc.sent}, waiting ${rc.wait}, too late (deferred) ${rc['too-late']}, blocked ${rc.blocked}, needs-owner ${rc['needs-owner']}; ` +
    `move: migrate ${counts.migrate}, skip ${counts.skip}, needs-owner ${counts['needs-owner']}` +
    (report.bounced ? `; bounced ${report.bounced}` : '') +
    (notReadable ? `; delivery not confirmed ${notReadable}` : '') +
    (report.businessConfigured ? '' : '; business details not configured (BUSINESS_LEGAL_NAME, BUSINESS_POSTAL_ADDRESS): no follow-up is sent and nobody is moved') +
    (report.replyProblem ? `; ${report.replyProblem}: no follow-up is sent and nobody is moved` : '') +
    (report.apply
      ? `; follow-ups sent ${report.remindersSent}, failed ${report.remindersFailed}; moved ${report.moved}, failed ${report.failed}`
      : ' (dry run)')
  );
}

/**
 * Whether the owner should hear about this run: something was sent, moved,
 * deferred, blocked, bounced or failed, or a row needs them.
 */
export function migrationNeedsReport(report: MigrationReport): boolean {
  const rc = report.reminderCounts;
  return (
    report.remindersSent > 0 ||
    report.remindersFailed > 0 ||
    report.moved > 0 ||
    report.failed > 0 ||
    report.bounced > 0 ||
    rc['too-late'] > 0 ||
    rc.blocked > 0 ||
    rc['needs-owner'] > 0 ||
    report.counts['needs-owner'] > 0
  );
}
