'use client';

import { useEffect, useRef } from 'react';

import { Button } from '@/components/ui/button';
import { LegalLinks } from '@/components/subscription/legal-links';
import { FREE_DAILY_EDIT_LIMIT } from '@/data/constants';
import { offerVariantTag, type OfferVariant } from '@/lib/offer-v2/variant';
import { recordPaywallHit } from '@/lib/requests/paywall';
import { track } from '@/lib/analytics/track';
import { AnalyticsEvents } from '@/lib/analytics/events';

interface PlanStepActionsProps {
  /**
   * `onboarding-offer-v2` variant (GET /api/offer); null while loading.
   * `paywall_shown` waits for it so every event carries `offer_variant`.
   */
  offerVariant?: OfferVariant | null;
  /**
   * Whether the experiment assigned that variant (GET /api/offer
   * `enrolled`). When it did not, `paywall_shown` is tagged `unassigned`
   * instead of being counted in the control arm.
   */
  offerEnrolled?: boolean;
  /** Days of free trial this user is offered (GET /api/offer); 0 or absent for none. Tagged on `paywall_shown`. */
  trialDays?: number | null;
  /** The primary button's label; default "Get Octree Pro →". */
  ctaLabel?: string;
  /**
   * What is charged, and when, for the selected plan (lib/plan-copy.ts
   * `planChargeLine`). Sits directly above the button in body text: it is
   * the one line a buyer must be able to read before they click.
   */
  chargeLine?: string;
  /** offer_v2, for a plan that charges today: the guarantee with its condition (`guaranteeShort`). */
  guarantee?: string | null;
  /** data/constants.ts ONBOARDING_PAYWALL_REQUIRED: no free path when true. */
  paywallRequired: boolean;
  isSubmitting: boolean;
  onCheckout: () => void;
  onContinueFree: () => void;
  onSignOut: () => void;
}

/**
 * The charge line and buttons under the onboarding plan picker. With the
 * onboarding paywall on, the only way forward is Stripe Checkout; "Use a
 * different account" stays so nobody is stuck on a paywall with the wrong
 * login. With it off, "Continue with the free plan" is offered as before.
 * Terms, privacy and the refund policy are linked under both.
 *
 * `paywall_shown` (placement `onboarding`) fires once per visit to the step
 * while the paywall is on, and the visit is recorded in `paywall_hits` so a
 * sign-up who leaves here can be reminded once
 * (lib/lifecycle/select.ts `plan_step_reminder`). The onboarding page only
 * renders for users who are not onboarded and not Pro
 * (app/onboarding/layout.tsx).
 */
export function PlanStepActions({
  offerVariant = 'control',
  offerEnrolled = false,
  trialDays,
  ctaLabel,
  chargeLine,
  guarantee,
  paywallRequired,
  isSubmitting,
  onCheckout,
  onContinueFree,
  onSignOut,
}: PlanStepActionsProps) {
  const tracked = useRef(false);

  useEffect(() => {
    if (!paywallRequired || tracked.current || !offerVariant) return;
    tracked.current = true;
    track(AnalyticsEvents.PAYWALL_SHOWN, {
      feature: 'onboarding',
      reason: 'onboarding_required',
      offers: ['pro'],
      placement: 'onboarding',
      offer_variant: offerVariantTag(offerVariant, offerEnrolled),
      ...(trialDays && trialDays > 0 ? { trial_days: trialDays } : {}),
    });
    // Fire-and-forget; never throws.
    void recordPaywallHit('onboarding', 'onboarding_required');
  }, [paywallRequired, offerVariant, offerEnrolled, trialDays]);

  return (
    <div className="space-y-3">
      {chargeLine && (
        <p className="text-center text-sm text-foreground" data-testid="charge-line">
          {chargeLine}
        </p>
      )}
      <Button
        className="w-full"
        variant="gradient"
        onClick={onCheckout}
        disabled={isSubmitting || !offerVariant}
      >
        {isSubmitting ? 'Loading...' : ctaLabel ?? 'Get Octree Pro →'}
      </Button>
      {paywallRequired ? (
        <p className="text-center text-xs text-muted-foreground">
          Secure checkout with Stripe.{guarantee ? ` ${guarantee}` : ''}{' '}
          <button
            type="button"
            onClick={onSignOut}
            disabled={isSubmitting}
            className="underline underline-offset-2 hover:text-foreground"
          >
            Use a different account
          </button>
        </p>
      ) : (
        <div className="space-y-2">
          <Button className="w-full" variant="outline" onClick={onContinueFree} disabled={isSubmitting}>
            Continue with the free plan
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Free includes {FREE_DAILY_EDIT_LIMIT} AI edits a day. Upgrade anytime.
          </p>
        </div>
      )}
      <LegalLinks />
    </div>
  );
}
