// useoctree.com is verified in Resend for sending (DKIM, SPF). Receiving is a
// separate matter: it depends on the domain's own MX records, which the app
// does not control, so never assume a reply to the From address is delivered
// (see replyToAddress below and lib/email/reply-address.ts).
export const FROM_ADDRESS = 'Basil from Octree <basil@useoctree.com>';

/**
 * Where replies to customer email land. The owner's inbox is already the
 * ops-alert recipient, so it is the default; EMAIL_REPLY_TO overrides it.
 * Undefined keeps Resend's default (replies go to the From address).
 *
 * Nothing checks these defaults. An email that tells the reader to reply
 * (the price-change notice and follow-up) is sent only when EMAIL_REPLY_TO
 * is set on purpose and its domain receives mail: lib/email/reply-address.ts.
 *
 * Kept apart from lib/email/client.ts, which builds the Resend client when
 * it loads, so code that only needs the addresses does not need a key.
 */
export function replyToAddress(): string | undefined {
  return process.env.EMAIL_REPLY_TO || process.env.OPS_ALERT_EMAIL || undefined;
}

/** The inbox set on purpose for customer replies (EMAIL_REPLY_TO), or null. */
export function configuredReplyAddress(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.EMAIL_REPLY_TO?.trim() || null;
}
