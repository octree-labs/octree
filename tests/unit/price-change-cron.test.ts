// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const routeMocks = vi.hoisted(() => ({ run: vi.fn(), ops: vi.fn() }));
vi.mock('@/lib/stripe', () => ({ stripe: {} }));
vi.mock('@/lib/ops/alert-email', () => ({ sendOpsEmail: routeMocks.ops }));
vi.mock('@/lib/subscription/price-migration-run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/subscription/price-migration-run')>()),
  runPriceMigration: routeMocks.run,
}));

const ENV = { ...process.env };

describe('GET /api/cron/price-change-migrate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'cron-secret';
    routeMocks.ops.mockResolvedValue({ sent: true, to: 'owner', id: 'em_1' });
  });
  afterEach(() => {
    process.env = { ...ENV };
  });
  const auth = { headers: { Authorization: 'Bearer cron-secret' } };
  const report = (over: Partial<{ moved: number; failed: number; apply: boolean }>) => ({
    date: '2027-01-07', apply: true, rows: [], counts: { notify: 0, migrate: 0, skip: 11, 'needs-owner': 0 }, moved: 0, failed: 0, ...over,
  });

  it('requires the cron secret', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    expect((await GET(new Request('https://x/api/cron/price-change-migrate'))).status).toBe(401);
    expect(routeMocks.run).not.toHaveBeenCalled();
  });

  it('applies by default, and stays quiet when nothing was due', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    routeMocks.run.mockResolvedValue(report({}));
    const res = await GET(new Request('https://x/api/cron/price-change-migrate', auth));
    expect(res.status).toBe(200);
    expect(routeMocks.run).toHaveBeenCalledWith(expect.objectContaining({ apply: true }));
    expect(routeMocks.ops).not.toHaveBeenCalled();
  });

  it('emails the owner when subscriptions moved, and ?dry=1 neither writes nor emails', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    routeMocks.run.mockResolvedValue(report({ moved: 7 }));
    await GET(new Request('https://x/api/cron/price-change-migrate', auth));
    expect(routeMocks.ops).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringContaining('7 moved') }));

    routeMocks.ops.mockClear();
    routeMocks.run.mockResolvedValue(report({ moved: 7, apply: false }));
    await GET(new Request('https://x/api/cron/price-change-migrate?dry=1', auth));
    expect(routeMocks.run).toHaveBeenLastCalledWith(expect.objectContaining({ apply: false }));
    expect(routeMocks.ops).not.toHaveBeenCalled();
  });

  it('answers 500 (so Vercel flags the run) when a move failed', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    routeMocks.run.mockResolvedValue(report({ moved: 6, failed: 1 }));
    expect((await GET(new Request('https://x/api/cron/price-change-migrate', auth))).status).toBe(500);
    expect(routeMocks.ops).toHaveBeenCalled();
  });

  it('a report email that fails to send does not turn finished moves into a failed run', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    routeMocks.run.mockResolvedValue(report({ moved: 7 }));
    routeMocks.ops.mockRejectedValueOnce(new Error('resend down'));
    const res = await GET(new Request('https://x/api/cron/price-change-migrate', auth));
    expect(res.status).toBe(200);
    expect((await res.json()).email).toEqual({ sent: false, reason: 'resend down' });
    expect(routeMocks.ops).toHaveBeenCalledTimes(1);
  });

  it('emails the owner and answers 500 when the pass itself throws', async () => {
    const { GET } = await import('@/app/api/cron/price-change-migrate/route');
    routeMocks.run.mockRejectedValue(new Error('Stripe <down>'));
    const res = await GET(new Request('https://x/api/cron/price-change-migrate', auth));
    expect(res.status).toBe(500);
    expect(routeMocks.ops).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringContaining('failed'), html: expect.stringContaining('Stripe &#60;down&#62;') }));
  });

  it('is scheduled daily in vercel.json', () => {
    const config = JSON.parse(readFileSync(join(__dirname, '../../vercel.json'), 'utf8'));
    expect(config.crons).toContainEqual({ path: '/api/cron/price-change-migrate', schedule: expect.stringMatching(/^\d+ \d+ \* \* \*$/) });
  });
});
