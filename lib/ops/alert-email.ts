import { resend, FROM_ADDRESS } from '@/lib/email/client';
import { getOpsAlertEmail } from './config';

export type OpsEmailResult =
  | { sent: true; to: string; id: string | null }
  | { sent: false; reason: string };

/**
 * Sends an operational email to OPS_ALERT_EMAIL. Skips (without throwing)
 * when the address is not configured so the cron routes still return their
 * JSON payload in environments without an owner address.
 *
 * `alsoTo` is a second inbox for an alert that must not be lost: the refund
 * owed after a price increase and the price-change report also go to the
 * customer-reply inbox (EMAIL_REPLY_TO), which the price-change job checks
 * before it sends anything (lib/email/reply-address.ts). Nothing checks
 * OPS_ALERT_EMAIL, and a mistyped one fails silently. One email per address,
 * the checked one first, so an address the provider refuses does not take
 * the other down with it. `sent` is true when at least one went out.
 */
export async function sendOpsEmail(input: {
  subject: string;
  html: string;
  alsoTo?: string | null;
}): Promise<OpsEmailResult> {
  const owner = getOpsAlertEmail();
  const also = input.alsoTo?.trim() || null;
  const recipients = [also, owner]
    .filter((address): address is string => Boolean(address))
    .filter((address, index, all) => all.findIndex((other) => other.toLowerCase() === address.toLowerCase()) === index);
  if (!recipients.length) return { sent: false, reason: 'OPS_ALERT_EMAIL is not set' };
  if (!process.env.RESEND_API_KEY) {
    return { sent: false, reason: 'RESEND_API_KEY is not set' };
  }

  let first: OpsEmailResult | null = null;
  let reason = 'not sent';
  for (const to of recipients) {
    try {
      const { data, error } = await resend.emails.send({
        from: FROM_ADDRESS,
        to,
        subject: input.subject,
        html: input.html,
      });
      if (error) reason = error.message;
      else first ??= { sent: true, to, id: data?.id ?? null };
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  return first ?? { sent: false, reason };
}
