/**
 * Step 2 of the 2026-12-08 Pro price increase for existing subscribers: the
 * price change itself, once the notice period has passed
 * (lib/subscription/price-migration.ts has the rules).
 *
 * Lists every active Stripe subscription and decides per subscription:
 *
 *   migrate      active, not cancelling, USD Octree Pro price below the new
 *                list price, notice recorded 30+ days ago, next renewal 30+
 *                days after the notice, and a follow-up naming that renewal
 *                sent inside its window (lib/subscription/price-migration.ts)
 *   skip         not active, cancels at period end, already moved, notice
 *                period not over yet, renewal before the notice period ends,
 *                no in-window follow-up for the next renewal yet, or not an
 *                Octree Pro plan
 *   needs-owner  no notice recorded (run price-change:notify first), non-USD
 *                legacy price, or more than one item. Never touched.
 *
 * Dry run by default; nothing is written. `--apply` moves each `migrate`
 * row's single item to the current list price for its plan and regional
 * tier (lib/stripe-prices.ts getOrCreatePrice), with `proration_behavior:
 * 'none'`, so the change is billed at the next renewal, and records the date
 * on the subscription metadata (`octree_price_migrated_at`). Any discount on
 * the subscription stays. The webhook then updates user_usage as for any
 * `customer.subscription.updated`. `--apply` also records on the
 * subscription a first notice or follow-up that Resend reports as bounced
 * (`octree_price_notice_bounced_id`, `octree_price_reminder_bounced_id`):
 * Resend holds delivery data for 30 days only, and a recorded bounce keeps
 * blocking the move after that.
 *
 *   npm run price-change:migrate              # dry run
 *   npm run price-change:migrate -- --apply   # move the eligible subscriptions
 *
 * This script runs only the move; it never sends the follow-up (that is
 * `npm run price-change:notify -- --remind`). The daily cron
 * (app/api/cron/price-change-migrate) runs both, so this script is for
 * checking or for running the move by hand.
 *
 * Environment (from .env.local like the app): STRIPE_SECRET_KEY, and
 * RESEND_API_KEY to check delivery (without it, delivery shows as
 * unreadable and does not block). Output
 * prints only the last six characters of subscription ids.
 */
// First on purpose: lib/stripe-config.ts picks live or test ids when it loads (scripts/load-env.ts).
import './load-env';
import { parseArgs } from 'util';
import Stripe from 'stripe';

import { migrationSummary, migrationTable, runPriceMigration } from '@/lib/subscription/price-migration-run';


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

  const report = await runPriceMigration({ stripe, apply, steps: { remind: false, move: true } });
  console.log(`${apply ? 'APPLY' : 'Dry run'}: moving existing subscribers to the current list prices (Stripe ${mode} mode, ${report.date})\n`);
  console.log(migrationTable(report));
  console.log(`\nSummary: ${migrationSummary(report)}`);
  if (!apply) {
    console.log('\nDry run: nothing written. Re-run with --apply to move the rows marked `migrate`. The daily cron (app/api/cron/price-change-migrate) does the same on its own.');
    return;
  }
  if (report.failed) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
