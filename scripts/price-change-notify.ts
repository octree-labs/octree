/**
 * Step 1 of the 2026-12-08 Pro price increase for existing subscribers: the
 * advance notice (lib/subscription/price-migration.ts has the rules).
 *
 * Lists every active Stripe subscription, decides per subscription:
 *
 *   notify       active, not cancelling, on a USD Octree Pro price below the
 *                new list price, no notice sent yet
 *   skip         not active (past due, paused...), cancels at period end,
 *                notice already sent, already moved, or not an Octree Pro plan
 *   needs-owner  non-USD legacy price, or more than one item. Never touched.
 *
 * Dry run by default; nothing is sent or written. `--apply` sends the notice
 * email (lib/email/lifecycle priceChangeNoticeEmail) to each `notify` row and
 * records today's date on the subscription metadata
 * (`octree_price_notice_sent_at`), which is what makes a re-run skip it and
 * what scripts/price-change-migrate.ts gates the price change on, 30 days later.
 *
 *   npm run price-change:notify                      # dry run
 *   npm run price-change:notify -- --preview you@x   # send one sample notice to an address, touch nothing
 *   npm run price-change:notify -- --apply           # send and record
 *
 * `--remind` runs the follow-up step of the daily pass by hand instead
 * (lib/subscription/price-migration-run.ts, the same step the cron
 * app/api/cron/price-change-migrate runs before it moves anyone): for each
 * notified subscription whose next renewal is in its window, the follow-up
 * naming that renewal date. It never moves a subscription.
 *
 *   npm run price-change:notify -- --remind                      # dry run
 *   npm run price-change:notify -- --remind --apply              # send the due follow-ups and stamp them
 *   npm run price-change:notify -- --remind --preview you@x      # one sample follow-up to an address, touch nothing
 *
 * The follow-up needs BUSINESS_LEGAL_NAME and BUSINESS_POSTAL_ADDRESS
 * (optional BUSINESS_PHONE); without them no follow-up is sent, except the
 * preview, which shows placeholders.
 *
 * Both emails tell the reader to reply, so neither is sent to subscribers
 * unless EMAIL_REPLY_TO is set and its domain receives mail
 * (lib/email/reply-address.ts). A preview still goes out, with a warning.
 *
 * Environment (from .env.local like the app): STRIPE_SECRET_KEY, RESEND_API_KEY,
 * NEXT_PUBLIC_APP_URL (billing link). Output masks email addresses and prints
 * only the last six characters of subscription ids.
 */
// First on purpose: lib/stripe-config.ts picks live or test ids when it loads (scripts/load-env.ts).
import './load-env';
import { parseArgs } from 'util';
import Stripe from 'stripe';

import { PLACEHOLDER_BUSINESS_DETAILS, getBusinessDetails } from '@/lib/business-details';
import { checkReplyAddress } from '@/lib/email/reply-address';
import { priceChangeNoticeEmail, type LifecycleEmailContent } from '@/lib/email/lifecycle';
import { getAppUrl } from '@/lib/email/unsubscribe';
import { formatUsd } from '@/lib/regional-pricing';
import {
  PRICE_NOTICE_SENT_KEY,
  billingPeriodLabel,
  isoDate,
  listAmountCents,
  noticeDecision,
  priceChangeEffectiveDate,
  type PriceChangeAction,
} from '@/lib/subscription/price-migration';
import {
  migrationSummary,
  migrationTable,
  reminderEmailFor,
  runPriceMigration,
} from '@/lib/subscription/price-migration-run';


function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable: ${name}.`);
    process.exit(1);
  }
  return value;
}

/**
 * The Resend client is built from RESEND_API_KEY at import time
 * (lib/email/client.ts), so it is loaded only when something is sent: a dry
 * run needs no key.
 */
async function sendEmail(to: string, content: LifecycleEmailContent, subjectPrefix = ''): Promise<string | null> {
  requireEnv('RESEND_API_KEY');
  const { FROM_ADDRESS, REPLY_TO_ADDRESS, resend } = await import('@/lib/email/client');
  const { data, error } = await resend.emails.send({
    from: FROM_ADDRESS,
    replyTo: REPLY_TO_ADDRESS,
    to,
    subject: `${subjectPrefix}${content.subject}`,
    html: content.html,
    text: content.text,
  });
  if (error) throw new Error(error.message);
  return data?.id ?? null;
}

function maskEmail(email: string | null | undefined): string {
  if (!email) return 'NO EMAIL';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain ?? ''}`;
}

function longDate(date: Date): string {
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function formatMoney(cents: number | null | undefined, currency: string | null | undefined): string {
  if (typeof cents !== 'number') return '?';
  const code = (currency ?? 'usd').toUpperCase();
  return code === 'USD' ? formatUsd(cents) : `${(cents / 100).toFixed(2)} ${code}`;
}

async function listActiveSubscriptions(stripe: Stripe): Promise<Stripe.Subscription[]> {
  const out: Stripe.Subscription[] = [];
  // Trials convert to the same price a few days later, so they get the notice too.
  for (const status of ['active', 'trialing'] as const) {
    for await (const sub of stripe.subscriptions.list({
      status,
      limit: 100,
      expand: ['data.customer', 'data.items.data.price'],
    })) {
      out.push(sub);
    }
  }
  return out;
}

function customerEmail(sub: Stripe.Subscription): string | null {
  const c = sub.customer;
  return typeof c === 'object' && c && !('deleted' in c && c.deleted) ? (c as Stripe.Customer).email ?? null : null;
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      preview: { type: 'string' },
      remind: { type: 'boolean', default: false },
    },
  });
  const apply = Boolean(values.apply);

  if (values.remind && values.preview) {
    // Touches nothing but the one address: no Stripe key needed.
    const today = isoDate(new Date());
    const reply = await checkReplyAddress();
    const email = reminderEmailFor({
      currentCents: 999,
      currency: 'usd',
      newAmountCents: listAmountCents('monthly', 'standard'),
      period: 'month',
      renewalDate: isoDate(priceChangeEffectiveDate(new Date(), 14)),
      noticeDate: isoDate(priceChangeEffectiveDate(new Date(), -16)),
      business: getBusinessDetails() ?? PLACEHOLDER_BUSINESS_DETAILS,
      replyAddress: reply.ok ? reply.address : '[EMAIL_REPLY_TO]',
    });
    await sendEmail(values.preview, email, '[preview] ');
    console.log(`Preview follow-up sent to ${maskEmail(values.preview)} (${today}). Nothing in Stripe was touched.`);
    if (!reply.ok) console.log(`Reply address: ${reply.problem}. The real follow-up will not be sent until that is fixed.`);
    if (!getBusinessDetails()) console.log('Business details are not configured: the preview shows placeholders, and the real follow-up will not be sent until they are.');
    return;
  }

  const stripeKey = requireEnv('STRIPE_SECRET_KEY');
  const stripe = new Stripe(stripeKey);
  const mode = stripeKey.includes('_live_') ? 'live' : 'test';
  const billingUrl = `${getAppUrl()}/settings`;

  if (values.remind) {
    // Before anything is stamped in Stripe: a follow-up cannot be sent without the key.
    if (apply) requireEnv('RESEND_API_KEY');
    const report = await runPriceMigration({ stripe, apply, steps: { remind: true, move: false } });
    console.log(`${apply ? 'APPLY' : 'Dry run'}: price-change follow-ups (Stripe ${mode} mode, ${report.date})\n`);
    console.log(migrationTable(report));
    console.log(`\nSummary: ${migrationSummary(report)}`);
    if (!apply) {
      console.log('\nDry run: nothing sent or written. Re-run with --remind --apply to send the follow-ups marked `remind`.');
      return;
    }
    if (report.remindersFailed) process.exit(1);
    return;
  }

  const today = new Date();
  const effective = priceChangeEffectiveDate(today);

  if (values.preview) {
    const email = priceChangeNoticeEmail({
      currentPrice: '$9.99',
      newPrice: '$29.97',
      period: 'month',
      effectiveDate: longDate(effective),
      billingUrl,
      annualAmountCents: listAmountCents('annual', 'standard'),
    });
    await sendEmail(values.preview, email, '[preview] ');
    console.log(`Preview sent to ${maskEmail(values.preview)}. Nothing in Stripe was touched.`);
    const reply = await checkReplyAddress();
    if (!reply.ok) console.log(`Reply address: ${reply.problem}. The real notice will not be sent until that is fixed.`);
    return;
  }

  console.log(`${apply ? 'APPLY' : 'Dry run'}: price-change notice to existing subscribers (Stripe ${mode} mode)`);
  console.log(`Notice date ${isoDate(today)}; new price applies from renewals on or after ${isoDate(effective)}.\n`);

  const subs = await listActiveSubscriptions(stripe);
  const rows = subs.map((sub) => {
    const decision = noticeDecision(sub);
    const item = sub.items.data[0];
    return { sub, item, decision, email: customerEmail(sub) };
  });

  const header = ['sub (last 6)', 'email', 'now', 'new', 'period', 'action', 'reason'];
  const lines = rows.map(({ sub, item, decision, email }) => [
    sub.id.slice(-6),
    maskEmail(email),
    formatMoney(item?.price.unit_amount, item?.price.currency),
    decision.target ? formatUsd(decision.target.newAmountCents) : '-',
    billingPeriodLabel(item?.price.recurring),
    decision.action,
    decision.reason,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  console.log([fmt(header), `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`, ...lines.map(fmt)].join('\n'));

  const counts: Record<PriceChangeAction, number> = { notify: 0, migrate: 0, skip: 0, 'needs-owner': 0 };
  for (const r of rows) counts[r.decision.action] += 1;
  console.log(`\nSummary: ${rows.length} active subscriptions; notify ${counts.notify}, skip ${counts.skip}, needs-owner ${counts['needs-owner']}`);

  const toNotify = rows.filter((r) => r.decision.action === 'notify');
  const missingEmail = toNotify.filter((r) => !r.email);
  if (missingEmail.length) {
    console.error(`\n${missingEmail.length} subscription(s) to notify have no customer email; fix in Stripe first.`);
    process.exit(1);
  }
  if (!apply) {
    console.log('\nDry run: nothing sent or written. Re-run with --apply to send the notices.');
    return;
  }
  requireEnv('RESEND_API_KEY');
  // The notice says "Reply to this email and it reaches me": do not send it where a reply cannot.
  const reply = await checkReplyAddress();
  if (!reply.ok) {
    console.error(`\nNot sent: ${reply.problem}. Set EMAIL_REPLY_TO to an inbox that receives mail, then re-run.`);
    process.exit(1);
  }

  let sent = 0;
  let failed = 0;
  for (const { sub, item, decision, email } of toNotify) {
    const target = decision.target!;
    const content = priceChangeNoticeEmail({
      currentPrice: formatMoney(item.price.unit_amount, item.price.currency),
      newPrice: formatUsd(target.newAmountCents),
      period: billingPeriodLabel(item.price.recurring),
      effectiveDate: longDate(effective),
      billingUrl,
      // Monthly payers are pointed at the annual plan at their own tier.
      annualAmountCents: target.plan === 'monthly' ? listAmountCents('annual', target.tier) : null,
    });
    try {
      const resendId = await sendEmail(email!, content);
      try {
        await stripe.subscriptions.update(sub.id, {
          metadata: {
            [PRICE_NOTICE_SENT_KEY]: isoDate(today),
            octree_price_notice_resend_id: resendId ?? '',
          },
        });
      } catch (metaError) {
        // The email went out; without the metadata a re-run would send it again.
        console.error(`  ...${sub.id.slice(-6)}: SENT but metadata update failed, set ${PRICE_NOTICE_SENT_KEY}=${isoDate(today)} by hand:`, metaError);
        failed += 1;
        continue;
      }
      sent += 1;
      console.log(`  ...${sub.id.slice(-6)} notified (${maskEmail(email)})`);
    } catch (error) {
      failed += 1;
      console.error(`  ...${sub.id.slice(-6)} FAILED:`, error instanceof Error ? error.message : error);
    }
  }
  console.log(`\nSent ${sent}, failed ${failed}. Run price-change:migrate on or after ${isoDate(effective)}.`);
  if (failed) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
