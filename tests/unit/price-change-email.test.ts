import { describe, it, expect } from 'vitest';

import { priceChangeNoticeEmail } from '@/lib/email/lifecycle';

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
