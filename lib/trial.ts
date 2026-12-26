import { PRO_TRIAL_DAYS } from '@/data/constants';
import {
  neverPurchased,
  type FirstPurchaseOfferContext,
  type FirstPurchaseOfferRow,
} from '@/lib/first-purchase-offer';

/**
 * The free trial of the onboarding plan step: PRO_TRIAL_DAYS days of Pro on
 * the monthly or annual plan, card on file, first charge when it ends.
 *
 * Who gets it is decided on the server and only there: GET /api/offer tells
 * the plan step whether to show trial wording, and POST
 * /api/checkout-session grants the trial only when the same rule still
 * holds. The browser never decides (`withTrial` in the checkout body is a
 * request, not a grant), so trial wording is shown only to people who get
 * one and nobody can open a second trial by calling the API.
 *
 * Eligible: an account that has never bought anything (`neverPurchased`, the
 * first-purchase rule) and has not finished onboarding, i.e. someone on the
 * plan step. A started trial leaves a Stripe customer, a subscription id
 * and `onboarding_completed` on the row, so it cannot be taken twice.
 *
 * The trial is the plan step's one introductory offer: a checkout that
 * carries it never also carries a discount, and its Checkout page has no
 * promotion-code box.
 */

/** The plans a trial can start on. The semester plan and the one-off purchases charge today. */
export const TRIAL_PLANS = ['monthly', 'annual'] as const;
export type TrialPlan = (typeof TRIAL_PLANS)[number];

export function isTrialPlan(plan: unknown): plan is TrialPlan {
  return typeof plan === 'string' && (TRIAL_PLANS as readonly string[]).includes(plan);
}

/**
 * Days of trial this deployment offers: PRO_TRIAL_DAYS, or 0 when it is
 * switched off (PRO_TRIAL_DAYS = 0, or ONBOARDING_TRIAL_ENABLED=false).
 * Server only: the variable is not exposed to the browser, which learns the
 * answer from GET /api/offer.
 */
export function trialDaysFromEnv(env: Record<string, string | undefined> = process.env): number {
  if (env.ONBOARDING_TRIAL_ENABLED === 'false') return 0;
  return Number.isInteger(PRO_TRIAL_DAYS) && PRO_TRIAL_DAYS > 0 ? PRO_TRIAL_DAYS : 0;
}

/** The user_usage columns the trial rule reads. */
export interface TrialRow extends FirstPurchaseOfferRow {
  onboarding_completed?: boolean | null;
}

/**
 * Days of trial the account gets, 0 for none: the switch is on, onboarding
 * is not finished and nothing was ever bought.
 */
export function trialDaysFor(
  row: TrialRow | null | undefined,
  now: Date = new Date(),
  context: FirstPurchaseOfferContext = {}
): number {
  const { env, ...rest } = context;
  const days = trialDaysFromEnv(env);
  if (days === 0 || !row || row.onboarding_completed) return 0;
  return neverPurchased(row, now, rest) ? days : 0;
}

/** When a trial started at `now` ends: the first charge. */
export function trialEndsAt(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

/** The checkout route's answer when a trial was asked for and the account does not get one. */
export const TRIAL_UNAVAILABLE_MESSAGE =
  'The free trial is for first-time subscribers, so it is not available on this account. The plans below show what you would pay today.';
