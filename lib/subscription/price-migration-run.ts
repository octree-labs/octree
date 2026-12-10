import type Stripe from 'stripe';

import { formatUsd } from '@/lib/regional-pricing';
import { getOrCreatePrice, type PriceClient } from '@/lib/stripe-prices';
import {
  PRICE_MIGRATED_KEY,
  PRICE_NOTICE_SENT_KEY,
  billingPeriodLabel,
  isoDate,
  migrateDecision,
  type PriceChangeAction,
  type PriceChangeDecision,
  type PriceChangeTarget,
} from './price-migration';

/**
 * The migration pass itself, shared by the cron route
 * (app/api/cron/price-change-migrate) and the hand-run script
 * (scripts/price-change-migrate.ts): list the active subscriptions, decide
 * each one with `migrateDecision`, and, when applying, move every `migrate`
 * row's single item to the current list price with no proration, so the
 * next renewal bills the new amount. The `octree_price_migrated_at` stamp
 * makes the pass idempotent: a subscription is moved once, and a daily run
 * does nothing on the days nothing is due.
 */

/** The slice of the Stripe client the pass needs; faked in tests. */
export type MigrationStripe = PriceClient & {
  subscriptions: {
    list(params: Stripe.SubscriptionListParams): AsyncIterable<Stripe.Subscription>;
    update(id: string, params: Stripe.SubscriptionUpdateParams): Promise<unknown>;
  };
};

export interface MigrationRow {
  subscriptionId: string;
  /** The last six characters of the id, the only form that is logged or emailed. */
  suffix: string;
  nowCents: number | null;
  currency: string;
  period: string;
  noticeSentAt: string | null;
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
  moved: number;
  failed: number;
}

export interface RunPriceMigrationOptions {
  stripe: MigrationStripe;
  now?: Date;
  /** False lists and decides only; nothing is written. */
  apply: boolean;
  /** The current list price id for a target; the default provisions it in Stripe. */
  priceFor?: (target: PriceChangeTarget, stripe: MigrationStripe) => Promise<string>;
}

async function listActiveSubscriptions(stripe: MigrationStripe): Promise<Stripe.Subscription[]> {
  const out: Stripe.Subscription[] = [];
  // Trials are listed so a notified one shows up (as a skip) until it is paying.
  for (const status of ['active', 'trialing'] as const) {
    for await (const sub of stripe.subscriptions.list({ status, limit: 100, expand: ['data.items.data.price'] })) {
      out.push(sub);
    }
  }
  return out;
}

export async function runPriceMigration(options: RunPriceMigrationOptions): Promise<MigrationReport> {
  const { stripe, apply } = options;
  const now = options.now ?? new Date();
  const priceFor = options.priceFor ?? ((target, client) => getOrCreatePrice(target.lookupKey, client, target.tier));

  const subs = await listActiveSubscriptions(stripe);
  const rows: MigrationRow[] = subs.map((sub) => {
    const item = sub.items.data[0];
    return {
      subscriptionId: sub.id,
      suffix: sub.id.slice(-6),
      nowCents: item?.price.unit_amount ?? null,
      currency: item?.price.currency ?? sub.currency ?? 'usd',
      period: billingPeriodLabel(item?.price.recurring),
      noticeSentAt: sub.metadata?.[PRICE_NOTICE_SENT_KEY] ?? null,
      decision: migrateDecision(sub, now),
    };
  });

  const counts: Record<PriceChangeAction, number> = { notify: 0, migrate: 0, skip: 0, 'needs-owner': 0 };
  for (const row of rows) counts[row.decision.action] += 1;

  let moved = 0;
  let failed = 0;
  if (apply) {
    for (const row of rows) {
      if (row.decision.action !== 'migrate' || !row.decision.target) continue;
      const sub = subs.find((s) => s.id === row.subscriptionId)!;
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
          metadata: { [PRICE_MIGRATED_KEY]: isoDate(now) },
        });
        row.result = 'moved';
        moved += 1;
      } catch (error) {
        row.result = 'failed';
        row.error = redactStripeIds(error instanceof Error ? error.message : String(error));
        failed += 1;
      }
    }
  }

  return { date: isoDate(now), apply, rows, counts, moved, failed };
}

/** Stripe error messages quote object ids; keep only each id's last six characters, like the table. */
export function redactStripeIds(text: string): string {
  return text.replace(/\b(sub|si|price|cus|in|pi|ch)_[A-Za-z0-9]{7,}/g, (id) => `${id.slice(0, id.indexOf('_'))}_…${id.slice(-6)}`);
}

export function formatMoney(cents: number | null | undefined, currency: string | null | undefined): string {
  if (typeof cents !== 'number') return '?';
  const code = (currency ?? 'usd').toUpperCase();
  return code === 'USD' ? formatUsd(cents) : `${(cents / 100).toFixed(2)} ${code}`;
}

/** The report as a Markdown table; ids appear only as their last six characters. */
export function migrationTable(report: MigrationReport): string {
  const header = ['sub (last 6)', 'now', 'new', 'period', 'notice sent', 'action', 'reason', 'result'];
  const lines = report.rows.map((r) => [
    r.suffix,
    formatMoney(r.nowCents, r.currency),
    r.decision.target ? formatUsd(r.decision.target.newAmountCents) : '-',
    r.period,
    r.noticeSentAt ?? '-',
    r.decision.action,
    r.decision.reason,
    r.result ? (r.error ? `${r.result}: ${r.error}` : r.result) : '-',
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  return [fmt(header), `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`, ...lines.map(fmt)].join('\n');
}

/** One line for logs and the ops email subject. */
export function migrationSummary(report: MigrationReport): string {
  const { counts } = report;
  return `${report.rows.length} active subscriptions; migrate ${counts.migrate}, skip ${counts.skip}, needs-owner ${counts['needs-owner']}` +
    (report.apply ? `; moved ${report.moved}, failed ${report.failed}` : ' (dry run)');
}
