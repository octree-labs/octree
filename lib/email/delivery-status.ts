/**
 * Was an email delivered? Reads the state Resend holds for a sent message
 * (`emails.get(id)`, field `last_event`) and folds it into five states the
 * price-change job acts on:
 *
 *   delivered   delivered, opened, clicked, complained (it reached the inbox)
 *   bounced     bounced; also failed, canceled and suppressed (the recipient
 *               is on Resend's suppression list), which mean it never left
 *   pending     queued, scheduled, sent, delivery_delayed
 *   unknown     no such message, an empty id, a rate limit, or anything else
 *   unreadable  the API key may not read email (Resend keys can be send-only)
 *
 * Only `bounced` blocks anything; the rest are reported.
 *
 * Resend holds this state for 30 days (its "Data Retention"); after that a
 * message reads as `unknown`. The price-change job therefore records a
 * bounce on the subscription when it reads one
 * (lib/subscription/price-migration-run.ts).
 */

export type DeliveryState = 'delivered' | 'bounced' | 'pending' | 'unknown' | 'unreadable';

/** The slice of the Resend client this needs; faked in tests. */
export interface EmailReader {
  emails: {
    get(id: string): Promise<{
      data: { last_event?: string | null } | null;
      error: { name?: string | null; message?: string | null; statusCode?: number | null } | null;
    }>;
  };
}

const BY_EVENT: Record<string, DeliveryState> = {
  delivered: 'delivered',
  opened: 'delivered',
  clicked: 'delivered',
  complained: 'delivered',
  bounced: 'bounced',
  failed: 'bounced',
  canceled: 'bounced',
  suppressed: 'bounced',
  queued: 'pending',
  scheduled: 'pending',
  sent: 'pending',
  delivery_delayed: 'pending',
};

export function deliveryStateFromEvent(event: string | null | undefined): DeliveryState {
  return (event && BY_EVENT[event]) || 'unknown';
}

/** Error names Resend answers when the key cannot read (send-only, revoked, missing). */
const UNREADABLE_ERRORS = new Set(['restricted_api_key', 'invalid_api_key', 'missing_api_key', 'invalid_access']);

export async function emailDeliveryState(reader: EmailReader, id: string | null | undefined): Promise<DeliveryState> {
  if (!id) return 'unknown';
  try {
    const { data, error } = await reader.emails.get(id);
    if (error) {
      if (error.name && UNREADABLE_ERRORS.has(error.name)) return 'unreadable';
      if (error.statusCode === 401 || error.statusCode === 403) return 'unreadable';
      return 'unknown';
    }
    return deliveryStateFromEvent(data?.last_event);
  } catch {
    return 'unknown';
  }
}

/**
 * The checker the price-change job uses by default: the app's Resend client,
 * loaded only when needed (lib/email/client.ts builds it on import). No key:
 * everything is `unreadable`.
 */
export async function resendDeliveryChecker(): Promise<(id: string | null | undefined) => Promise<DeliveryState>> {
  if (!process.env.RESEND_API_KEY) return async () => 'unreadable';
  const { resend } = await import('./client');
  return (id) => emailDeliveryState(resend as unknown as EmailReader, id);
}
