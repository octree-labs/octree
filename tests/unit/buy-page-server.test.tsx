import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * app/buy/page.tsx: the server render decides the offer. Without `?offer=`
 * a first-time buyer gets the first-purchase offer; an explicit `?offer=`
 * (an email link) is shown to a first-time buyer only, because checkout
 * applies it to nobody else; a signed-out (or lapsed) session renders the
 * page without an offer; the lookup asks no Stripe API.
 */

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  usageRow: vi.fn(),
  sessionFrom: vi.fn(),
  adminFrom: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock('@/lib/stripe', () => ({
  stripe: new Proxy({}, { get: () => { throw new Error('/buy must not call Stripe'); } }),
}));
vi.mock('@/app/buy/buy-page-client', () => ({ BuyPageClient: () => null }));

import BuyPage from '@/app/buy/page';

function freeRow() {
  return {
    is_pro: false,
    subscription_status: 'inactive',
    stripe_customer_id: null,
    stripe_subscription_id: null,
    current_period_end: null,
    edit_credits: 0,
    generation_credits: 0,
  };
}

async function renderProps(params: Record<string, string> = {}) {
  const element = (await BuyPage({ searchParams: Promise.resolve(params) })) as any;
  return element.props as { plan: unknown; offer: unknown; autoOffer: unknown };
}

describe('/buy server render', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageRow.mockResolvedValue({ data: freeRow(), error: null });
    mocks.sessionFrom.mockImplementation(() => ({
      select: () => ({ eq: () => ({ maybeSingle: mocks.usageRow }) }),
    }));
    mocks.adminFrom.mockImplementation(() => ({
      select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
    }));
    mocks.createClient.mockResolvedValue({ auth: { getUser: mocks.getUser }, from: mocks.sessionFrom });
    mocks.createAdminClient.mockReturnValue({ from: mocks.adminFrom });
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'new@example.com' } }, error: null });
  });

  it('auto-offers to a never-paid user: auth, one user_usage read, three ledger reads', async () => {
    expect(await renderProps()).toEqual({ plan: null, offer: null, autoOffer: 'welcome30' });
    expect(mocks.getUser).toHaveBeenCalledTimes(1);
    expect(mocks.sessionFrom).toHaveBeenCalledTimes(1);
    // credit_purchases, generation_purchases, project_export_unlocks.
    expect(mocks.adminFrom).toHaveBeenCalledTimes(3);
  });

  it('an explicit ?offer= is shown to a first-time buyer, and wins over the auto offer', async () => {
    expect(await renderProps({ offer: 'welcome30' })).toEqual({ plan: null, offer: 'welcome30', autoOffer: null });
    // The link in an email sent before the offer changed keeps its 50%.
    expect(await renderProps({ offer: 'welcome50' })).toEqual({ plan: null, offer: 'welcome50', autoOffer: null });
  });

  it('an explicit ?offer= is dropped for someone who has bought before: no banner checkout would not honour', async () => {
    mocks.usageRow.mockResolvedValue({ data: { ...freeRow(), stripe_customer_id: 'cus_1' }, error: null });
    expect(await renderProps({ offer: 'welcome50' })).toEqual({ plan: null, offer: null, autoOffer: null });

    // A one-off purchase on record counts too (the ledgers).
    mocks.usageRow.mockResolvedValue({ data: freeRow(), error: null });
    mocks.adminFrom.mockImplementation(() => ({
      select: () => ({ eq: () => ({ limit: async () => ({ data: [{ id: 'purchase_1' }], error: null }) }) }),
    }));
    expect(await renderProps({ offer: 'welcome30' })).toEqual({ plan: null, offer: null, autoOffer: null });
  });

  it('keeps an explicit ?offer= when the rule could not be read: checkout decides then', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.usageRow.mockResolvedValue({ data: null, error: { message: 'boom' } });
    expect(await renderProps({ offer: 'welcome30' })).toEqual({ plan: null, offer: 'welcome30', autoOffer: null });
  });

  it('with the offer switched off, a link still shows its discount to a first-time buyer and nothing is auto-offered', async () => {
    vi.stubEnv('FIRST_PURCHASE_OFFER_ENABLED', 'false');
    try {
      expect(await renderProps()).toEqual({ plan: null, offer: null, autoOffer: null });
      expect(await renderProps({ offer: 'welcome50' })).toEqual({ plan: null, offer: 'welcome50', autoOffer: null });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('ignores an unknown offer id', async () => {
    expect(await renderProps({ offer: 'free-forever' })).toEqual({ plan: null, offer: null, autoOffer: 'welcome30' });
  });

  it('renders without an offer for a signed-out session', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'no session' } });
    expect(await renderProps()).toEqual({ plan: null, offer: null, autoOffer: null });
    expect(mocks.sessionFrom).not.toHaveBeenCalled();
    expect(mocks.createAdminClient).not.toHaveBeenCalled();
  });

  it('never throws: a failing client or admin client is no offer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.createClient.mockRejectedValueOnce(new Error('cookies unavailable'));
    expect((await renderProps()).autoOffer).toBeNull();

    mocks.createAdminClient.mockImplementationOnce(() => {
      throw new Error('no service role key');
    });
    expect((await renderProps()).autoOffer).toBeNull();
  });

  it('no auto offer for a user with credits; the ledgers and admin client are not touched', async () => {
    mocks.usageRow.mockResolvedValue({ data: { ...freeRow(), edit_credits: 10 }, error: null });
    expect((await renderProps({ plan: 'monthly' }))).toEqual({ plan: 'monthly', offer: null, autoOffer: null });
    expect(mocks.createAdminClient).not.toHaveBeenCalled();
  });
});
