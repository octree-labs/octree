import { discountedAmount } from '@/lib/checkout-offers';
import type { PricingCatalog } from '@/lib/pricing-catalog';
import { isTrialPlan, trialEndsAt } from '@/lib/trial';

/**
 * The words around the checkout button of a plan step: what the button
 * says and what is charged when. Pure and browser-safe; shared by both arms
 * of the onboarding plan step so the charge is stated the same way whichever
 * paywall a visitor sees.
 *
 * Trial wording appears only when the server said this user gets a trial
 * (`trialDays` from GET /api/offer) and the selected plan is one a trial
 * starts on; every other case names the amount charged today.
 */

/** Everything a plan step can have selected. */
export type PlanStepPlan = 'monthly' | 'annual' | 'semester' | 'deadline_pass';

/** Whether this plan starts with the free trial for this user. */
export function planHasTrial(plan: PlanStepPlan, trialDays: number | null | undefined): boolean {
  return typeof trialDays === 'number' && trialDays > 0 && isTrialPlan(plan);
}

/** "Jan 2": a date in the visitor's locale, short enough for one line. */
export function formatChargeDate(date: Date, locale?: string | string[]): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
}

export interface PlanCopyInput {
  plan: PlanStepPlan;
  catalog: Pick<PricingCatalog, 'proPlans' | 'deadlinePass'>;
  /** Days of free trial the server granted (GET /api/offer); 0 or absent for none. */
  trialDays?: number | null;
  /**
   * A checkout offer's percent off the first payment of this plan (/buy,
   * lib/checkout-offers.ts). The host passes it only for a plan the offer
   * covers; a trial takes precedence (a checkout carries one or the other).
   */
  firstPaymentPercentOff?: number | null;
  /** Injected in tests; the trial end is counted from here. */
  now?: Date;
  locale?: string | string[];
}

/**
 * What is charged, and when, for the selected plan: the line that sits
 * between the plans and the button.
 *
 * The trial end is `now` + the trial days, which is the date Stripe charges
 * when the visitor finishes checkout today; "Start today" says so.
 */
export function planChargeLine({
  plan,
  catalog,
  trialDays,
  firstPaymentPercentOff,
  now = new Date(),
  locale,
}: PlanCopyInput): string {
  if (plan === 'deadline_pass') return `${catalog.deadlinePass.price} today. One payment, nothing renews.`;
  const selected = catalog.proPlans[plan];
  const period = plan === 'annual' ? 'a year' : plan === 'monthly' ? 'a month' : selected.intervalLabel;
  if (planHasTrial(plan, trialDays)) {
    const end = formatChargeDate(trialEndsAt(trialDays as number, now), locale);
    return `Start today: free until ${end}, then ${selected.price} ${period}. Cancel before then and you pay nothing.`;
  }
  const today =
    firstPaymentPercentOff && firstPaymentPercentOff > 0
      ? `$${discountedAmount(selected.amount, firstPaymentPercentOff).toFixed(2)}`
      : selected.price;
  return `${today} today, then ${selected.price} ${period} until you cancel.`;
}

/** "Start 7-day free trial", or null when the plan has no trial for this user. */
export function trialCta(plan: PlanStepPlan, trialDays: number | null | undefined): string | null {
  return planHasTrial(plan, trialDays) ? `Start ${trialDays}-day free trial` : null;
}

/** One dated step of the free trial. */
export interface TrialStep {
  when: string;
  what: string;
}

/**
 * How the free trial runs, as three dated steps, or null when the selected
 * plan has no trial for this user. Only what happens: there is no reminder
 * email, so none is promised.
 */
export function trialSteps({ plan, catalog, trialDays, now = new Date(), locale }: PlanCopyInput): TrialStep[] | null {
  if (!planHasTrial(plan, trialDays)) return null;
  const { monthly, annual } = catalog.proPlans;
  const end = formatChargeDate(trialEndsAt(trialDays as number, now), locale);
  const charge = plan === 'annual' ? `${annual.price} for the year` : `${monthly.price} for the month`;
  return [
    { when: 'Today', what: 'Full Pro access. Nothing is charged.' },
    { when: `Until ${end}`, what: 'Cancel in Settings, under Billing, and you pay nothing.' },
    { when: end, what: `Your plan starts and ${charge} is charged.` },
  ];
}
