import { SUPPORT_EMAIL } from '@/data/constants';

// useoctree.com is the fully verified Resend domain (DKIM, SPF and
// receiving). useoctree.online, the previous sender, never completed its
// receiving record, so replies to anything sent from it bounced.
export const FROM_ADDRESS = 'Basil from Octree <basil@useoctree.com>';

/**
 * Where replies to customer email land. The owner's inbox is already the
 * ops-alert recipient, so it is the default; EMAIL_REPLY_TO overrides it.
 * Undefined keeps Resend's default (replies go to the From address).
 *
 * Kept apart from lib/email/client.ts, which builds the Resend client when
 * it loads, so code that only needs the addresses (the price-change
 * follow-up names the reply-to address in its body) does not need a key.
 */
export function replyToAddress(): string | undefined {
  return process.env.EMAIL_REPLY_TO || process.env.OPS_ALERT_EMAIL || undefined;
}

/**
 * The provider's address as printed in a customer email: EMAIL_REPLY_TO when
 * it is set for customers to write to, else the public support address (the
 * one on the Terms and the Refund Policy). Never OPS_ALERT_EMAIL: that is
 * where replies are delivered, but it is the owner's inbox for alerts, not
 * an address to print.
 */
export function providerEmailForDisplay(): string {
  return process.env.EMAIL_REPLY_TO || SUPPORT_EMAIL;
}
