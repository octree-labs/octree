import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { PaywallDialog } from '@/components/subscription/paywall-dialog';
import { PaywallActions, usePaywallStore } from '@/stores/paywall';

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'user-42' } } } }) } }),
}));
vi.mock('@/lib/requests/paywall', () => ({ recordPaywallHit: vi.fn(async () => {}) }));
vi.mock('@/lib/analytics/track', () => ({ track: vi.fn() }));

describe('GET /api/offer is asked only when the paywall opens', () => {
  afterEach(() => {
    cleanup();
    PaywallActions.close();
    usePaywallStore.setState({ open: false, offerVariant: null });
  });

  /** A fresh SWR cache per test: /api/offer is deduplicated for ten minutes otherwise. */
  const dialog = () => (
    <SWRConfig value={{ provider: () => new Map() }}>
      <PaywallDialog />
    </SWRConfig>
  );

  function mockOffer(offer: Record<string, unknown>) {
    const fetchSpy = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url === '/api/offer' ? offer : { tier: 'standard' }),
    }));
    global.fetch = fetchSpy as any;
    return fetchSpy;
  }

  it('a mounted, closed dialog does not assign the experiment; opening it does', async () => {
    const fetchSpy = mockOffer({ variant: 'offer_v2', enrolled: true, trial: null });

    const { rerender } = render(dialog());
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy.mock.calls.some(([url]) => url === '/api/offer')).toBe(false);

    PaywallActions.open('export');
    rerender(dialog());
    await waitFor(() => expect(fetchSpy.mock.calls.some(([url]) => url === '/api/offer')).toBe(true));
    await waitFor(() => expect(usePaywallStore.getState().offerVariant).toBe('offer_v2'));
  });

  it.each([
    ['an account from before the experiment (shown control)', { variant: 'control', enrolled: false, trial: null }],
    ['a forced arm (shown offer_v2, assigned by nobody)', { variant: 'offer_v2', enrolled: false, trial: null }],
    ['an answer from a server that does not say (an older deploy, the error fallback)', { variant: 'control' }],
  ])('%s is tagged unassigned, not counted in an arm', async (_label, offer) => {
    mockOffer(offer);
    PaywallActions.open('export');
    render(dialog());
    await waitFor(() => expect(usePaywallStore.getState().offerVariant).toBe('unassigned'));
  });
});
