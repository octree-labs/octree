import { describe, it, expect } from 'vitest';

import { priceChangeNoticeEmail } from '@/lib/email/lifecycle';

describe('priceChangeNoticeEmail', () => {
  const email = priceChangeNoticeEmail({
    currentPrice: '$9.99',
    newPrice: '$29.97',
    period: 'month',
    effectiveDate: 'January 7, 2027',
    billingUrl: 'https://app.useoctree.com/settings',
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
