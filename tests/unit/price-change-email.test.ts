import { describe, it, expect } from 'vitest';

import { priceChangeNoticeEmail, priceChangeReminderEmail } from '@/lib/email/lifecycle';

describe('priceChangeNoticeEmail', () => {
  const email = priceChangeNoticeEmail({
    currentPrice: '$9.99',
    newPrice: '$29.97',
    period: 'month',
    effectiveDate: 'January 7, 2027',
    billingUrl: 'https://app.useoctree.com/settings',
    annualAmountCents: 23700,
  });

  it('suggests the annual plan at the amount given, and leaves it out when none is given', () => {
    expect(email.text).toContain('$237 a year, about $19.75 a month');
    const regional = priceChangeNoticeEmail({
      currentPrice: '$5.99', newPrice: '$17.97', period: 'month', effectiveDate: 'January 7, 2027',
      billingUrl: 'https://app.useoctree.com/settings', annualAmountCents: 14100,
    });
    expect(regional.text).toContain('$141 a year, about $11.75 a month');
    expect(regional.text).not.toContain('$237');
    const annual = priceChangeNoticeEmail({
      currentPrice: '$79', newPrice: '$237', period: 'year', effectiveDate: 'January 7, 2027',
      billingUrl: 'https://app.useoctree.com/settings',
    });
    expect(annual.text).not.toMatch(/rather pay once a year/);
  });

  it('states both prices, the effective date and how to cancel', () => {
    expect(email.subject).toBe('A change to your Octree Pro price');
    for (const body of [email.html, email.text]) {
      expect(body).toContain('$9.99');
      expect(body).toContain('$29.97');
      expect(body).toContain('January 7, 2027');
      expect(body).toMatch(/cancel any time/i);
      expect(body).toContain('app.useoctree.com/settings');
    }
  });

  it('is an account notice: no unsubscribe link, and it says why', () => {
    expect(email.html).not.toMatch(/href="[^"]*unsubscribe/i);
    expect(email.text).not.toMatch(/unsubscribe/i);
    expect(email.text).toContain('active Octree Pro subscription');
    expect(email.text).toContain('no opt-out link');
  });
});

describe('priceChangeReminderEmail', () => {
  const input = {
    currentPrice: '$9.99',
    newPrice: '$29.97',
    period: 'month',
    renewalDate: 'January 15, 2027',
    noticeDate: 'December 8, 2026',
    billingUrl: 'https://app.example.com/settings',
    plansUrl: 'https://app.example.com/buy',
    refundPolicyUrl: 'https://app.example.com/refund-policy',
    termsUrl: 'https://www.example.com/terms',
    providerEmail: 'support@example.com',
    provider: { legalName: 'Example Legal Name Inc.', postalAddress: '1 Example Street, Example City', phone: '+1 555 0100' },
  };
  const email = priceChangeReminderEmail(input);

  it('has the subject with the renewal date', () => {
    expect(email.subject).toBe('Reminder: your Octree Pro price changes on January 15, 2027');
  });

  it('contains every required element, in the HTML and the text version', () => {
    const required: Array<string | RegExp> = [
      // Opening: a reminder of the change first sent on the notice date.
      /reminder of the price change I first wrote to you about on December 8, 2026/,
      // Facts.
      'Your plan renews on', 'January 15, 2027',
      /\$29\.97 per month \(US dollars\), plus tax where it applies/,
      /Price until then/, '$9.99 per month',
      // What happens if they do nothing.
      /If you do nothing, your plan renews on January 15, 2027, the card on file is charged \$29\.97, and it renews at that price every month until you cancel/,
      // How to say no.
      /cancel before January 15, 2027/, /Manage billing button/, /reply to this email/, /costs nothing/, /keep Pro until the end of the month you have already paid for/,
      // The refund promise.
      /cancel within 14 days of the first charge at the new price, I refund the unused part/,
      // Your agreement after the change.
      'Your agreement after the change',
      /Service/, /Octree Pro: the online LaTeX editor/,
      /\$29\.97 USD per month, charged in advance to the card on file on each renewal date, starting January 15, 2027/,
      /Any time from Billing; you keep access to the end of the period you paid for/,
      /As in the Refund Policy, plus the 14-day refund above/,
      'Example Legal Name Inc.', '1 Example Street, Example City', '+1 555 0100', 'support@example.com',
      /Nothing else in your agreement changes\./,
      // Closing.
      /Reply to this email and it reaches me, the founder, directly/,
    ];
    for (const body of [email.html, email.text]) {
      for (const element of required) {
        if (typeof element === 'string') expect(body).toContain(element.replace('&', '&amp;'));
        else expect(body).toMatch(element);
      }
    }
  });

  it('links the plans page, the Refund Policy, the Terms and Billing, and has the Manage billing button', () => {
    for (const url of ['app.example.com/buy', 'app.example.com/refund-policy', 'www.example.com/terms', 'app.example.com/settings']) {
      expect(email.html).toContain(url);
      expect(email.text).toContain(url);
    }
    expect(email.html).toContain('Manage billing');
  });

  it('is a billing notice: no opt-out link and no legal jargon', () => {
    expect(email.html).not.toMatch(/href="[^"]*unsubscribe/i);
    expect(email.text).not.toMatch(/unsubscribe/i);
    expect(email.text).toContain('no opt-out link');
    expect(email.text).not.toMatch(/statute|regulation|§|General Business Law|Consumer Protection Act|pursuant/i);
  });

  it('names the time zone once, next to the renewal date, when given one', () => {
    const zoned = priceChangeReminderEmail({ ...input, timeZoneLabel: 'Eastern Time' });
    expect(zoned.text).toContain('January 15, 2027 (Eastern Time)');
    expect(zoned.html).toContain('January 15, 2027 (Eastern Time)');
    expect(zoned.text.match(/Eastern Time/g)).toHaveLength(1);
    expect(zoned.subject).toBe('Reminder: your Octree Pro price changes on January 15, 2027');
    expect(email.text).not.toContain('Eastern Time');
  });

  it('says that replies to the first notice were lost only when told so', () => {
    expect(`${email.html}${email.text}`).not.toContain('did not reach me');
    const sorry = priceChangeReminderEmail({ ...input, earlierRepliesLost: true });
    for (const body of [sorry.html, sorry.text]) {
      expect(body).toContain('If you replied to that email and did not hear back, your reply did not reach me: its reply address was not working.');
      expect(body).toContain('I am sorry about that. Replies to this email do reach me.');
    }
    // Right after the sentence that names the first notice, before the facts.
    expect(sorry.text.indexOf('did not reach me')).toBeGreaterThan(sorry.text.indexOf('first wrote to you about'));
    expect(sorry.text.indexOf('did not reach me')).toBeLessThan(sorry.text.indexOf('Your plan renews on'));
  });

  it('leaves the phone out when none is configured', () => {
    const noPhone = priceChangeReminderEmail({ ...input, provider: { ...input.provider, phone: null } });
    expect(noPhone.text).not.toContain('Phone');
    expect(noPhone.text).toContain('1 Example Street, Example City');
  });
});
