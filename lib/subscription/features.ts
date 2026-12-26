/**
 * Pure gating decisions for the free tier. Every "does this user get to do X"
 * question in the client goes through `canUseFeature` so the rules live in one
 * place and can be unit tested without React or Supabase.
 *
 * The numeric limits themselves are enforced server-side
 * (app/api/octra-agent, app/api/track-edit); this only decides what the UI
 * does with the state those endpoints report.
 */

import { entitlementFromStatusResponse } from '@/lib/subscription/entitlement';
import { isCheckoutOfferId, type CheckoutOfferId } from '@/lib/checkout-offers';
import { FREE_FIRST_EXPORT_ENABLED } from '@/data/constants';

export type ProFeature = 'ai-edit' | 'export' | 'generate' | 'ats';

export interface FeatureUsage {
  /** Pro by the entitlement rule (lib/subscription/entitlement.ts). */
  isPro: boolean;
  /**
   * The subscription's last renewal charge failed (Stripe past_due /
   * unpaid): Pro is off until the card is updated; the dunning banner shows.
   */
  paymentPastDue?: boolean;
  /** Whitelisted account (lib/paywall.ts); bypasses every gate. */
  hasUnlimitedEdits?: boolean;
  /** Free-tier daily edit limit reached. */
  limitReached?: boolean;
  /** Pro monthly edit limit reached. */
  monthlyLimitReached?: boolean;
  /** Free generations left (every account starts with one). Pro: ignored. */
  freeGenerationsRemaining?: number;
  /** One-off generation credits bought through Checkout. Pro: ignored. */
  generationCredits?: number;
  /** AI edits today (free tier counter; resets daily). */
  editCount?: number;
  /** AI edits this billing period (Pro counter). */
  monthlyEditCount?: number;
  /**
   * The first-purchase offer the server says this user is eligible for
   * (lib/first-purchase-offer.ts); null when not eligible.
   */
  firstPurchaseOffer?: CheckoutOfferId | null;
  /**
   * The free first export (GET /api/subscription-status `freeExport`):
   * `available` - a free user who has not used it yet;
   * `used`      - a free user who already used it on some project;
   * `unavailable` (or absent) - entitled, switched off, or unknown.
   */
  freeExport?: FreeExportState;
}

export type FreeExportState = 'available' | 'used' | 'unavailable';

const FREE_EXPORT_STATES: ReadonlySet<string> = new Set(['available', 'used', 'unavailable']);

export function isFreeExportState(value: unknown): value is FreeExportState {
  return typeof value === 'string' && FREE_EXPORT_STATES.has(value);
}

export type FeatureAccess =
  | { allowed: true }
  | {
      allowed: false;
      /**
       * `paywall`       - show the upgrade dialog (free user)
       * `monthly-limit` - Pro user out of edits this month; upgrading won't help
       * `unknown`       - plan not loaded yet; keep the control disabled
       */
      reason: 'paywall' | 'monthly-limit' | 'unknown';
    };

const PRO_ONLY_FEATURES: ReadonlySet<ProFeature> = new Set(['export', 'ats']);

/**
 * Generations a non-Pro user can still start: the free one plus any bought
 * credits. The server decides for real (`consume_generation`); this only
 * drives the badge and whether submitting opens the paywall.
 */
export function remainingGenerations(usage: FeatureUsage): number {
  return Math.max(0, usage.freeGenerationsRemaining ?? 0) + Math.max(0, usage.generationCredits ?? 0);
}

export interface FeatureContext {
  /**
   * `export` only: this project has a one-off export unlock
   * (project_export_unlocks, bought as `export_single`). Allows export on
   * any plan, even before the plan has loaded. Ignored for other features.
   */
  projectUnlocked?: boolean;
}

export function canUseFeature(
  usage: FeatureUsage | null | undefined,
  feature: ProFeature,
  context: FeatureContext = {}
): FeatureAccess {
  if (feature === 'export' && context.projectUnlocked) {
    return { allowed: true };
  }

  if (!usage) {
    // Plain AI chat is enforced by the server (429), so don't block it while
    // the plan loads; Pro-only actions wait for the plan.
    return feature === 'ai-edit'
      ? { allowed: true }
      : { allowed: false, reason: 'unknown' };
  }

  if (usage.hasUnlimitedEdits) {
    return { allowed: true };
  }

  if (PRO_ONLY_FEATURES.has(feature)) {
    return usage.isPro ? { allowed: true } : { allowed: false, reason: 'paywall' };
  }

  if (feature === 'generate') {
    // Pro is unlimited; otherwise one free generation, then credits.
    return usage.isPro || remainingGenerations(usage) > 0
      ? { allowed: true }
      : { allowed: false, reason: 'paywall' };
  }

  // feature === 'ai-edit'
  if (usage.isPro) {
    return usage.monthlyLimitReached
      ? { allowed: false, reason: 'monthly-limit' }
      : { allowed: true };
  }

  return usage.limitReached
    ? { allowed: false, reason: 'paywall' }
    : { allowed: true };
}

/**
 * What clicking Export does (components/editor/toolbar.tsx):
 * - `export`     - entitled (Pro, allowlist, or this project is unlocked);
 * - `claim-free` - a free user with the free first export unused: ask the
 *                  server to grant it (actions/claim-free-export.ts), then
 *                  export. The server decides; this only avoids the paywall;
 * - `paywall`    - `free_export_used` once the free export is spent (switch
 *                  on), `pro_feature` otherwise (switch off, older response);
 * - `unknown`    - plan not loaded yet.
 */
export type ExportDecision =
  | { action: 'export' }
  | { action: 'claim-free' }
  | { action: 'paywall'; reason: 'pro_feature' | 'free_export_used' }
  | { action: 'unknown' };

export function decideExport(
  usage: FeatureUsage | null | undefined,
  context: FeatureContext & { freeFirstEnabled?: boolean } = {}
): ExportDecision {
  const { freeFirstEnabled = FREE_FIRST_EXPORT_ENABLED, ...featureContext } = context;
  const access = canUseFeature(usage, 'export', featureContext);
  if (access.allowed) return { action: 'export' };
  if (access.reason !== 'paywall') return { action: 'unknown' };
  if (freeFirstEnabled && usage?.freeExport === 'available') return { action: 'claim-free' };
  return {
    action: 'paywall',
    reason: freeFirstEnabled && usage?.freeExport === 'used' ? 'free_export_used' : 'pro_feature',
  };
}

/**
 * The server's `freeExport` for GET /api/subscription-status. `usedFree` is
 * whether the user has a `free_first` unlock row; null when it could not be
 * read (migration not applied, error): then nothing is offered.
 */
export function freeExportStateFor({
  enabled,
  entitled,
  usedFree,
}: {
  enabled: boolean;
  /** Pro or allowlisted: export is never paywalled, nothing to offer. */
  entitled: boolean;
  usedFree: boolean | null;
}): FreeExportState {
  if (!enabled || entitled || usedFree === null) return 'unavailable';
  return usedFree ? 'used' : 'available';
}

/** Shape of the JSON returned by GET /api/subscription-status. */
export interface SubscriptionStatusResponse {
  hasSubscription: boolean;
  /**
   * `effective_status` is `paused` while collection is paused and the paid
   * period has ended: the subscription exists (Stripe says `active`) but
   * grants no Pro features.
   */
  subscription?: ({ effective_status?: string } & Record<string, unknown>) | null;
  usage: {
    /** Computed by the server with the entitlement rule; the client recomputes it from the fields below. */
    isPro: boolean;
    hasUnlimitedEdits: boolean;
    limitReached: boolean;
    monthlyLimitReached: boolean;
    /** Absent from older responses; treated as 0. */
    freeGenerationsRemaining?: number;
    generationCredits?: number;
    editCount?: number;
    monthlyEditCount?: number;
    /** user_usage.subscription_status, current_period_end and whether a Stripe subscription id is stored. */
    subscriptionStatus?: string | null;
    currentPeriodEnd?: string | null;
    hasStripeSubscription?: boolean;
    /** Stripe's answer about the stored subscription when no live one was found (lib/subscription/entitlement.ts). */
    stripeStatus?: string | null;
    /** user_usage.pro_until: the end of a Deadline Pass (ISO); Pro while in the future. */
    proUntil?: string | null;
    /** The free first export (freeExportStateFor). Absent from older responses; treated as unavailable. */
    freeExport?: FreeExportState;
  } & Record<string, unknown>;
  /**
   * The first-purchase offer (`welcome30`) when the user has never bought anything (no stored Stripe
   * customer, no credits, no one-off purchase, not Pro) and the offer is
   * switched on; computed server-side only (lib/first-purchase-offer.ts).
   * Absent from older responses; treated as null.
   */
  first_purchase_offer?: CheckoutOfferId | null;
}

const NON_PRO_STATUSES: ReadonlySet<string> = new Set(['paused', 'past_due', 'unpaid']);
const PAST_DUE_STATUSES: ReadonlySet<string> = new Set(['past_due', 'unpaid']);

/**
 * A subscription that currently grants Pro: present and neither in a paused
 * window nor in dunning. Older responses without `effective_status` count
 * as granting.
 */
export function subscriptionGrantsPro(
  data: Pick<SubscriptionStatusResponse, 'hasSubscription' | 'subscription'> | null | undefined
): boolean {
  if (!data?.hasSubscription) return false;
  const status = data.subscription?.effective_status;
  return !status || !NON_PRO_STATUSES.has(status);
}

/** The subscription exists but its last payment failed (Stripe is retrying). */
export function subscriptionPastDue(
  data: Pick<SubscriptionStatusResponse, 'hasSubscription' | 'subscription'> | null | undefined
): boolean {
  const status = data?.subscription?.effective_status;
  return Boolean(data?.hasSubscription) && !!status && PAST_DUE_STATUSES.has(status);
}

export function toFeatureUsage(
  data: SubscriptionStatusResponse | null | undefined
): FeatureUsage | null {
  if (!data?.usage) return null;
  return {
    // One rule, shared with GET /api/subscription-status: a bare
    // `is_pro = true` on the row no longer grants Pro on its own.
    isPro: entitlementFromStatusResponse(data).isPro,
    paymentPastDue: subscriptionPastDue(data),
    hasUnlimitedEdits: Boolean(data.usage.hasUnlimitedEdits),
    limitReached: Boolean(data.usage.limitReached),
    monthlyLimitReached: Boolean(data.usage.monthlyLimitReached),
    freeGenerationsRemaining: Number(data.usage.freeGenerationsRemaining ?? 0) || 0,
    generationCredits: Number(data.usage.generationCredits ?? 0) || 0,
    editCount: Number(data.usage.editCount ?? 0) || 0,
    monthlyEditCount: Number(data.usage.monthlyEditCount ?? 0) || 0,
    firstPurchaseOffer: isCheckoutOfferId(data.first_purchase_offer) ? data.first_purchase_offer : null,
    freeExport: isFreeExportState(data.usage.freeExport) ? data.usage.freeExport : 'unavailable',
  };
}
