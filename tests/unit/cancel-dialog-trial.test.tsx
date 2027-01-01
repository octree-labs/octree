import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { CancelDialog } from '@/components/subscription/cancel-dialog';
import {
  applySaveDiscount,
  applySaveOnceOffer,
  cancelSubscription,
  fetchCancelOffers,
  pauseSubscription,
} from '@/lib/requests/subscription';
import { track } from '@/lib/analytics/track';
import type { SubscriptionOfferState } from '@/lib/stripe-subscription';

vi.mock('@/lib/requests/subscription', () => ({
  fetchCancelOffers: vi.fn(),
  cancelSubscription: vi.fn(),
  pauseSubscription: vi.fn(),
  applySaveDiscount: vi.fn(),
  applySaveOnceOffer: vi.fn(),
}));

vi.mock('@/lib/analytics/track', () => ({
  track: vi.fn(),
}));

// 2 January 2027, noon UTC: the day a trial started on 26 December ends.
const TRIAL_END = Date.UTC(2027, 0, 2, 12) / 1000;
const TRIAL_END_LABEL = new Date(TRIAL_END * 1000).toLocaleDateString(undefined, {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});

/** GET /api/subscription/offers for a subscription in its free trial: nothing to save, by the server's own rule. */
function trialingOffers(overrides: Partial<SubscriptionOfferState> = {}): SubscriptionOfferState {
  return {
    id: 'sub_trial',
    status: 'trialing',
    effective_status: 'trialing',
    cancel_at_period_end: false,
    current_period_end: TRIAL_END,
    paused_until: null,
    pause_paid_through: null,
    has_discount: false,
    discount_coupon_id: null,
    save_offer_available: false,
    discount_available: false,
    price: { unit_amount: 2997, currency: 'usd', interval: 'month' },
    ...overrides,
  };
}

function activeOffers(overrides: Partial<SubscriptionOfferState> = {}): SubscriptionOfferState {
  return trialingOffers({
    id: 'sub_paid',
    status: 'active',
    effective_status: 'active',
    save_offer_available: true,
    discount_available: true,
    ...overrides,
  });
}

function open() {
  const onOpenChange = vi.fn();
  render(<CancelDialog open onOpenChange={onOpenChange} />);
  return onOpenChange;
}

describe('CancelDialog during the free trial', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchCancelOffers).mockResolvedValue(trialingOffers());
    vi.mocked(cancelSubscription).mockResolvedValue({ subscription: { current_period_end: TRIAL_END } } as any);
  });

  afterEach(() => cleanup());

  it('goes straight to the reason: one step from the cancel the plan step promised', async () => {
    open();

    expect(await screen.findByText('Why are you cancelling?')).toBeTruthy();
    expect(screen.queryByText('Before you go')).toBeNull();
    // No pause and no discount pitch on the way out of a trial.
    expect(screen.queryByText(/Pause/i)).toBeNull();
    expect(screen.queryByText(/% off/)).toBeNull();
  });

  it('says nothing will be charged and when Pro ends', async () => {
    open();

    await screen.findByText('Why are you cancelling?');
    expect(
      screen.getByText(
        `One answer helps us fix the right thing. Nothing will be charged, and you keep Pro until ${TRIAL_END_LABEL}.`
      )
    ).toBeTruthy();
  });

  it('the button is "Cancel trial", disabled until a reason is picked', async () => {
    open();

    const button = (await screen.findByRole('button', { name: 'Cancel trial' })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();

    fireEvent.click(screen.getByLabelText("It's too expensive"));

    expect(button.disabled).toBe(false);
  });

  it('cancels in one click, with no save step in between', async () => {
    open();

    fireEvent.click(await screen.findByLabelText("I'm not using it enough"));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel trial' }));

    expect(await screen.findByText('Trial cancelled')).toBeTruthy();
    expect(cancelSubscription).toHaveBeenCalledTimes(1);
    expect(cancelSubscription).toHaveBeenCalledWith('unused', '', { saveOfferShown: false });
    expect(
      screen.getByText(`Nothing will be charged. You keep Pro until ${TRIAL_END_LABEL}. Your projects stay after that too.`)
    ).toBeTruthy();
    // Nothing was offered, so nothing was applied and no save-offer event was sent.
    expect(pauseSubscription).not.toHaveBeenCalled();
    expect(applySaveDiscount).not.toHaveBeenCalled();
    expect(applySaveOnceOffer).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalledWith('cancel_save_offer_shown', expect.anything());
  });

  it('passes the comment and the missing feature along', async () => {
    open();

    fireEvent.click(await screen.findByLabelText("It's missing something I need"));
    fireEvent.change(screen.getByLabelText('Which feature?'), { target: { value: ' Zotero groups ' } });
    fireEvent.change(screen.getByLabelText('Anything else? (optional)'), { target: { value: 'Will be back' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel trial' }));

    await screen.findByText('Trial cancelled');
    expect(cancelSubscription).toHaveBeenCalledWith('missing_features', 'Will be back', {
      missingFeature: 'Zotero groups',
      saveOfferShown: false,
    });
  });

  it('going back shows the trial wording and "Keep trial", still with nothing to save', async () => {
    const onOpenChange = open();

    await screen.findByText('Why are you cancelling?');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(
      screen.getByText(`Cancelling now means nothing is charged. You keep Pro until ${TRIAL_END_LABEL}.`)
    ).toBeTruthy();
    expect(screen.queryByText('Two ways to keep Octree Pro without paying full price right now.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep subscription' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Keep trial' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(cancelSubscription).not.toHaveBeenCalled();
  });

  it('shows the error and stays on the reason when the cancel fails', async () => {
    vi.mocked(cancelSubscription).mockRejectedValue(new Error('Could not cancel'));
    open();

    fireEvent.click(await screen.findByLabelText('Something else'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel trial' }));

    expect(await screen.findByText('Could not cancel')).toBeTruthy();
    expect(screen.queryByText('Trial cancelled')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel trial' })).toBeTruthy();
  });
});

describe('CancelDialog for a paid subscription (unchanged)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchCancelOffers).mockResolvedValue(activeOffers());
    vi.mocked(cancelSubscription).mockResolvedValue({ subscription: { current_period_end: TRIAL_END } } as any);
  });

  afterEach(() => cleanup());

  it('opens on the offers, with "Keep subscription"', async () => {
    open();

    expect(await screen.findByText('Two ways to keep Octree Pro without paying full price right now.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Keep subscription' })).toBeTruthy();
    expect(screen.queryByText('Why are you cancelling?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep trial' })).toBeNull();
  });

  it('shows the save step before cancelling, and words the cancel for a subscription', async () => {
    open();

    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue to cancel' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to cancel' }));
    expect(
      screen.getByText('One answer helps us fix the right thing. You keep Pro until the end of the current period.')
    ).toBeTruthy();
    fireEvent.click(screen.getByLabelText("It's too expensive"));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(track).toHaveBeenCalledWith('cancel_save_offer_shown', expect.objectContaining({ feedback: 'too_expensive' })));
    expect(cancelSubscription).not.toHaveBeenCalled();
    expect(screen.queryByText('Trial cancelled')).toBeNull();
  });
  it('says the unused part will be refunded when the cancel falls within 14 days of a price increase', async () => {
    vi.mocked(cancelSubscription).mockResolvedValue({
      subscription: { current_period_end: TRIAL_END },
      priceIncreaseRefund: { amountCents: 2417, currency: 'usd' },
    } as any);
    open();

    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue to cancel' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to cancel' }));
    fireEvent.click(screen.getByLabelText("It's too expensive"));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    fireEvent.click(await screen.findByRole('button', { name: 'No thanks, cancel' }));

    expect(await screen.findByText('Renewal turned off')).toBeTruthy();
    expect(screen.getByText(/the unused part of this period, .*24\.17, will be refunded to your original payment method within 5 business days/)).toBeTruthy();
  });

  it('says nothing about a refund otherwise', async () => {
    open();

    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue to cancel' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to cancel' }));
    fireEvent.click(screen.getByLabelText("It's too expensive"));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    fireEvent.click(await screen.findByRole('button', { name: 'No thanks, cancel' }));

    expect(await screen.findByText('Renewal turned off')).toBeTruthy();
    expect(screen.queryByText(/refunded/)).toBeNull();
  });
});
