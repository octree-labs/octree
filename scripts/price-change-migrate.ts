/**
 * Step 2 of the 2026-12-08 Pro price increase for existing subscribers: the
 * price change itself, once the notice period has passed
 * (lib/subscription/price-migration.ts has the rules).
 *
 * Lists every active Stripe subscription and decides per subscription:
 *
 *   migrate      active, not cancelling, USD Octree Pro price below the new
 *                list price, notice recorded 30+ days ago
 *   skip         not active, cancels at period end, already moved, notice
 *                period not over yet, or not an Octree Pro plan
 *   needs-owner  no notice recorded (run price-change:notify first), non-USD
 *                legacy price, or more than one item. Never touched.
 *
 * Dry run by default; nothing is written. `--apply` moves each `migrate`
 * row's single item to the current list price for its plan and regional
 * tier (lib/stripe-prices.ts getOrCreatePrice), with `proration_behavior:
 * 'none'`, so the change is billed at the next renewal, and records the date
 * on the subscription metadata (`octree_price_migrated_at`). Any discount on
 * the subscription stays. The webhook then updates user_usage as for any
 * `customer.subscription.updated`.
 *
 *   npm run price-change:migrate              # dry run
 *   npm run price-change:migrate -- --apply   # move the eligible subscriptions
 *
 * Environment (from .env.local like the app): STRIPE_SECRET_KEY. Output
 * prints only the last six characters of subscription ids.
 */
import { parseArgs } from 'util';
import { loadEnvConfig } from '@next/env';
import Stripe from 'stripe';

import { formatUsd } from '@/lib/regional-pricing';
import { getOrCreatePrice } from '@/lib/stripe-prices';
import {
  PRICE_MIGRATED_KEY,
  PRICE_NOTICE_SENT_KEY,
  billingPeriodLabel,
  isoDate,
  migrateDecision,
  type PriceChangeAction,
} from '@/lib/subscription/price-migration';

loadEnvConfig(process.cwd());

function formatMoney(cents: number | null | undefined, currency: string | null | undefined): string {
  if (typeof cents !== 'number') return '?';
  const code = (currency ?? 'usd').toUpperCase();
  return code === 'USD' ? formatUsd(cents) : `${(cents / 100).toFixed(2)} ${code}`;
}

async function listActiveSubscriptions(stripe: Stripe): Promise<Stripe.Subscription[]> {
  const out: Stripe.Subscription[] = [];
  for await (const sub of stripe.subscriptions.list({ status: 'active', limit: 100, expand: ['data.items.data.price'] })) {
    out.push(sub);
  }
  return out;
}

async function main() {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
  const apply = Boolean(values.apply);
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    console.error('Missing environment variable: STRIPE_SECRET_KEY.');
    process.exit(1);
  }
  const stripe = new Stripe(stripeKey);
  const mode = stripeKey.includes('_live_') ? 'live' : 'test';
  const now = new Date();

  console.log(`${apply ? 'APPLY' : 'Dry run'}: moving existing subscribers to the current list prices (Stripe ${mode} mode, ${isoDate(now)})\n`);

  const subs = await listActiveSubscriptions(stripe);
  const rows = subs.map((sub) => ({ sub, item: sub.items.data[0], decision: migrateDecision(sub, now) }));

  const header = ['sub (last 6)', 'now', 'new', 'period', 'notice sent', 'action', 'reason'];
  const lines = rows.map(({ sub, item, decision }) => [
    sub.id.slice(-6),
    formatMoney(item?.price.unit_amount, item?.price.currency),
    decision.target ? formatUsd(decision.target.newAmountCents) : '-',
    billingPeriodLabel(item?.price.recurring),
    sub.metadata?.[PRICE_NOTICE_SENT_KEY] ?? '-',
    decision.action,
    decision.reason,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  console.log([fmt(header), `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`, ...lines.map(fmt)].join('\n'));

  const counts: Record<PriceChangeAction, number> = { notify: 0, migrate: 0, skip: 0, 'needs-owner': 0 };
  for (const r of rows) counts[r.decision.action] += 1;
  console.log(`\nSummary: ${rows.length} active subscriptions; migrate ${counts.migrate}, skip ${counts.skip}, needs-owner ${counts['needs-owner']}`);

  const toMigrate = rows.filter((r) => r.decision.action === 'migrate');
  if (!apply) {
    console.log('\nDry run: nothing written. Re-run with --apply to move the rows marked `migrate`.');
    return;
  }
  if (toMigrate.length === 0) {
    console.log('\nNothing to move.');
    return;
  }

  let moved = 0;
  let failed = 0;
  for (const { sub, item, decision } of toMigrate) {
    const target = decision.target!;
    try {
      const priceId = await getOrCreatePrice(target.lookupKey, stripe, target.tier);
      if (priceId === item.price.id) {
        console.log(`  ...${sub.id.slice(-6)} already on ${priceId}`);
        continue;
      }
      await stripe.subscriptions.update(sub.id, {
        items: [{ id: item.id, price: priceId }],
        proration_behavior: 'none',
        metadata: { [PRICE_MIGRATED_KEY]: isoDate(now) },
      });
      moved += 1;
      console.log(`  ...${sub.id.slice(-6)} -> ${formatUsd(target.newAmountCents)} per ${billingPeriodLabel(item.price.recurring)} from the next renewal`);
    } catch (error) {
      failed += 1;
      console.error(`  ...${sub.id.slice(-6)} FAILED:`, error instanceof Error ? error.message : error);
    }
  }
  console.log(`\nMoved ${moved}, failed ${failed}.`);
  if (failed) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
