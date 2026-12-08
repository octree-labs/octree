import { NextResponse } from 'next/server';

import { stripe } from '@/lib/stripe';
import { isCronRequestAuthorized } from '@/lib/ops/config';
import { sendOpsEmail } from '@/lib/ops/alert-email';
import { migrationSummary, migrationTable, runPriceMigration } from '@/lib/subscription/price-migration-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * Daily: moves subscribers whose 30-day price-change notice has run out to
 * the current list price (lib/subscription/price-migration.ts). Scheduled
 * in `vercel.json`. Idempotent: each subscription carries a stamp once
 * moved, so on most days this lists, finds nothing due, and exits without
 * an email. When something moves or fails, the owner gets the table at
 * OPS_ALERT_EMAIL. `?dry=1` decides without writing (and without email).
 */
export async function GET(request: Request) {
  if (!isCronRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dry = new URL(request.url).searchParams.get('dry') === '1';

  try {
    const report = await runPriceMigration({ stripe, apply: !dry });
    const summary = migrationSummary(report);
    console.log(`[price-change] ${report.date}: ${summary}`);

    let email: Awaited<ReturnType<typeof sendOpsEmail>> | { sent: false; reason: string } = { sent: false, reason: 'nothing to report' };
    if (!dry && (report.moved > 0 || report.failed > 0 || report.counts['needs-owner'] > 0)) {
      email = await sendOpsEmail({
        subject: `Octree price change: ${report.moved} moved, ${report.failed} failed (${report.date})`,
        html: `<p>${summary}</p><pre style="font:12px/1.4 ui-monospace,monospace">${migrationTable(report)}</pre>`,
      });
    }
    return NextResponse.json({
      date: report.date,
      apply: report.apply,
      summary,
      moved: report.moved,
      failed: report.failed,
      counts: report.counts,
      rows: report.rows.map(({ suffix, decision, result, error }) => ({ suffix, action: decision.action, reason: decision.reason, result, error })),
      email,
    }, { status: report.failed > 0 ? 500 : 200 });
  } catch (error) {
    console.error('[price-change] migration cron failed:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
