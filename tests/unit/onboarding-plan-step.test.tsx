import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { PlanStepActions } from '@/app/onboarding/components/plan-step-actions';
import { track } from '@/lib/analytics/track';
import { recordPaywallHit } from '@/lib/requests/paywall';

vi.mock('@/lib/analytics/track', () => ({
  track: vi.fn(),
}));
vi.mock('@/lib/requests/paywall', () => ({ recordPaywallHit: vi.fn(async () => {}) }));

function renderStep(paywallRequired: boolean, props: Partial<Parameters<typeof PlanStepActions>[0]> = {}) {
  const handlers = {
    onCheckout: vi.fn(),
    onContinueFree: vi.fn(),
    onSignOut: vi.fn(),
  };
  const view = render(
    <PlanStepActions paywallRequired={paywallRequired} isSubmitting={false} {...handlers} {...props} />
  );
  return { ...handlers, ...view };
}

afterEach(() => {
  cleanup();
  vi.mocked(track).mockClear();
  vi.mocked(recordPaywallHit).mockClear();
});

describe('onboarding plan step, paywall on', () => {
  it('offers no free path, only checkout and a way out of the account', () => {
    const { onCheckout, onSignOut, onContinueFree } = renderStep(true);

    expect(screen.queryByText(/continue with the free plan/i)).toBeNull();
    expect(screen.queryByText(/free includes/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /get octree pro/i }));
    expect(onCheckout).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /use a different account/i }));
    expect(onSignOut).toHaveBeenCalledTimes(1);
    expect(onContinueFree).not.toHaveBeenCalled();
  });

  it('reports paywall_shown with placement onboarding once', () => {
    const { rerender, onCheckout, onContinueFree, onSignOut } = renderStep(true);
    rerender(
      <PlanStepActions
        paywallRequired
        isSubmitting
        onCheckout={onCheckout}
        onContinueFree={onContinueFree}
        onSignOut={onSignOut}
      />
    );

    expect(track).toHaveBeenCalledTimes(1);
    // No arm assigned by the experiment: shown control, counted in neither arm.
    expect(track).toHaveBeenCalledWith('paywall_shown', {
      feature: 'onboarding',
      reason: 'onboarding_required',
      offers: ['pro'],
      placement: 'onboarding',
      offer_variant: 'unassigned',
    });
  });

  it.each(['control', 'offer_v2'] as const)('tags the arm the experiment assigned (%s) and the trial on offer', (offerVariant) => {
    renderStep(true, { offerVariant, offerEnrolled: true, trialDays: 7 });
    expect(track).toHaveBeenCalledWith('paywall_shown', {
      feature: 'onboarding',
      reason: 'onboarding_required',
      offers: ['pro'],
      placement: 'onboarding',
      offer_variant: offerVariant,
      trial_days: 7,
    });
  });

  it('waits for the arm before reporting or recording anything, and keeps the button off until then', () => {
    renderStep(true, { offerVariant: null });
    expect(track).not.toHaveBeenCalled();
    expect(recordPaywallHit).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: /get octree pro/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('records the visit once, so a sign-up who leaves here can be reminded', () => {
    const { rerender, onCheckout, onContinueFree, onSignOut } = renderStep(true);
    rerender(
      <PlanStepActions paywallRequired isSubmitting onCheckout={onCheckout} onContinueFree={onContinueFree} onSignOut={onSignOut} />
    );
    expect(recordPaywallHit).toHaveBeenCalledTimes(1);
    expect(recordPaywallHit).toHaveBeenCalledWith('onboarding', 'onboarding_required');
  });

  it('puts what is charged, and when, directly above the button in readable text', () => {
    const chargeLine = 'Start today: free until 2 January 2027, then $237 a year. Cancel before then and you pay nothing.';
    const { container } = renderStep(true, { chargeLine, ctaLabel: 'Start 7-day free trial', trialDays: 7 });

    const line = screen.getByTestId('charge-line');
    expect(line.textContent).toBe(chargeLine);
    // Body size and body colour: not the small grey of a footnote.
    expect(line.className).toContain('text-sm');
    expect(line.className).toContain('text-foreground');
    expect(line.className).not.toMatch(/text-xs|text-muted-foreground/);

    const button = screen.getByRole('button', { name: 'Start 7-day free trial' });
    // Charge line, then the button, with nothing in between.
    expect(line.nextElementSibling).toBe(button);
    expect(container.textContent!.indexOf(chargeLine)).toBeLessThan(container.textContent!.indexOf('Start 7-day free trial'));
  });

  it('links the terms, the privacy policy and the refund policy under the button', () => {
    renderStep(true);
    const hrefs = Object.fromEntries(
      screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])
    );
    expect(hrefs['Terms']).toMatch(/\/terms$/);
    expect(hrefs['Privacy']).toMatch(/\/privacy$/);
    expect(hrefs['Refund policy']).toBe('/refund-policy');
  });

  it('shows the guarantee only when the page passes one (a plan that charges today)', () => {
    const { unmount } = renderStep(true);
    expect(screen.queryByText(/money-back/i)).toBeNull();
    unmount();
    renderStep(true, { guarantee: 'Money back within 7 days if it does not get your document compiling.' });
    expect(screen.getByText(/Money back within 7 days if it does not get your document compiling\./)).toBeTruthy();
  });
});

describe('onboarding plan step, paywall off', () => {
  it('keeps "Continue with the free plan" and reports no paywall', () => {
    const { onContinueFree } = renderStep(false);

    fireEvent.click(screen.getByRole('button', { name: /continue with the free plan/i }));
    expect(onContinueFree).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /get octree pro/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /use a different account/i })).toBeNull();
    expect(track).not.toHaveBeenCalled();
    // No paywall, so no visit to be reminded of.
    expect(recordPaywallHit).not.toHaveBeenCalled();
  });
});
