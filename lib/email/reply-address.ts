import { resolveMx } from 'node:dns/promises';

import { configuredReplyAddress } from '@/lib/email/addresses';

/**
 * The address a customer's reply has to reach, for the emails that tell the
 * reader to reply: the price-change notice ("Questions? Reply to this
 * email") and its follow-up ("reply to this email and I will cancel it for
 * you").
 *
 * Before this check, replies to the first notices could not be delivered:
 * they carried no reply address, and the sender's own domain published no
 * mail servers. The default reply address (the ops-alert inbox,
 * lib/email/addresses.ts) is no safer, because nothing checks it. So these
 * emails go out only when:
 *
 *   - EMAIL_REPLY_TO is set on purpose (the defaults do not count), and
 *   - its domain publishes mail servers (MX records).
 *
 * A mailbox that does not exist on a domain that does receive mail cannot
 * be told from here; the owner finds that out by writing to the address
 * once.
 */
export type ReplyAddress = { ok: true; address: string } | { ok: false; problem: string };

export type MxLookup = (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;

const ADDRESS = /^[^\s@<>]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/;

export async function checkReplyAddress(
  env: NodeJS.ProcessEnv = process.env,
  lookup: MxLookup = resolveMx
): Promise<ReplyAddress> {
  const address = configuredReplyAddress(env);
  if (!address) return { ok: false, problem: 'reply address not configured (EMAIL_REPLY_TO)' };
  const domain = ADDRESS.exec(address)?.[1]?.toLowerCase();
  if (!domain) return { ok: false, problem: 'EMAIL_REPLY_TO is not an email address' };

  const noServers = `replies cannot be delivered: ${domain} publishes no mail servers (EMAIL_REPLY_TO)`;
  // Tried twice: a resolver hiccup should not hold a follow-up back a day.
  let lastCode = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const records = await lookup(domain);
      // RFC 7505: a lone "." exchange says the domain accepts no mail.
      if (records.some((record) => record.exchange && record.exchange !== '.')) return { ok: true, address };
      return { ok: false, problem: noServers };
    } catch (error) {
      lastCode = String((error as NodeJS.ErrnoException)?.code ?? '');
      // The domain answers and has no MX, or does not exist: a settled answer, not a hiccup.
      if (lastCode === 'ENODATA' || lastCode === 'ENOTFOUND') return { ok: false, problem: noServers };
    }
  }
  return {
    ok: false,
    problem: `could not look up the mail servers of ${domain} (${lastCode || 'lookup failed'}); the next run tries again (EMAIL_REPLY_TO)`,
  };
}
