import { describe, it, expect, vi } from 'vitest';

import { sendLifecycleBatch, sendLifecycleEmail, unsubscribeHeaders, type LifecycleSendDeps } from '@/lib/lifecycle/send';
import { SCHEDULED_LIFECYCLE_TEMPLATES, renderLifecycleTemplate } from '@/lib/email/lifecycle';
import { withEmailUtm } from '@/lib/email/lifecycle/layout';

function deps(overrides: Partial<LifecycleSendDeps> = {}) {
  const sent: Array<{ to: string; subject: string; headers: Record<string, string> }> = [];
  const claims: string[] = [];
  const marked: string[] = [];
  const failed: string[] = [];
  const capture = vi.fn();
  const d: LifecycleSendDeps = {
    mayEmail: async () => true,
    throttleMs: 0,
    mailer: {
      async send(input) {
        sent.push({ to: input.to, subject: input.subject, headers: input.headers });
        return { id: 'msg_1', error: null };
      },
    },
    ledger: {
      async claim({ userId, template }) {
        const key = `${userId}:${template}`;
        if (claims.includes(key)) return false;
        claims.push(key);
        return true;
      },
      async markSent({ userId, template, resendId }) {
        marked.push(`${userId}:${template}:${resendId}`);
      },
      async markFailed({ userId, template, error }) {
        failed.push(`${userId}:${template}:${error}`);
      },
      async markSkipped() {},
    },
    capture,
    appUrl: 'https://app.example.com',
    toolsUrl: 'https://tools.example.com',
    unsubscribeUrl: (userId) => `https://app.example.com/api/email/unsubscribe?token=${userId}`,
    ...overrides,
  };
  return { d, sent, claims, marked, failed, capture };
}

const candidate = { userId: 'u1', email: 'a@example.com', template: 'welcome' as const, eligibleSince: 0 };

describe('sendLifecycleEmail', () => {
  it('claims the row, sends with one-click unsubscribe headers, stores the id and captures the event', async () => {
    const { d, sent, claims, marked, capture } = deps();
    const result = await sendLifecycleEmail(candidate, d);
    expect(result).toEqual({ userId: 'u1', template: 'welcome', sent: true, resendId: 'msg_1' });
    expect(claims).toEqual(['u1:welcome']);
    expect(marked).toEqual(['u1:welcome:msg_1']);
    expect(sent[0].to).toBe('a@example.com');
    expect(sent[0].subject).toBe('Start with a template');
    expect(sent[0].headers['List-Unsubscribe']).toBe('<https://app.example.com/api/email/unsubscribe?token=u1>');
    expect(sent[0].headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(capture).toHaveBeenCalledWith('u1', 'welcome');
  });

  it('does not send when the row was already claimed', async () => {
    const { d, sent } = deps();
    await sendLifecycleEmail(candidate, d);
    const second = await sendLifecycleEmail(candidate, d);
    expect(second).toEqual({ userId: 'u1', template: 'welcome', sent: false, reason: 'already sent' });
    expect(sent).toHaveLength(1);
  });

  it('records a Resend error on the claimed row without marking it sent or capturing an event', async () => {
    const { d, capture, marked, failed } = deps({
      mailer: { async send() { return { id: null, error: 'boom' }; } },
    });
    const result = await sendLifecycleEmail(candidate, d);
    expect(result).toEqual({ userId: 'u1', template: 'welcome', sent: false, reason: 'boom' });
    expect(failed).toEqual(['u1:welcome:boom']);
    expect(marked).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
  });

  it('re-checks consent at send time and leaves no ledger row when it is gone', async () => {
    const { d, sent, claims } = deps({ mayEmail: async ({ email }) => email !== 'a@example.com' });
    const result = await sendLifecycleEmail(candidate, d);
    expect(result).toEqual({ userId: 'u1', template: 'welcome', sent: false, reason: 'opted out' });
    expect(sent).toHaveLength(0);
    expect(claims).toHaveLength(0);
  });

  it('paces the batch by throttleMs', async () => {
    vi.useFakeTimers();
    try {
      const { d, sent } = deps({ throttleMs: 500 });
      const run = sendLifecycleBatch(
        [candidate, { ...candidate, userId: 'u2', email: 'b@example.com' }],
        d
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      await run;
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a throwing send does not stop the batch', async () => {
    const { d } = deps({
      mailer: {
        async send(input) {
          if (input.to === 'bad@example.com') throw new Error('network');
          return { id: 'ok', error: null };
        },
      },
    });
    const results = await sendLifecycleBatch(
      [
        { ...candidate, userId: 'u1', email: 'bad@example.com' },
        { ...candidate, userId: 'u2', email: 'good@example.com' },
      ],
      d
    );
    expect(results.map((r) => r.sent)).toEqual([false, true]);
  });
});

describe('lifecycle templates', () => {
  const input = {
    appUrl: 'https://app.example.com',
    toolsUrl: 'https://tools.example.com',
    unsubscribeUrl: 'https://app.example.com/api/email/unsubscribe?token=abc.def',
  };

  it.each(SCHEDULED_LIFECYCLE_TEMPLATES)('%s has a subject, one CTA and the unsubscribe link in both bodies', (template) => {
    const content = renderLifecycleTemplate(template, input);
    expect(content.subject.length).toBeGreaterThan(5);
    expect(content.html).toContain(input.unsubscribeUrl);
    expect(content.text).toContain(input.unsubscribeUrl);
    expect(content.html.match(/<img /g)).toHaveLength(1);
    expect(content.html).toContain('/email/octree-logo.png" width="28" height="28" alt="Octree"');
    expect(content.html.match(/border-radius:8px/g)).toHaveLength(1);
  });

  it('welcome links the three templates and the editor', () => {
    const { html, text } = renderLifecycleTemplate('welcome', input);
    for (const slug of ['jakes-resume', 'neurips-2027', 'thesis']) {
      expect(html).toContain(`https://tools.example.com/templates/${slug}`);
      expect(text).toContain(`https://tools.example.com/templates/${slug}`);
    }
    expect(html).toContain('href="https://app.example.com/?utm_source=lifecycle&amp;utm_medium=email&amp;utm_campaign=welcome"');
  });

  it('pro_inactive is short, un-salesy, and names the three two-minute things', () => {
    const { subject, text, html } = renderLifecycleTemplate('pro_inactive', input);
    expect(subject).toBe('Your Octree Pro plan is waiting');
    expect(text).toContain('.tex');
    expect(text).toContain('Fix with AI');
    expect(text).toContain('Export');
    expect(html).toContain('href="https://app.example.com/?utm_source=lifecycle&amp;utm_medium=email&amp;utm_campaign=pro_inactive"');
    for (const salesy of ['$', 'Upgrade', 'last chance', 'expires', 'hurry']) {
      expect(text).not.toContain(salesy);
    }
    expect(text.split(/\n\n/).length).toBeLessThanOrEqual(9);
  });

  describe('campaign tagging (withEmailUtm)', () => {
    it.each(SCHEDULED_LIFECYCLE_TEMPLATES)('%s tags every Octree link in both bodies and leaves the unsubscribe link alone', (template) => {
      const { html, text } = renderLifecycleTemplate(template, input);
      const hrefs = Array.from(html.matchAll(/href="([^"]+)"/g), (m) => m[1].replace(/&amp;/g, '&'));
      expect(hrefs.length).toBeGreaterThanOrEqual(2);
      for (const href of hrefs) {
        if (href === input.unsubscribeUrl) continue;
        expect(href).toContain(`utm_campaign=${template}`);
        expect(href).toContain('utm_source=lifecycle');
        expect(href).toContain('utm_medium=email');
      }
      expect(hrefs).toContain(input.unsubscribeUrl);
      expect(html).not.toContain(`${input.unsubscribeUrl}&utm`);
      // The text version links the same places.
      const textUrls = Array.from(text.matchAll(/https?:\/\/[^\s)]+/g), (m) => m[0]);
      for (const url of textUrls) {
        if (url === input.unsubscribeUrl) continue;
        expect(url).toContain(`utm_campaign=${template}`);
      }
    });

    it('appends to an existing query, keeps a fragment and never overwrites a utm already there', () => {
      expect(withEmailUtm('https://app.example.com/?upgrade=1', 'limit_hit')).toBe(
        'https://app.example.com/?upgrade=1&utm_source=lifecycle&utm_medium=email&utm_campaign=limit_hit'
      );
      expect(withEmailUtm('https://app.example.com/docs#top', 'day7')).toBe(
        'https://app.example.com/docs?utm_source=lifecycle&utm_medium=email&utm_campaign=day7#top'
      );
      expect(withEmailUtm('https://app.example.com/?utm_campaign=custom', 'day7')).toBe(
        'https://app.example.com/?utm_campaign=custom&utm_source=lifecycle&utm_medium=email'
      );
    });

    it('leaves Stripe-hosted pages and non-URLs as they are', () => {
      expect(withEmailUtm('https://checkout.stripe.com/c/pay/cs_1#fid', 'checkout_recovery')).toBe(
        'https://checkout.stripe.com/c/pay/cs_1#fid'
      );
      expect(withEmailUtm('https://invoice.stripe.com/i/in_1?s=ap', 'payment_failed')).toBe('https://invoice.stripe.com/i/in_1?s=ap');
      expect(withEmailUtm('mailto:basil@example.com', 'welcome')).toBe('mailto:basil@example.com');
      expect(withEmailUtm('not a url', 'welcome')).toBe('not a url');
    });
  });

  it('limit_hit and winback deep-link to the paywall', () => {
    expect(renderLifecycleTemplate('limit_hit', input).html).toContain('https://app.example.com/?upgrade=1');
    expect(renderLifecycleTemplate('winback', input).html).toContain('https://app.example.com/?upgrade=1');
    expect(renderLifecycleTemplate('limit_hit', input).text).toContain('$29.97/month');
    expect(renderLifecycleTemplate('limit_hit', input).text).toContain('500 AI edits');
  });

  it('builds RFC 8058 headers', () => {
    expect(unsubscribeHeaders('https://x/y?token=1')).toEqual({
      'List-Unsubscribe': '<https://x/y?token=1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });
});

describe('warm_lead_offer email', () => {
  const NOW = new Date('2026-10-21T14:30:00Z');
  const leadUser = (reason: string, feature: string) => ({
    userId: `lead-${reason}`,
    email: `${reason}@example.com`,
    createdAt: '2026-09-01T00:00:00Z',
    editCount: 0,
    dailyResetDate: null,
    isPro: false,
    subscriptionStatus: 'inactive',
    stripeCustomerId: null,
    role: null,
    firstProjectAt: '2026-09-02T00:00:00Z',
    subscriptionEndedAt: null,
    lastPaywallHit: { feature, reason, createdAt: '2026-10-20T12:00:00Z' },
  });

  it.each([
    ['daily_limit', 'ai-edit', "You hit the daily AI edit limit — here's 50% off your first month", 'the daily AI edit limit'],
    ['pro_feature', 'export', 'Your PDF is one step away — 50% off your first month', 'the paywall when exporting your PDF'],
    ['generate_quota', 'generate', 'Finish that document — 50% off your first month', 'the end of the free generation'],
    ['pro_feature', 'ats', 'Get your resume past the ATS — 50% off your first month', 'the paywall on the ATS analysis of your resume'],
  ])('renders the %s subject and line through the send path', async (reason, feature, subject, line) => {
    const { selectLifecycleCandidates } = await import('@/lib/lifecycle/select');
    const [candidate] = selectLifecycleCandidates({
      users: [leadUser(reason, feature)],
      suppressedEmails: [],
      optedOutUserIds: [],
      sent: [],
      enabledTemplates: ['warm_lead_offer'],
      now: NOW,
    }).toSend;
    expect(candidate.template).toBe('warm_lead_offer');

    const html: string[] = [];
    const text: string[] = [];
    const { d, sent, claims, capture } = deps({
      mailer: {
        async send(input) {
          sent.push({ to: input.to, subject: input.subject, headers: input.headers });
          html.push(input.html);
          text.push(input.text);
          return { id: 'msg_1', error: null };
        },
      },
    });
    const result = await sendLifecycleEmail(candidate, d);
    expect(result.sent).toBe(true);
    expect(claims).toEqual([`lead-${reason}:warm_lead_offer`]);
    expect(sent[0].subject).toBe(subject);
    expect(text[0]).toContain(`I saw you ran into ${line} yesterday.`);
    expect(text[0]).toContain('Use code WELCOME50 at checkout');
    expect(text[0]).toContain(
      'https://app.example.com/buy?offer=welcome50&utm_source=lifecycle&utm_campaign=warm_lead_offer&utm_medium=email'
    );
    expect(html[0]).toContain('Claim 50% off');
    expect(html[0]).toContain(`token=lead-${reason}`);
    expect(sent[0].headers['List-Unsubscribe']).toBe(`<https://app.example.com/api/email/unsubscribe?token=lead-${reason}>`);
    expect(capture).toHaveBeenCalledWith(`lead-${reason}`, 'warm_lead_offer');
  });

  it('renders without hit data too (export copy)', () => {
    const content = renderLifecycleTemplate('warm_lead_offer', {
      appUrl: 'https://app.example.com',
      toolsUrl: 'https://tools.example.com',
      unsubscribeUrl: 'https://app.example.com/u',
    });
    expect(content.subject).toBe('Your PDF is one step away — 50% off your first month');
    expect(content.text).toContain('recently');
  });
});
