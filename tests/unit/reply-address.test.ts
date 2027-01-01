// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

import { configuredReplyAddress } from '@/lib/email/addresses';
import { checkReplyAddress, type MxLookup } from '@/lib/email/reply-address';

const env = (value?: string, extra: Record<string, string> = {}) => ({ ...extra, ...(value === undefined ? {} : { EMAIL_REPLY_TO: value }) }) as unknown as NodeJS.ProcessEnv;
const dnsError = (code: string) => Object.assign(new Error(`queryMx ${code}`), { code });
const servers: MxLookup = async () => [{ exchange: 'mx1.mail.example', priority: 10 }];

describe('checkReplyAddress', () => {
  it('refuses when no reply address was set on purpose, whatever the defaults are', async () => {
    const lookup = vi.fn(servers);
    // OPS_ALERT_EMAIL is the default Reply-To elsewhere; it does not count here.
    const withDefault = env(undefined, { OPS_ALERT_EMAIL: 'owner@mail.example' });
    await expect(checkReplyAddress(withDefault, lookup)).resolves.toEqual({ ok: false, problem: 'reply address not configured (EMAIL_REPLY_TO)' });
    await expect(checkReplyAddress(env('   '), lookup)).resolves.toMatchObject({ ok: false });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('accepts an address whose domain publishes mail servers, and returns it trimmed', async () => {
    const lookup = vi.fn(servers);
    await expect(checkReplyAddress(env(' Founder@Mail.Example '), lookup)).resolves.toEqual({ ok: true, address: 'Founder@Mail.Example' });
    expect(lookup).toHaveBeenCalledWith('mail.example');
  });

  it('refuses a domain with no mail servers: no MX records, no such domain, or a null MX', async () => {
    const problem = 'replies cannot be delivered: web-only.example publishes no mail servers (EMAIL_REPLY_TO)';
    for (const lookup of [
      async () => { throw dnsError('ENODATA'); },
      async () => { throw dnsError('ENOTFOUND'); },
      async () => [],
      async () => [{ exchange: '.', priority: 0 }],
      async () => [{ exchange: '', priority: 0 }],
    ] as MxLookup[]) {
      await expect(checkReplyAddress(env('founder@web-only.example'), lookup)).resolves.toEqual({ ok: false, problem });
    }
  });

  it('does not look a settled answer up twice', async () => {
    const lookup = vi.fn<MxLookup>(async () => { throw dnsError('ENODATA'); });
    await checkReplyAddress(env('founder@web-only.example'), lookup);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('tries a failed lookup once more, and refuses for the day when it fails again', async () => {
    const flaky = vi.fn<MxLookup>().mockRejectedValueOnce(dnsError('ETIMEOUT')).mockImplementation(servers);
    await expect(checkReplyAddress(env('founder@mail.example'), flaky)).resolves.toEqual({ ok: true, address: 'founder@mail.example' });
    expect(flaky).toHaveBeenCalledTimes(2);

    const down = vi.fn<MxLookup>(async () => { throw dnsError('ESERVFAIL'); });
    const result = await checkReplyAddress(env('founder@mail.example'), down);
    expect(result).toEqual({ ok: false, problem: 'could not look up the mail servers of mail.example (ESERVFAIL); the next run tries again (EMAIL_REPLY_TO)' });
    expect(down).toHaveBeenCalledTimes(2);
  });

  it('refuses something that is not an email address, without a lookup', async () => {
    const lookup = vi.fn(servers);
    for (const value of ['founder', 'founder@localhost', 'Founder <founder@mail.example>', 'a@b@mail.example', 'founder@mail.example, other@mail.example']) {
      await expect(checkReplyAddress(env(value), lookup), value).resolves.toEqual({ ok: false, problem: 'EMAIL_REPLY_TO is not an email address' });
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never puts the address itself in a problem, only its domain', async () => {
    const result = await checkReplyAddress(env('someone.private@web-only.example'), async () => []);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('someone.private');
  });
});

describe('configuredReplyAddress', () => {
  it('is EMAIL_REPLY_TO trimmed, or null', () => {
    expect(configuredReplyAddress(env(' replies@mail.example '))).toBe('replies@mail.example');
    expect(configuredReplyAddress(env(''))).toBeNull();
    expect(configuredReplyAddress(env())).toBeNull();
  });
});
