import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { BuyPageClient } from '@/app/buy/buy-page-client';
import { createCheckoutSession } from '@/lib/requests/subscription';
import { track } from '@/lib/analytics/track';

vi.mock('@/lib/requests/subscription', () => ({
  createCheckoutSession: vi.fn(() => new Promise(() => {})),
}));

vi.mock('@/lib/analytics/track', () => ({ track: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('@/components/icons/octree-logo', () => ({ OctreeLogo: () => null, OctreeWordmark: () => null }));

vi.mock('@/app/onboarding/components/feature-list', () => ({
  FeatureList: () => <ul data-testid="feature-list" />,
}));

const BANNER = /30% off your first month, applied at checkout for first-time subscribers\./;

async function checkoutArgs() {
  fireEvent.click(screen.getByRole('button', { name: 'Get Octree Pro →' }));
  await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1));
  return vi.mocked(createCheckoutSession).mock.calls[0][0];
}

/** True when `first` comes before `second` in the document. */
function precedes(first: Element, second: Element): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe('/buy first-purchase auto offer', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('applies the auto offer when the URL names none', async () => {
    render(<BuyPageClient plan={null} offer={null} autoOffer="welcome30" />);

    expect(screen.getByRole('status')).toHaveTextContent(BANNER);
    expect(screen.getByText('$20.98')).toBeInTheDocument();
    expect(screen.getByTestId('charge-line')).toHaveTextContent('$20.98 today, then $29.97 a month until you cancel.');
    expect(track).toHaveBeenCalledWith('offer_banner_shown', { offer: 'welcome30', auto: true });
    expect(await checkoutArgs()).toEqual({ plan: 'monthly', source: 'buy', offer: 'welcome30' });
  });

  it('an explicit ?offer= wins (and is not reported as auto)', async () => {
    render(<BuyPageClient plan={null} offer="welcome30" autoOffer={null} />);

    expect(screen.getByRole('status')).toHaveTextContent(BANNER);
    expect(track).toHaveBeenCalledWith('offer_banner_shown', { offer: 'welcome30' });
    expect(await checkoutArgs()).toEqual({ plan: 'monthly', source: 'buy', offer: 'welcome30' });
  });

  it('keeps the 50% of a link from an email sent before the offer changed', async () => {
    render(<BuyPageClient plan={null} offer="welcome50" autoOffer={null} />);

    expect(screen.getByRole('status')).toHaveTextContent(
      '50% off your first month, applied at checkout for first-time subscribers.'
    );
    expect(screen.getByText('$14.98')).toBeInTheDocument();
    expect(screen.getByTestId('charge-line')).toHaveTextContent('$14.98 today, then $29.97 a month until you cancel.');
    expect(await checkoutArgs()).toEqual({ plan: 'monthly', source: 'buy', offer: 'welcome50' });
  });

  it('prints no promotion code: there is nothing to type into another plan’s checkout', () => {
    render(<BuyPageClient plan={null} offer={null} autoOffer="welcome30" />);

    expect(document.body).not.toHaveTextContent(/WELCOME\d+/i);
    expect(document.body).not.toHaveTextContent(/\bcode\b/i);
  });

  it('claims no deadline', () => {
    render(<BuyPageClient plan={null} offer={null} autoOffer="welcome30" />);

    expect(document.body).not.toHaveTextContent(/expires|ends in|hours left|today only|\d+:\d{2}/i);
  });

  it('says the offer is for the Monthly plan when another plan is selected, and charges that plan in full', async () => {
    render(<BuyPageClient plan={null} offer={null} autoOffer="welcome30" />);

    fireEvent.click(screen.getByRole('radio', { name: /annual/i }));
    expect(screen.getByRole('status')).toHaveTextContent(
      '30% off your first month applies to the Monthly plan only. This plan is charged at its full price.'
    );
    expect(screen.getByTestId('charge-line')).toHaveTextContent('$237 today, then $237 a year until you cancel.');
    expect(await checkoutArgs()).toEqual({ plan: 'annual', source: 'buy' });
  });

  it('renders exactly the no-offer page for an ineligible user', () => {
    const { container: withoutProp } = render(<BuyPageClient plan={null} />);
    const before = withoutProp.innerHTML;
    cleanup();
    const { container: ineligible } = render(<BuyPageClient plan={null} offer={null} autoOffer={null} />);

    expect(ineligible.innerHTML).toBe(before);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(track).not.toHaveBeenCalled();
  });

  it('checks out at full price without an offer', async () => {
    render(<BuyPageClient plan={null} offer={null} autoOffer={null} />);
    expect(screen.getByTestId('charge-line')).toHaveTextContent('$29.97 today, then $29.97 a month until you cancel.');
    expect(await checkoutArgs()).toEqual({ plan: 'monthly', source: 'buy' });
  });

  it('passes the auto offer to a ?plan=monthly deep link', async () => {
    render(<BuyPageClient plan="monthly" offer={null} autoOffer="welcome30" />);
    await waitFor(() => expect(createCheckoutSession).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCheckoutSession).mock.calls[0][0]).toEqual({
      plan: 'monthly',
      source: 'buy',
      offer: 'welcome30',
    });
  });
});

describe('/buy layout and charge disclosure', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('puts the plans, the charge line and the button together, and the feature list after them', () => {
    render(<BuyPageClient plan={null} />);

    const picker = screen.getByRole('radiogroup', { name: 'Billing period' });
    const charge = screen.getByTestId('charge-line');
    const button = screen.getByRole('button', { name: 'Get Octree Pro →' });
    const features = screen.getByTestId('feature-list');
    expect(precedes(picker, charge)).toBe(true);
    expect(precedes(charge, button)).toBe(true);
    expect(precedes(button, features)).toBe(true);
  });

  it('says the semester plan renews, in the picker and in the charge line', () => {
    render(<BuyPageClient plan={null} />);

    const semester = screen.getByRole('radio', { name: 'Semester plan' });
    expect(semester).toHaveTextContent('Renews every 4 months until you cancel.');
    expect(document.body).not.toHaveTextContent(/semester pass/i);
    fireEvent.click(semester);
    expect(screen.getByTestId('charge-line')).toHaveTextContent('$87 today, then $87 every 4 months until you cancel.');
  });

  it('shows the charge line in readable body text, not the small grey print', () => {
    render(<BuyPageClient plan={null} />);

    const charge = screen.getByTestId('charge-line');
    expect(charge.className).toContain('text-sm');
    expect(charge.className).toContain('text-foreground');
    expect(charge.className).not.toContain('text-xs');
    expect(charge.className).not.toContain('text-muted-foreground');
  });

  it('links the terms, the privacy policy and the refund policy under the button', () => {
    render(<BuyPageClient plan={null} />);

    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', 'https://www.useoctree.com/terms');
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', 'https://www.useoctree.com/privacy');
    expect(screen.getByRole('link', { name: 'Refund policy' })).toHaveAttribute('href', '/refund-policy');
    expect(precedes(screen.getByRole('button', { name: 'Get Octree Pro →' }), screen.getByRole('link', { name: 'Terms' }))).toBe(true);
  });
});
