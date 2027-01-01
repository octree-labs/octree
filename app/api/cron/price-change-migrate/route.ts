import { NextResponse } from 'next/server';

import { stripe } from '@/lib/stripe';
import { configuredReplyAddress } from '@/lib/email/addresses';
import { isCronRequestAuthorized } from '@/lib/ops/config';
import { sendOpsEmail } from '@/lib/ops/alert-email';
import { migrationNeedsReport, migrationSummary, migrationTable, runPriceMigration } from '@/lib/subscription/price-migration-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Daily (scheduled in `vercel.json`), the price-change pass
 * (lib/subscription/price-migration-run.ts), in two steps:
 *
 *   1. follow-up  emails each notified subscriber whose next renewal is in
 *                 its window a follow-up naming that renewal date
 *   2. move       moves to the current list price only subscriptions whose
 *                 first notice is 30+ days old on that renewal and that have
 *                 an in-window follow-up for it
 *
 * Idempotent: stamps on each subscription mean one follow-up per renewal
 * and one move. On most days this lists, finds nothing due, and exits
 * without an email. When something was sent, moved, deferred, blocked,
 * bounced or failed, the owner gets the table at OPS_ALERT_EMAIL and at
 * the customer-reply inbox, EMAIL_REPLY_TO (ids by their last six
 * characters, no email addresses). `?dry=1` decides both
 * steps without sending or writing (and without email).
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
    const failed = report.failed + report.remindersFailed;
    if (!dry && migrationNeedsReport(report)) {
      // The sends and moves are done by now; a report that fails to send is not a failed run.
      email = await sendOpsEmail({
        subject: `Octree price change: ${report.remindersSent} follow-ups sent, ${report.moved} moved, ${failed} failed (${report.date})`,
        html: `<p>${summary}</p><pre style="font:12px/1.4 ui-monospace,monospace">${escapeHtml(migrationTable(report))}</pre>`,
        // Also to the customer-reply inbox: nothing checks OPS_ALERT_EMAIL, and a report nobody gets hides a blocked run.
        alsoTo: configuredReplyAddress(),
      }).catch((emailError) => {
        console.error('[price-change] report email not sent:', emailError);
        return { sent: false as const, reason: emailError instanceof Error ? emailError.message : String(emailError) };
      });
    }
    return NextResponse.json({
      date: report.date,
      apply: report.apply,
      summary,
      moved: report.moved,
      failed: report.failed,
      remindersSent: report.remindersSent,
      remindersFailed: report.remindersFailed,
      bounced: report.bounced,
      businessConfigured: report.businessConfigured,
      replyProblem: report.replyProblem,
      counts: report.counts,
      reminderCounts: report.reminderCounts,
      rows: report.rows.map((r) => ({
        suffix: r.suffix,
        renewalDate: r.renewalDate,
        noticeDelivery: r.noticeDelivery,
        reminder: { action: r.reminder.action, reason: r.reminder.reason, result: r.reminderResult, error: r.reminderError },
        reminderDelivery: r.reminderDelivery,
        action: r.decision.action,
        reason: r.decision.reason,
        result: r.result,
        error: r.error,
      })),
      email,
    }, { status: failed > 0 ? 500 : 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[price-change] migration cron failed:', error);
    if (!dry) {
      await sendOpsEmail({
        subject: 'Octree price change: daily pass failed',
        html: `<p>The daily price-change pass (follow-ups and moves) did not complete; it retries tomorrow. Error:</p><pre>${escapeHtml(message)}</pre>`,
        alsoTo: configuredReplyAddress(),
      }).catch((emailError) => console.error('[price-change] failure email not sent:', emailError));
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
