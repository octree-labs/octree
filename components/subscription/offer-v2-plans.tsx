'use client';

import { CalendarCheck, Check, ShieldCheck } from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  GUARANTEE_TITLE,
  TESTIMONIALS,
  guaranteeText,
  offerHighlights,
  offerValueStack,
  proofLine,
  type OfferPlan,
  type OfferPlanCopy,
} from '@/lib/offer-v2/offer';
import type { TrialStep } from '@/lib/plan-copy';

interface OfferV2PlansProps {
  plans: Record<OfferPlan, OfferPlanCopy>;
  plan: OfferPlan;
  onPlanChange: (plan: OfferPlan) => void;
  /**
   * Whether the Deadline Pass is offered here at all. Not next to a free
   * trial: seven paid days beside seven free ones is no offer.
   */
  passAvailable: boolean;
  /** Whether the Deadline Pass card is shown (after "Only need it for one deadline?"). */
  passRevealed: boolean;
  onRevealPass: () => void;
  disabled?: boolean;
}

const SUBSCRIPTION_ORDER: OfferPlan[] = ['annual', 'monthly', 'semester'];

/**
 * The `offer_v2` plan step above its button (lib/offer-v2/offer.ts): three
 * benefit lines, then the plans, annual first, with the Deadline Pass behind
 * a secondary link (the downsell). The host renders the headline, then the
 * charge line and the checkout button directly under the plans, then
 * `OfferV2Reassurance`: nothing sits between the plans and the button, so
 * the button is on screen without scrolling.
 */
export function OfferV2Plans({
  plans,
  plan,
  onPlanChange,
  passAvailable,
  passRevealed,
  onRevealPass,
  disabled = false,
}: OfferV2PlansProps) {
  return (
    <div className="space-y-3">
      <ul className="space-y-1">
        {offerHighlights().map((text) => (
          <li key={text} className="flex gap-2 text-sm text-muted-foreground">
            <Check className="mt-0.5 size-4 shrink-0 text-primary" />
            {text}
          </li>
        ))}
      </ul>

      <div role="radiogroup" aria-label="Plan" className="space-y-2">
        {SUBSCRIPTION_ORDER.map((id) => (
          <PlanOption key={id} copy={plans[id]} selected={plan === id} onSelect={onPlanChange} disabled={disabled} />
        ))}
        {passAvailable &&
          (passRevealed ? (
            <PlanOption
              copy={plans.deadline_pass}
              selected={plan === 'deadline_pass'}
              onSelect={onPlanChange}
              disabled={disabled}
            />
          ) : (
            <button
              type="button"
              onClick={onRevealPass}
              disabled={disabled}
              className="block w-full text-center text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              Only need it for one deadline?
            </button>
          ))}
      </div>
    </div>
  );
}

interface OfferV2ReassuranceProps {
  /**
   * The dated steps of the free trial when the selected plan starts with
   * one (lib/plan-copy.ts `trialSteps`); null for a plan that charges
   * today, which shows the money-back guarantee instead.
   */
  trialSteps: TrialStep[] | null;
  proofCount?: number | null;
}

/**
 * The `offer_v2` plan step below its button: how the trial runs (or the
 * guarantee, for a plan that charges today), everything Pro includes, and
 * the proof line. Reading matter for whoever scrolls; nothing here is needed
 * to buy.
 */
export function OfferV2Reassurance({ trialSteps, proofCount }: OfferV2ReassuranceProps) {
  const proof = proofLine(proofCount);

  return (
    <div className="space-y-4">
      {trialSteps ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3" data-testid="trial-steps">
          <p className="flex items-center gap-2 text-sm font-medium text-emerald-900">
            <CalendarCheck className="size-4 shrink-0 text-emerald-700" />
            How your free trial works
          </p>
          <dl className="mt-2 space-y-1.5">
            {trialSteps.map((step) => (
              <div key={step.when} className="flex gap-3 text-xs text-emerald-900/80">
                <dt className="w-24 shrink-0 font-medium text-emerald-900">{step.when}</dt>
                <dd>{step.what}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <div className="flex gap-3 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3" data-testid="guarantee">
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-emerald-700" />
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-emerald-900">{GUARANTEE_TITLE}</p>
            <p className="text-xs text-emerald-900/80">{guaranteeText()}</p>
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <p className="text-sm font-medium">Everything in Pro</p>
        <ul className="space-y-1.5">
          {offerValueStack().map((text) => (
            <li key={text} className="flex gap-2 text-sm text-muted-foreground">
              <Check className="mt-0.5 size-4 shrink-0 text-primary" />
              {text}
            </li>
          ))}
        </ul>
      </div>

      {proof && <p className="text-center text-xs text-muted-foreground">{proof}</p>}

      {TESTIMONIALS.length > 0 && (
        <div className="space-y-2">
          {TESTIMONIALS.map((t) => (
            <figure key={`${t.name}-${t.quote.slice(0, 16)}`} className="rounded-md border p-3 text-sm">
              <blockquote className="text-foreground">&ldquo;{t.quote}&rdquo;</blockquote>
              <figcaption className="mt-1 text-xs text-muted-foreground">
                {t.name}
                {t.role ? `, ${t.role}` : ''}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}

function PlanOption({
  copy,
  selected,
  onSelect,
  disabled,
}: {
  copy: OfferPlanCopy;
  selected: boolean;
  onSelect: (plan: OfferPlan) => void;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={copy.label}
      disabled={disabled}
      onClick={() => onSelect(copy.id)}
      className={cn(
        'flex w-full items-center gap-3 rounded-lg border bg-background p-3 text-left transition-colors disabled:cursor-not-allowed',
        selected ? 'border-primary ring-1 ring-primary' : 'border-border hover:border-primary/60'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-4 shrink-0 items-center justify-center rounded-full border',
          selected ? 'border-primary' : 'border-muted-foreground/40'
        )}
      >
        {selected && <span className="size-2 rounded-full bg-primary" />}
      </span>
      <span className="flex-1">
        <span className="flex items-center gap-2 text-sm font-medium">
          {copy.label}
          {copy.badge && (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
              {copy.badge}
            </span>
          )}
        </span>
        <span className="block text-xs text-muted-foreground">{copy.detail}</span>
      </span>
      {/* The amount that is billed, with its period: the largest text on the card. */}
      <span className="shrink-0 text-right text-base font-semibold">{copy.price}</span>
    </button>
  );
}
