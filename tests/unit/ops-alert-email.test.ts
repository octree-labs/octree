// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ resend: { emails: { send: mocks.send } }, FROM_ADDRESS: 'Octree <from@mail.example>' }));

import { sendOpsEmail } from '@/lib/ops/alert-email';

const ENV = { ...process.env };
const message = { subject: 'Refund owed', html: '<p>details</p>' };
const recipients = () => mocks.send.mock.calls.map((call) => call[0].to);

describe('sendOpsEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RESEND_API_KEY = 're_test';
    process.env.OPS_ALERT_EMAIL = 'owner@mail.example';
    mocks.send.mockImplementation(async ({ to }: { to: string }) => ({ data: { id: `em_${to}` }, error: null }));
  });
  afterEach(() => {
    process.env = { ...ENV };
  });

  it('sends to the owner address alone by default', async () => {
    await expect(sendOpsEmail(message)).resolves.toEqual({ sent: true, to: 'owner@mail.example', id: 'em_owner@mail.example' });
    expect(recipients()).toEqual(['owner@mail.example']);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ from: 'Octree <from@mail.example>', subject: 'Refund owed', html: '<p>details</p>' });
  });

  it('with a second inbox, sends one email per address, the second inbox first', async () => {
    const result = await sendOpsEmail({ ...message, alsoTo: ' replies@inbox.example ' });
    expect(recipients()).toEqual(['replies@inbox.example', 'owner@mail.example']);
    expect(result).toEqual({ sent: true, to: 'replies@inbox.example', id: 'em_replies@inbox.example' });
  });

  it('sends once when both are the same address, whatever the case', async () => {
    await sendOpsEmail({ ...message, alsoTo: 'Owner@Mail.Example' });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('counts as sent when one address is refused or the call throws, and still tries the other', async () => {
    mocks.send.mockImplementation(async ({ to }: { to: string }) =>
      to === 'owner@mail.example' ? { data: null, error: { message: 'recipient suppressed' } } : { data: { id: 'em_ok' }, error: null }
    );
    await expect(sendOpsEmail({ ...message, alsoTo: 'replies@inbox.example' })).resolves.toEqual({ sent: true, to: 'replies@inbox.example', id: 'em_ok' });
    expect(mocks.send).toHaveBeenCalledTimes(2);

    mocks.send.mockReset();
    mocks.send.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce({ data: { id: 'em_owner' }, error: null });
    await expect(sendOpsEmail({ ...message, alsoTo: 'replies@inbox.example' })).resolves.toEqual({ sent: true, to: 'owner@mail.example', id: 'em_owner' });
  });

  it('is not sent, with the last reason, when every address is refused', async () => {
    mocks.send.mockResolvedValue({ data: null, error: { message: 'rate limited' } });
    await expect(sendOpsEmail({ ...message, alsoTo: 'replies@inbox.example' })).resolves.toEqual({ sent: false, reason: 'rate limited' });
  });

  it('reaches the second inbox when no owner address is set, and skips without any address or key', async () => {
    delete process.env.OPS_ALERT_EMAIL;
    await expect(sendOpsEmail({ ...message, alsoTo: 'replies@inbox.example' })).resolves.toMatchObject({ sent: true, to: 'replies@inbox.example' });

    mocks.send.mockClear();
    await expect(sendOpsEmail(message)).resolves.toEqual({ sent: false, reason: 'OPS_ALERT_EMAIL is not set' });
    await expect(sendOpsEmail({ ...message, alsoTo: '  ' })).resolves.toEqual({ sent: false, reason: 'OPS_ALERT_EMAIL is not set' });

    process.env.OPS_ALERT_EMAIL = 'owner@mail.example';
    delete process.env.RESEND_API_KEY;
    await expect(sendOpsEmail(message)).resolves.toEqual({ sent: false, reason: 'RESEND_API_KEY is not set' });
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
