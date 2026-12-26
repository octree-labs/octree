'use client';

import { useEffect, useState } from 'react';
import { Check, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { PlanPicker, type PickerPlan } from '@/components/subscription/plan-picker';
import { LegalLinks } from '@/components/subscription/legal-links';
import { createCheckoutSession } from '@/lib/requests/subscription';
import { FREE_DAILY_EDIT_LIMIT, PRO_FEATURES, PRO_MONTHLY_EDIT_LIMIT } from '@/data/constants';
import { useRegionalPricing } from '@/hooks/use-regional-pricing';
import type { ProFeature } from '@/lib/subscription/features';
import { CHECKOUT_OFFERS, offerAppliesToPlan } from '@/lib/checkout-offers';
import { firstPurchaseOfferCopy } from '@/lib/first-purchase-offer';
import { EXPORT_ALREADY_UNLOCKED_MESSAGE } from '@/lib/export-unlock';
import { PaywallActions, paywallOfferFor, usePaywall } from '@/stores/paywall';
import { useOffer } from '@/hooks/use-offer';
import { guaranteeLine, offerValueStack } from '@/lib/offer-v2/offer';
import { offerVariantTag } from '@/lib/offer-v2/variant';
import { planChargeLine } from '@/lib/plan-copy';
import { AnalyticsEvents } from '@/lib/analytics/events';
import { track } from '@/lib/analytics/track';

/** Once per browser: the offer_v2 downsell on closing the paywall (no trap: one card, one "No thanks"). */
const DOWNSELL_SEEN_KEY = 'octree:paywall-downsell-seen';

function downsellSeen(): boolean {
  try {
    return window.localStorage.getItem(DOWNSELL_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markDownsellSeen(): void {
  try {
    window.localStorage.setItem(DOWNSELL_SEEN_KEY, '1');
  } catch {
    // Private mode / blocked storage: it may show once more; harmless.
  }
}
import { ProjectActions } from '@/stores/project';

const copyFor = (creditPrice: string): Record<ProFeature, { title: string; description: string }> => ({
  'ai-edit': {
    title: "You've used today's free AI edits",
    description: `The free plan includes ${FREE_DAILY_EDIT_LIMIT} AI edits a day. Pro gives you ${PRO_MONTHLY_EDIT_LIMIT} a month, or buy 100 edits for ${creditPrice} that never expire.`,
  },
  export: {
    title: 'Export is a Pro feature',
    description: 'Upgrade to download your project as a PDF or a ZIP of all files.',
  },
  generate: {
    title: 'Generate is a Pro feature',
    description: 'Upgrade to generate complete documents from a prompt.',
  },
  ats: {
    title: 'Resume check is a Pro feature',
    description: 'See how hiring software reads your resume and match it to any job.',
  },
});

/** A Pro subscriber out of monthly edits: upgrading cannot help, credits can. */
const monthlyLimitCopy = (creditPrice: string) => ({
  title: "You've used this month's AI edits",
  description: `Pro includes ${PRO_MONTHLY_EDIT_LIMIT} AI edits a month. Buy 100 more for ${creditPrice} (credits never expire) or wait for your monthly reset.`,
});

/** The free generation is spent: sell Pro, or just this one document. */
const GENERATE_QUOTA_COPY = {
  title: "You've used your free generation",
  description:
    'Every account gets one free document. Go Pro for unlimited generations, or buy just this one.',
};

/** Export with a project to unlock: sell Pro, or export for just this document. */
const EXPORT_SINGLE_COPY = {
  title: 'Export this document',
  description: 'Pay once for this document, or go Pro for every project.',
};

/**
 * Export after the free first export was used: Pro leads (primary card), the
 * one-off unlock for this document is the secondary card.
 */
export const FREE_EXPORT_USED_COPY = {
  title: "You've used your free export",
  description:
    'Your first export was on us. Go Pro for unlimited exports on every project, or unlock just this document.',
};

/** The one-off offer of the two-card layout, per feature (first card, except after the free export). */
type SingleOffer = {
  heading: string;
  price: string;
  blurb: string;
  button: string;
  request: Parameters<typeof createCheckoutSession>[0];
};

/**
 * The in-product paywall. Opened from anywhere with `PaywallActions.open(feature)`
 * (see stores/paywall.ts); mounted once per layout that has gated features.
 *
 * With `offers` including `single` it shows two offers: Generate (reason
 * `generate_quota`) sells one more generation, and Export (with
 * `context.projectId`, from the editor toolbar) sells a one-off unlock of
 * export for that project, forever. For Generate: the one-off generation
 * credit comes first and carries the primary button: this paywall opens the
 * moment a new account spends its single free generation. On the first day
 * of PostHog data (18 Oct 2026), with Pro on top, all four such users
 * dismissed it at least once (eight dismissals) and only one came back to
 * start a monthly checkout. (Four users are too few to settle the order;
 * it is kept until there is data that says otherwise.) "Finish this
 * document" is the smaller ask; Pro stays one tap below it.
 *
 * With a first-purchase offer (`firstPurchaseOffer` in the store, from GET
 * /api/subscription-status: a user who has never bought anything) the Pro
 * offer shows the discount on the first month (lib/checkout-offers.ts) and
 * its button passes the offer to checkout, monthly plan only. It is a
 * standing offer with no deadline, and the dialog shows none. The one-off
 * and credit offers are unchanged.
 *
 * Order, top to bottom: why the dialog opened, what Pro includes, the
 * plans, what is charged, the button, then the guarantee and the legal
 * links. Nothing sits between the plans and the button.
 */
export function PaywallDialog() {
  const { open, feature, reason, offers, firstPurchaseOffer, context } = usePaywall();
  const [plan, setPlan] = useState<PickerPlan>('monthly');
  const [isSubmitting, setIsSubmitting] = useState<'pro' | 'single' | 'pass' | null>(null);
  const [showDownsell, setShowDownsell] = useState(false);
  const pricing = useRegionalPricing();
  // `onboarding-offer-v2`: the variant also decides this dialog's value list,
  // the guarantee line and the downsell on close.
  // Asked only once the dialog opens (GET /api/offer assigns the arm, so a
  // user who never sees a paywall is never exposed to the experiment).
  const offerResponse = useOffer({ enabled: open });
  const offerVariant = offerResponse?.variant ?? null;
  const isOfferV2 = offerVariant === 'offer_v2';
  // What events carry: the arm for an account the experiment assigned,
  // `unassigned` for everyone else (who are shown control).
  const variantTag = offerVariant ? offerVariantTag(offerVariant, offerResponse?.enrolled) : null;
  useEffect(() => {
    // Sticky: a closed dialog (no request) keeps the last known arm for the
    // next open's `paywall_shown`.
    if (variantTag) PaywallActions.setOfferVariant(variantTag);
  }, [variantTag]);
  useEffect(() => {
    if (open) setShowDownsell(false);
  }, [open]);

  const creditsOnly = reason === 'monthly_limit';
  const exportProjectId = feature === 'export' ? context?.projectId : undefined;
  const singleOffer: SingleOffer | null = !offers.includes('single')
    ? null
    : feature === 'generate'
      ? {
          heading: 'Just this document',
          price: `${pricing.generateSingle.price} once`,
          blurb: 'One more generation, no subscription.',
          button: `Generate this one — ${pricing.generateSingle.price}`,
          request: { plan: 'generate_single', source: 'paywall' },
        }
      : exportProjectId
        ? {
            heading: 'Export this document',
            price: `${pricing.exportSingle.price} once`,
            blurb: 'PDF and ZIP, no subscription.',
            button: 'Unlock export',
            request: { plan: 'export_single', projectId: exportProjectId, source: 'paywall' },
          }
        : null;
  const offersSingle = singleOffer !== null;
  const copy = creditsOnly
    ? monthlyLimitCopy(pricing.creditPack.price)
    : feature === 'generate' && reason === 'generate_quota'
      ? GENERATE_QUOTA_COPY
      : feature === 'export' && reason === 'free_export_used'
        ? FREE_EXPORT_USED_COPY
        : feature === 'export' && offersSingle
          ? EXPORT_SINGLE_COPY
          : copyFor(pricing.creditPack.price)[feature ?? 'ai-edit'];
  // After the free export, Pro is the first card and carries the primary button.
  const proLeads = feature === 'export' && reason === 'free_export_used';

  const startCheckout = async (
    kind: 'pro' | 'single' | 'pass',
    request: Parameters<typeof createCheckoutSession>[0]
  ) => {
    setIsSubmitting(kind);
    try {
      const checkoutUrl = await createCheckoutSession(request);
      window.location.href = checkoutUrl;
    } catch (error) {
      // Already unlocked (a second tab, a stale store): nothing to buy.
      if (
        request?.plan === 'export_single' &&
        request.projectId &&
        error instanceof Error &&
        error.message === EXPORT_ALREADY_UNLOCKED_MESSAGE
      ) {
        ProjectActions.setExportUnlocked(request.projectId, true);
        PaywallActions.close();
        setIsSubmitting(null);
        toast.success('Export is already unlocked for this document');
        return;
      }
      console.error('Failed to create checkout session:', error);
      toast.error('Failed to start checkout. Please try again.');
      setIsSubmitting(null);
    }
  };

  // Never on monthly_limit (credits only); the offer covers the monthly plan.
  const offer = paywallOfferFor(reason, firstPurchaseOffer);
  const offerCopy = offer ? firstPurchaseOfferCopy(offer, pricing.proPlans.monthly) : null;
  const pickerOffer = offer && offerAppliesToPlan(offer, plan) ? offer : null;

  const handleSubscribe = () =>
    startCheckout('pro', {
      plan,
      withTrial: false,
      source: 'paywall',
      ...(pickerOffer ? { offer: pickerOffer } : {}),
    });

  /**
   * offer_v2: closing the paywall the first time shows one small downsell
   * (the Deadline Pass, plus this paywall's one-off purchase if it has one)
   * with a plain "No thanks". Never for a Pro user out of edits.
   */
  const handleDismiss = () => {
    if (isSubmitting !== null) return;
    if (isOfferV2 && !showDownsell && !creditsOnly && !downsellSeen()) {
      markDownsellSeen();
      setShowDownsell(true);
      track(AnalyticsEvents.PAYWALL_DOWNSELL_SHOWN, {
        placement: 'dialog',
        offers: singleOffer ? ['pass', 'single'] : ['pass'],
        offer_variant: variantTag ?? 'unassigned',
        ...(feature ? { feature } : {}),
      });
      return;
    }
    PaywallActions.close();
  };

  if (showDownsell) {
    return (
      <Dialog open={open} onOpenChange={(next) => !next && PaywallActions.close()}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Only need Pro for one deadline?</DialogTitle>
            <DialogDescription>
              Get {pricing.deadlinePass.days} days of Pro for {pricing.deadlinePass.price}, once. No subscription,
              nothing renews.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-lg border p-4">
              <div className="flex items-baseline justify-between gap-2">
                <p className="font-semibold">Deadline Pass</p>
                <p className="text-sm text-muted-foreground">{pricing.deadlinePass.price} once</p>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                Everything in Pro for {pricing.deadlinePass.days} days: {PRO_MONTHLY_EDIT_LIMIT} AI edits a month,
                export, generate, ATS check.
              </p>
              <Button
                className="mt-3 w-full"
                variant="gradient"
                onClick={() => startCheckout('pass', { plan: 'deadline_pass', source: 'paywall' })}
                disabled={isSubmitting !== null}
              >
                {isSubmitting === 'pass' ? 'Loading...' : `Get ${pricing.deadlinePass.days} days for ${pricing.deadlinePass.price}`}
              </Button>
            </div>
            {singleOffer && (
              <div className="rounded-lg border p-4">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="font-semibold">{singleOffer.heading}</p>
                  <p className="text-sm text-muted-foreground">{singleOffer.price}</p>
                </div>
                <p className="mt-1 text-sm text-muted-foreground">{singleOffer.blurb}</p>
                <Button
                  className="mt-3 w-full"
                  variant="outline"
                  onClick={() => startCheckout('single', singleOffer.request)}
                  disabled={isSubmitting !== null}
                >
                  {isSubmitting === 'single' ? 'Loading...' : singleOffer.button}
                </Button>
              </div>
            )}
            <Button
              variant="link"
              size="sm"
              className="mx-auto flex h-auto p-0 text-muted-foreground hover:text-foreground"
              onClick={PaywallActions.close}
              disabled={isSubmitting !== null}
            >
              No thanks
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  const guaranteeNote = isOfferV2 ? (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
      <ShieldCheck className="mt-px size-3.5 shrink-0 text-emerald-700" />
      {guaranteeLine()}
    </p>
  ) : null;

  if (singleOffer) {
    const singleCard = (
      <div className="rounded-lg border p-4">
        <div className="flex items-baseline justify-between gap-2">
          <p className="font-semibold">{singleOffer.heading}</p>
          <p className="text-sm text-muted-foreground">{singleOffer.price}</p>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{singleOffer.blurb}</p>
        <Button
          className="mt-3 w-full"
          variant={proLeads ? 'outline' : 'gradient'}
          onClick={() => startCheckout('single', singleOffer.request)}
          disabled={isSubmitting !== null}
        >
          {isSubmitting === 'single' ? 'Loading...' : singleOffer.button}
        </Button>
      </div>
    );
    const proCard = (
      <div className="rounded-lg border p-4">
        <div className="flex items-baseline justify-between gap-2">
          <p className="font-semibold">Octree Pro</p>
          <p className="text-sm text-muted-foreground">
            {offerCopy ? offerCopy.priceLine : `${pricing.proPlans.monthly.price}/mo`}
          </p>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {PRO_MONTHLY_EDIT_LIMIT} AI edits a month, unlimited generations, export everywhere. Cancel anytime.
        </p>
        <Button
          className="mt-3 w-full"
          variant={proLeads ? 'gradient' : 'outline'}
          // The monthly plan it displays, whatever the picker state is.
          onClick={() =>
            startCheckout('pro', {
              plan: 'monthly',
              withTrial: false,
              source: 'paywall',
              ...(offer ? { offer } : {}),
            })
          }
          disabled={isSubmitting !== null}
        >
          {isSubmitting === 'pro'
            ? 'Loading...'
            : offerCopy
              ? offerCopy.button
              : `Go Pro for ${pricing.proPlans.monthly.price}/mo`}
        </Button>
        {guaranteeNote && <div className="mt-3">{guaranteeNote}</div>}
      </div>
    );

    return (
      <Dialog open={open} onOpenChange={(next) => !next && handleDismiss()}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.description}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {proLeads ? (
              <>
                {proCard}
                {singleCard}
              </>
            ) : (
              <>
                {singleCard}
                {proCard}
              </>
            )}

            <Button
              variant="link"
              size="sm"
              className="mx-auto flex h-auto p-0 text-muted-foreground hover:text-foreground"
              onClick={handleDismiss}
              disabled={isSubmitting !== null}
            >
              Not now
            </Button>
            <LegalLinks />
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleDismiss()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {!creditsOnly && (
            <ul className="space-y-1.5">
              {(isOfferV2 ? offerValueStack() : [...PRO_FEATURES]).map((text) => (
                <li key={text} className="flex gap-2.5 text-sm text-muted-foreground">
                  <Check className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          )}

          <PlanPicker
            plan={plan}
            onPlanChange={setPlan}
            source="paywall"
            creditsOnly={creditsOnly}
            // Credits buy AI edits only; on the other paywalls they are noise.
            hideCredits={!creditsOnly && feature !== 'ai-edit'}
            disabled={isSubmitting !== null}
            {...(pickerOffer ? { offerPercentOff: CHECKOUT_OFFERS[pickerOffer].percentOff } : {})}
          />

          <div className="space-y-2">
            {!creditsOnly && (
              <>
                <p className="text-center text-sm text-foreground" data-testid="charge-line">
                  {planChargeLine({
                    plan,
                    catalog: pricing,
                    firstPaymentPercentOff: pickerOffer ? CHECKOUT_OFFERS[pickerOffer].percentOff : null,
                  })}
                </p>
                <Button
                  className="w-full"
                  variant="gradient"
                  onClick={handleSubscribe}
                  disabled={isSubmitting !== null}
                >
                  {isSubmitting === 'pro'
                    ? 'Loading...'
                    : pickerOffer && offerCopy
                      ? offerCopy.button
                      : 'Get Octree Pro'}
                </Button>
                {guaranteeNote}
              </>
            )}
            <Button
              variant="link"
              size="sm"
              className="mx-auto flex h-auto p-0 text-muted-foreground hover:text-foreground"
              onClick={handleDismiss}
              disabled={isSubmitting !== null}
            >
              Not now
            </Button>
            <LegalLinks />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
