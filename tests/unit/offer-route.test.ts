import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  resolveOfferVariant: vi.fn(),
  introOffersForUser: vi.fn(),
  projectsCreatedLastWeek: vi.fn(),
  admin: { from: vi.fn() },
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser } }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin }));
vi.mock('@/lib/offer-v2/variant-server', () => ({ resolveOfferVariant: mocks.resolveOfferVariant }));
vi.mock('@/lib/offer-v2/proof-server', () => ({ projectsCreatedLastWeek: mocks.projectsCreatedLastWeek }));
vi.mock('@/lib/first-purchase-offer-server', () => ({ introOffersForUser: mocks.introOffersForUser }));

import { GET } from '@/app/api/offer/route';

const USER = { id: 'user-1', email: 'new@example.com', created_at: '2026-12-20T00:00:00Z' };
const FIRST_TIME = { firstPurchase: true, offer: 'welcome30', trialDays: 7 };
const RETURNING = { firstPurchase: false, offer: null, trialDays: 0 };

describe('GET /api/offer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: USER } });
    mocks.resolveOfferVariant.mockResolvedValue({ variant: 'control', enrolled: true });
    mocks.introOffersForUser.mockResolvedValue(FIRST_TIME);
    mocks.projectsCreatedLastWeek.mockResolvedValue(412);
  });

  it('401s a signed-out request and assigns nothing', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } });

    const res = await GET();

    expect(res.status).toBe(401);
    expect(mocks.resolveOfferVariant).not.toHaveBeenCalled();
    expect(mocks.introOffersForUser).not.toHaveBeenCalled();
  });

  it('control: the arm, that the experiment assigned it, and the trial; no proof query', async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ variant: 'control', enrolled: true, trial: { days: 7 } });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.projectsCreatedLastWeek).not.toHaveBeenCalled();
  });

  it('offer_v2: the same trial, plus the proof count', async () => {
    mocks.resolveOfferVariant.mockResolvedValue({ variant: 'offer_v2', enrolled: true });

    const res = await GET();

    await expect(res.json()).resolves.toEqual({
      variant: 'offer_v2',
      enrolled: true,
      trial: { days: 7 },
      proof: { count: 412 },
    });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('offer_v2 with the proof query failing: proof is null, the rest stands', async () => {
    mocks.resolveOfferVariant.mockResolvedValue({ variant: 'offer_v2', enrolled: true });
    mocks.projectsCreatedLastWeek.mockResolvedValue(null);

    const res = await GET();

    await expect(res.json()).resolves.toEqual({ variant: 'offer_v2', enrolled: true, trial: { days: 7 }, proof: null });
  });

  it.each(['control', 'offer_v2'] as const)('%s: an account that gets no trial is told trial: null', async (variant) => {
    mocks.resolveOfferVariant.mockResolvedValue({ variant, enrolled: true });
    mocks.introOffersForUser.mockResolvedValue(RETURNING);

    const body = await (await GET()).json();

    expect(body.trial).toBeNull();
    expect(body.variant).toBe(variant);
  });

  it('an account the experiment did not assign is reported as not enrolled, and still gets its trial', async () => {
    mocks.resolveOfferVariant.mockResolvedValue({ variant: 'control', enrolled: false });

    const res = await GET();

    await expect(res.json()).resolves.toEqual({ variant: 'control', enrolled: false, trial: { days: 7 } });
  });

  it('decides the trial for the signed-in user, with the service client created lazily', async () => {
    await GET();

    expect(mocks.resolveOfferVariant).toHaveBeenCalledWith(mocks.admin, USER);
    const [, getAdmin, user, now] = mocks.introOffersForUser.mock.calls[0];
    expect(user).toBe(USER);
    expect(getAdmin()).toBe(mocks.admin);
    expect(now).toBeInstanceOf(Date);
  });

  it('never fails the page: an error answers control with no trial', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.introOffersForUser.mockRejectedValue(new Error('boom'));

    const res = await GET();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ variant: 'control' });
    expect(body.trial).toBeUndefined();
  });
});
