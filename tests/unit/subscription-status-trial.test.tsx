import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { SubscriptionStatus } from '@/components/subscription/subscription-status';
import { describePlanPeriod } from '@/lib/stripe-subscription';

vi.mock('@/lib/requests/subscription', () => ({
  createCheckoutSession: vi.fn(),
  resumeSubscription: vi.fn(),
  // The cancel dialog, opened from this card.
  fetchCancelOffers: vi.fn(() => new Promise(() => {})),
  cancelSubscription: vi.fn(),
  pauseSubscription: vi.fn(),
  applySaveDiscount: vi.fn(),
  applySaveOnceOffer: vi.fn(),
}));
vi.mock('@/lib/analytics/track', () => ({ track: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

// 26 December 2026 to 2 January 2027: a 7-day trial.
const TRIAL_START = Date.UTC(2026, 11, 26, 12) / 1000;
const TRIAL_END = Date.UTC(2027, 0, 2, 12) / 1000;
const TRIAL_END_DATE = new Date(TRIAL_END * 1000).toLocaleDateString();

/** GET /api/subscription-status for a subscription in the given state. */
function statusResponse(subscription: Record<string, unknown> = {}) {
  return {
    hasSubscription: true,
    subscription: {
      id: 'sub_trial',
      status: 'trialing',
      effective_status: 'trialing',
      cancel_at_period_end: false,
      current_period_start: TRIAL_START,
      current_period_end: TRIAL_END,
      paused_until: null,
      pause_paid_through: null,
      has_discount: false,
      discount_coupon_id: null,
      items: [
        {
          id: 'si_1',
          price: {
            id: 'price_monthly',
            unit_amount: 2997,
            currency: 'usd',
            recurring: { interval: 'month', interval_count: 1 },
            lookup_key: 'octree_pro_monthly',
          },
        },
      ],
      ...subscription,
    },
    usage: {
      editCount: 4,
      monthlyEditCount: 4,
      remainingEdits: null,
      remainingMonthlyEdits: 196,
      editCredits: 0,
      isPro: true,
      limitReached: false,
      monthlyLimitReached: false,
      monthlyResetDate: null,
      hasUnlimitedEdits: false,
      proUntil: null,
    },
  };
}

function serve(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/subscription-status')) return new Response(JSON.stringify(body), { status: 200 });
      if (url.includes('/api/pricing')) return new Response(JSON.stringify({ tier: 'standard' }), { status: 200 });
      return new Response('{}', { status: 404 });
    })
  );
}

describe('describePlanPeriod during a trial', () => {
  const end = new Date(TRIAL_END * 1000);
  const fmt = () => 'Jan 2';

  it('says "first charge", not "renews": nothing has been charged yet', () => {
    expect(describePlanPeriod({ interval: 'month', interval_count: 1 }, end, false, fmt, true)).toBe('Monthly, first charge Jan 2');
    expect(describePlanPeriod({ interval: 'year', interval_count: 1 }, end, false, fmt, true)).toBe('Annual, first charge Jan 2');
    expect(describePlanPeriod(null, end, false, fmt, true)).toBe('First charge Jan 2');
  });

  it('says "ends" once the trial was cancelled', () => {
    expect(describePlanPeriod({ interval: 'month', interval_count: 1 }, end, true, fmt, true)).toBe('Monthly, ends Jan 2');
  });

  it('still says "renews" for a paid subscription', () => {
    expect(describePlanPeriod({ interval: 'month', interval_count: 1 }, end, false, fmt)).toBe('Monthly, renews Jan 2');
    expect(describePlanPeriod({ interval: 'month', interval_count: 4 }, end, false, fmt)).toBe('Semester plan, renews Jan 2');
  });
});

describe('Settings billing card during the free trial', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows a Trial badge, the price that follows and the date of the first charge', async () => {
    serve(statusResponse());
    render(<SubscriptionStatus />);

    expect(await screen.findByText('Trial')).toBeTruthy();
    expect(screen.getByText(`29.97 USD · Monthly, first charge ${TRIAL_END_DATE}`)).toBeTruthy();
    expect(screen.queryByText('Active')).toBeNull();
    expect(screen.queryByText(/renews/)).toBeNull();
  });

  it('offers "Cancel trial", where the plan step and Checkout said it would be, and it opens the cancel dialog', async () => {
    serve(statusResponse());
    render(<SubscriptionStatus />);

    const cancel = await screen.findByRole('button', { name: 'Cancel trial' });
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Manage plan' })).toBeTruthy();

    fireEvent.click(cancel);

    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('a cancelled trial shows when it ends and no cancel button', async () => {
    serve(statusResponse({ cancel_at_period_end: true }));
    render(<SubscriptionStatus />);

    expect(await screen.findByText(`29.97 USD · Monthly, ends ${TRIAL_END_DATE}`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel trial' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
  });

  it('a paid subscription is unchanged: Active, "renews", "Cancel subscription"', async () => {
    serve(statusResponse({ id: 'sub_paid', status: 'active', effective_status: 'active' }));
    render(<SubscriptionStatus />);

    expect(await screen.findByText('Active')).toBeTruthy();
    expect(screen.getByText(`29.97 USD · Monthly, renews ${TRIAL_END_DATE}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel subscription' })).toBeTruthy();
    expect(screen.queryByText('Trial')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel trial' })).toBeNull();
  });

  it('a trial whose first charge failed shows "Payment failed", not Trial', async () => {
    serve(statusResponse({ status: 'past_due', effective_status: 'past_due' }));
    render(<SubscriptionStatus />);

    expect(await screen.findByText('Payment failed')).toBeTruthy();
    expect(screen.queryByText('Trial')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel trial' })).toBeNull();
  });
});
