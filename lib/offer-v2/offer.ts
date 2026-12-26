/**
 * The `offer_v2` paywall (lib/offer-v2/variant.ts): copy and rules, pure and
 * browser-safe so they are unit tested and shared by the onboarding plan
 * step and the in-product paywall.
 *
 * Everything here is built from the app's real constants. The value stack
 * lists only features that exist (each line says where) and prices come
 * from the visitor's regional catalog (lib/pricing-catalog.ts). No invented
 * numbers or values, and no timers: the plan step has no countdown. (Until
 * 2026-12-26 it counted down a 48-hour first-month discount that /buy and
 * the checkout route went on giving afterwards; it now offers the free
 * trial of lib/trial.ts instead, which has no deadline to count.)
 */

import {
  API_PRO_DAILY_COMPILES,
  COMPILE_ERROR_FIX_ENABLED,
  MONEY_BACK_GUARANTEE_DAYS,
  PRO_MONTHLY_EDIT_LIMIT,
  SUPPORT_EMAIL,
} from '@/data/constants';
import type { PricingCatalog } from '@/lib/pricing-catalog';
import { planHasTrial, trialCta } from '@/lib/plan-copy';

export const OFFER_HEADLINE = 'Finish your paper, thesis or CV in LaTeX before your deadline';
export const OFFER_SUBHEADLINE = 'The AI writes your LaTeX, fixes the errors and compiles it for you.';

/**
 * What Pro includes, as checkmarks. Each line is a shipped feature:
 * - AI edits: PRO_MONTHLY_EDIT_LIMIT, enforced by increment_edit_count.
 * - Compile-error fixes: "Fix with AI" on a failed compile
 *   (lib/compile-error-fix.ts), only while COMPILE_ERROR_FIX_ENABLED.
 * - Generate: unlimited for Pro (consume_generation answers `pro`).
 * - Resume redesign (app/api/resume/redesign) + ATS check (app/api/resume/ats, Pro only).
 * - Export: PDF/ZIP export is a Pro feature (lib/subscription/features.ts).
 * - API + MCP: app/api/v1/compile and app/api/mcp, API_PRO_DAILY_COMPILES a day on Pro.
 * Templates are not listed with a number: the app has no template gallery
 * to count beyond the resume templates.
 */
export function offerValueStack(flags: { compileErrorFix?: boolean } = {}): string[] {
  const compileErrorFix = flags.compileErrorFix ?? COMPILE_ERROR_FIX_ENABLED;
  return [
    `${PRO_MONTHLY_EDIT_LIMIT} AI edits a month: the AI writes and rewrites your LaTeX from a prompt`,
    ...(compileErrorFix ? ['One-click fixes when your document fails to compile'] : []),
    'Generate a full first draft from a prompt',
    'Resume redesign and an ATS check against any job description',
    'Unlimited PDF and ZIP export',
    `Compile API and MCP server for AI agents (${API_PRO_DAILY_COMPILES.toLocaleString('en-US')} compiles a day)`,
  ];
}

/**
 * The three lines above the plans, in both arms of the plan step. Each fits
 * one line, so the plans and the button under them stay in view; the full
 * list (`offerValueStack`) is shown below the button. Same rule as there:
 * only shipped features.
 */
export function offerHighlights(flags: { compileErrorFix?: boolean } = {}): string[] {
  const compileErrorFix = flags.compileErrorFix ?? COMPILE_ERROR_FIX_ENABLED;
  return [
    `${PRO_MONTHLY_EDIT_LIMIT} AI edits a month, written from your prompt`,
    compileErrorFix ? 'One-click fixes when your document fails to compile' : 'Generate a full first draft from a prompt',
    'Unlimited PDF and ZIP export',
  ];
}

/**
 * The guarantee (app/refund-policy): a full refund when Octree does not get
 * the buyer's document compiling within MONEY_BACK_GUARANTEE_DAYS days of
 * the purchase. It has that one condition, so every place that names the
 * guarantee states it, the short form included; none of them promises money
 * back for any reason. The buyer's word is enough: "no proof needed" is
 * what the policy's earlier "no questions asked" meant, said in a way that
 * does not read as "for any reason".
 *
 * It covers purchases that charge today (the semester plan, the Deadline
 * Pass, monthly or annual without a trial). A plan that starts with the
 * free trial is not shown the guarantee: nothing is charged in its first
 * week, so there would be nothing to refund (`planHasGuarantee`).
 */
export const GUARANTEE_TITLE = `${MONEY_BACK_GUARANTEE_DAYS}-day money-back guarantee`;

export function guaranteeText(email: string = SUPPORT_EMAIL, days: number = MONEY_BACK_GUARANTEE_DAYS): string {
  return `If Octree doesn't get your document compiling within ${days} days of your purchase, email ${email} within those ${days} days for a full refund. No proof needed.`;
}

/** One line for Stripe Checkout (`custom_text.submit.message`, max 1200 chars) and /success. */
export function guaranteeLine(email: string = SUPPORT_EMAIL, days: number = MONEY_BACK_GUARANTEE_DAYS): string {
  return `${days}-day money-back guarantee: if Octree doesn't get your document compiling within ${days} days of your purchase, email ${email} within those ${days} days for a full refund. No proof needed.`;
}

/** The short form next to the button; it still carries the condition. */
export function guaranteeShort(days: number = MONEY_BACK_GUARANTEE_DAYS): string {
  return `${days}-day guarantee: your document compiles or you get a full refund.`;
}

/** Whether a plan bought on the offer_v2 paywall carries the guarantee: every plan that charges today. */
export function planHasGuarantee(plan: OfferPlan, trialDays: number | null | undefined): boolean {
  return !planHasTrial(plan, trialDays);
}

/** A real customer quote. Supplied by the owner; none are invented. */
export interface Testimonial {
  quote: string;
  name: string;
  /** e.g. "PhD student, ETH Zurich". */
  role?: string;
}

/** Renders nothing while empty. */
export const TESTIMONIALS: Testimonial[] = [];

/** The plans the offer_v2 plan step sells, in display order. */
export const OFFER_PLANS = ['annual', 'monthly', 'semester', 'deadline_pass'] as const;
export type OfferPlan = (typeof OFFER_PLANS)[number];

export interface OfferPlanCopy {
  id: OfferPlan;
  label: string;
  /**
   * The big number: the amount that is billed, with its period ("$237/yr").
   * Never a per-month breakdown of a yearly charge; that goes in `detail`.
   */
  price: string;
  /** Under the label: how it is billed, and the trial when there is one. */
  detail: string;
  badge?: string;
  /** The primary button while this plan is selected. */
  cta: string;
}

/** "$19.75": a yearly price per month, from cents, rounded to the cent. */
export function perMonthFromAnnual(annualAmount: number): string {
  return `$${(Math.round(annualAmount * 100) / 1200).toFixed(2)}`;
}

/**
 * The plan cards at the visitor's price tier. `trialDays` is what the
 * server granted this user (GET /api/offer): the monthly and annual cards
 * then say so and their button starts the trial; the semester plan and the
 * Deadline Pass always charge today.
 */
export function offerPlanCopy(
  catalog: Pick<PricingCatalog, 'proPlans' | 'deadlinePass'>,
  options: { trialDays?: number | null } = {}
): Record<OfferPlan, OfferPlanCopy> {
  const { monthly, annual, semester } = catalog.proPlans;
  const pass = catalog.deadlinePass;
  const days = options.trialDays ?? 0;
  const perMonth = perMonthFromAnnual(annual.amount);
  return {
    annual: {
      id: 'annual',
      label: 'Annual',
      price: `${annual.price}/yr`,
      detail: planHasTrial('annual', days)
        ? `${days} days free, then billed yearly (${perMonth} a month)`
        : `Billed yearly (${perMonth} a month). Cancel anytime.`,
      badge: annual.badge,
      cta: trialCta('annual', days) ?? `Get Pro for ${annual.price}/yr`,
    },
    monthly: {
      id: 'monthly',
      label: 'Monthly',
      price: `${monthly.price}/mo`,
      detail: planHasTrial('monthly', days)
        ? `${days} days free, then billed monthly`
        : 'Billed monthly. Cancel anytime.',
      cta: trialCta('monthly', days) ?? `Get Pro for ${monthly.price}/mo`,
    },
    semester: {
      id: 'semester',
      label: semester.label,
      price: `${semester.price}/4 mo`,
      detail: `For students. ${semester.tagline}.`,
      badge: semester.badge,
      cta: `Get Pro for ${semester.price} ${semester.intervalLabel}`,
    },
    deadline_pass: {
      id: 'deadline_pass',
      label: 'Deadline Pass',
      price: `${pass.price} once`,
      detail: `${pass.days} days of Pro. No subscription, nothing renews.`,
      cta: `Get ${pass.days} days of Pro for ${pass.price}`,
    },
  };
}

/** Fewer than this and the proof line is not shown (a small number reads as a weak signal). */
export const MIN_PROOF_COUNT = 50;

/** "1,234 documents started on Octree in the last 7 days", or null below MIN_PROOF_COUNT. */
export function proofLine(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < MIN_PROOF_COUNT) return null;
  return `${Math.floor(count).toLocaleString('en-US')} documents started on Octree in the last 7 days`;
}

/** GET /api/offer. */
export interface OfferResponse {
  variant: 'control' | 'offer_v2';
  /**
   * Whether the experiment assigned `variant` to this account. False when
   * it is only the default: an account from before the experiment, a forced
   * variant (NEXT_PUBLIC_OFFER_V2), or a flag that could not be read.
   * Analytics tags those `unassigned` (lib/offer-v2/variant.ts
   * `offerVariantTag`) so they are never counted in an arm. Absent on a
   * failed request, which reads as false.
   */
  enrolled?: boolean;
  /**
   * The free trial this user gets on the monthly and annual plans, decided
   * on the server (lib/trial.ts); null or absent for none. Both arms.
   */
  trial?: { days: number } | null;
  /** offer_v2 only: projects created in the last 7 days (cached), or null. */
  proof?: { count: number } | null;
}
