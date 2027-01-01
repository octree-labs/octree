import { describe, it, expect } from 'vitest';

import { deliveryStateFromEvent, emailDeliveryState, type EmailReader } from '@/lib/email/delivery-status';
import { PLACEHOLDER_BUSINESS_DETAILS, getBusinessDetails } from '@/lib/business-details';

const reader = (answer: Awaited<ReturnType<EmailReader['emails']['get']>> | Error): EmailReader => ({
  emails: {
    get: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  },
});

describe('delivery state of a sent email', () => {
  it('maps every Resend last_event', () => {
    for (const event of ['delivered', 'opened', 'clicked', 'complained']) expect(deliveryStateFromEvent(event)).toBe('delivered');
    expect(deliveryStateFromEvent('bounced')).toBe('bounced');
    for (const event of ['queued', 'scheduled', 'sent', 'delivery_delayed']) expect(deliveryStateFromEvent(event)).toBe('pending');
    // Never left Resend: treated like a bounce (it did not reach the subscriber).
    expect(deliveryStateFromEvent('failed')).toBe('bounced');
    expect(deliveryStateFromEvent('canceled')).toBe('bounced');
    // On Resend's suppression list (an earlier bounce or spam complaint): not sent at all.
    expect(deliveryStateFromEvent('suppressed')).toBe('bounced');
    expect(deliveryStateFromEvent('something_new')).toBe('unknown');
    expect(deliveryStateFromEvent(null)).toBe('unknown');
  });

  it('reads it from emails.get', async () => {
    expect(await emailDeliveryState(reader({ data: { last_event: 'delivered' }, error: null }), 'em_1')).toBe('delivered');
    expect(await emailDeliveryState(reader({ data: { last_event: 'bounced' }, error: null }), 'em_1')).toBe('bounced');
  });

  it('not found, no id, or an error is unknown; a key that may only send is unreadable', async () => {
    expect(await emailDeliveryState(reader({ data: null, error: { name: 'not_found', message: 'Email not found', statusCode: 404 } }), 'em_1')).toBe('unknown');
    expect(await emailDeliveryState(reader({ data: null, error: null }), '')).toBe('unknown');
    expect(await emailDeliveryState(reader(new Error('network')), 'em_1')).toBe('unknown');
    expect(await emailDeliveryState(reader({ data: null, error: { name: 'rate_limit_exceeded', message: 'slow down', statusCode: 429 } }), 'em_1')).toBe('unknown');
    expect(await emailDeliveryState(reader({ data: null, error: { name: 'restricted_api_key', message: 'This API key is restricted to only send emails', statusCode: 401 } }), 'em_1')).toBe('unreadable');
    expect(await emailDeliveryState(reader({ data: null, error: { name: 'invalid_api_key', message: 'bad', statusCode: 403 } }), 'em_1')).toBe('unreadable');
  });
});

describe('business details', () => {
  it('needs the legal name and the postal address; the phone is optional', () => {
    expect(getBusinessDetails({} as NodeJS.ProcessEnv)).toBeNull();
    expect(getBusinessDetails({ BUSINESS_LEGAL_NAME: 'X' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(getBusinessDetails({ BUSINESS_POSTAL_ADDRESS: 'Y' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(getBusinessDetails({ BUSINESS_LEGAL_NAME: ' X ', BUSINESS_POSTAL_ADDRESS: 'Y', BUSINESS_PHONE: ' ' } as unknown as NodeJS.ProcessEnv)).toEqual({ legalName: 'X', postalAddress: 'Y', phone: null });
    expect(getBusinessDetails({ BUSINESS_LEGAL_NAME: 'X', BUSINESS_POSTAL_ADDRESS: 'Y', BUSINESS_PHONE: '1' } as unknown as NodeJS.ProcessEnv)?.phone).toBe('1');
  });

  it('has placeholders for the preview', () => {
    expect(PLACEHOLDER_BUSINESS_DETAILS.legalName).toMatch(/BUSINESS_LEGAL_NAME/);
  });
});
