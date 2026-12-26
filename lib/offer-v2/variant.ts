/**
 * The onboarding offer A/B test: PostHog multivariate feature flag
 * `onboarding-offer-v2` with variants `control` (the plan step and paywall
 * as they were) and `offer_v2` (lib/offer-v2/offer.ts: outcome headline,
 * value stack, guarantee, annual first, Deadline Pass, downsell). Both arms
 * state the charge above the button and offer the same free trial
 * (lib/trial.ts); neither has a countdown. Pure and browser-safe;
 * evaluation is server side (lib/offer-v2/variant-server.ts).
 *
 * `NEXT_PUBLIC_OFFER_V2=on|off` forces a variant for everyone (testing on a
 * preview, or an instant rollback without touching PostHog). Anything else,
 * or unset, leaves it to the flag; an unknown flag value, no PostHog, or a
 * timeout is `control`.
 */

export const OFFER_V2_FLAG_KEY = 'onboarding-offer-v2';

export const OFFER_VARIANTS = ['control', 'offer_v2'] as const;
export type OfferVariant = (typeof OFFER_VARIANTS)[number];

export const DEFAULT_OFFER_VARIANT: OfferVariant = 'control';

export function isOfferVariant(value: unknown): value is OfferVariant {
  return typeof value === 'string' && (OFFER_VARIANTS as readonly string[]).includes(value);
}

/** The variant `NEXT_PUBLIC_OFFER_V2` forces, or null when it leaves it to the flag. */
export function offerVariantOverride(value: string | null | undefined): OfferVariant | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'on') return 'offer_v2';
  if (normalized === 'off') return 'control';
  return null;
}

/** A flag answer (string variant, boolean, undefined) as a variant; anything unknown is control. */
export function offerVariantFromFlag(value: unknown): OfferVariant {
  return isOfferVariant(value) ? value : DEFAULT_OFFER_VARIANT;
}

export function resolveOfferVariant(input: {
  override: string | null | undefined;
  flagValue: unknown;
}): OfferVariant {
  return offerVariantOverride(input.override) ?? offerVariantFromFlag(input.flagValue);
}

/** Whether an account (auth.users.created_at) is in the experiment; unknown dates are not. */
export function inOfferExperiment(createdAt: string | null | undefined, since: string): boolean {
  const created = Date.parse(createdAt ?? '');
  return Number.isFinite(created) && created >= Date.parse(since);
}

/**
 * The variant a request acts on, from what is stored: the env override,
 * else the persisted assignment (user_usage.offer_variant), else control.
 * Checkout uses this; it never evaluates the flag.
 */
export function effectiveOfferVariant(
  persisted: unknown,
  override: string | null | undefined
): OfferVariant {
  return offerVariantOverride(override) ?? (isOfferVariant(persisted) ? persisted : DEFAULT_OFFER_VARIANT);
}

/**
 * What analytics events carry as `offer_variant`. `effectiveOfferVariant`
 * answers `control` for everyone the experiment never assigned (accounts
 * from before it, a flag that timed out, a forced variant), because control
 * is what they are shown. Tagging their events `control` put them in the
 * control arm of any comparison by event property, so an event carries a
 * variant only for an account the experiment assigned, and `unassigned`
 * otherwise.
 */
export type OfferVariantTag = OfferVariant | 'unassigned';

export const UNASSIGNED_OFFER_VARIANT = 'unassigned' as const;

export function isOfferVariantTag(value: unknown): value is OfferVariantTag {
  return value === UNASSIGNED_OFFER_VARIANT || isOfferVariant(value);
}

/**
 * Whether the experiment assigned this account's variant: a stored
 * assignment, and no env override forcing everyone into one arm.
 */
export function isEnrolledInOfferExperiment(persisted: unknown, override: string | null | undefined): boolean {
  return offerVariantOverride(override) === null && isOfferVariant(persisted);
}

/** The analytics tag for a variant that was shown: the variant when enrolled, `unassigned` otherwise. */
export function offerVariantTag(variant: OfferVariant, enrolled: boolean | null | undefined): OfferVariantTag {
  return enrolled ? variant : UNASSIGNED_OFFER_VARIANT;
}
