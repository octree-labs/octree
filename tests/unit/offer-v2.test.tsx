import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import {
  API_PRO_DAILY_COMPILES,
  MONEY_BACK_GUARANTEE_DAYS,
  OFFER_V2_SINCE,
  PRO_MONTHLY_EDIT_LIMIT,
  SUPPORT_EMAIL,
} from '@/data/constants';
import {
  OFFER_V2_FLAG_KEY,
  effectiveOfferVariant,
  inOfferExperiment,
  isEnrolledInOfferExperiment,
  isOfferVariantTag,
  offerVariantFromFlag,
  offerVariantOverride,
  offerVariantTag,
  resolveOfferVariant,
} from '@/lib/offer-v2/variant';
import {
  assignOfferVariant,
  decideOfferVariant,
  evaluateOfferFlag,
  resolveOfferVariant as resolveStoredOfferVariant,
} from '@/lib/offer-v2/variant-server';
import { projectsCreatedLastWeek, resetProofCacheForTests } from '@/lib/offer-v2/proof-server';
import { fetchOffer } from '@/hooks/use-offer';
import * as offerModule from '@/lib/offer-v2/offer';
import {
  GUARANTEE_TITLE,
  MIN_PROOF_COUNT,
  TESTIMONIALS,
  guaranteeLine,
  guaranteeShort,
  guaranteeText,
  offerHighlights,
  offerPlanCopy,
  offerValueStack,
  perMonthFromAnnual,
  planHasGuarantee,
  proofLine,
} from '@/lib/offer-v2/offer';
import { trialSteps } from '@/lib/plan-copy';
import { pricingCatalog } from '@/lib/pricing-catalog';
import { buildCheckoutSessionParams, trialCheckoutMessage } from '@/lib/checkout-plans';
import { OfferV2Plans, OfferV2Reassurance } from '@/components/subscription/offer-v2-plans';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/posthog-server', () => ({
  getPostHogServer: () => null,
  captureServerEventAfterResponse: vi.fn(),
}));

describe('onboarding-offer-v2 variant resolution', () => {
  const NEW = '2026-11-27T10:00:00Z';
  const OLD = '2026-11-20T10:00:00Z';

  it('NEXT_PUBLIC_OFFER_V2=on|off forces the variant; anything else defers to the flag', () => {
    expect(offerVariantOverride('on')).toBe('offer_v2');
    expect(offerVariantOverride(' OFF ')).toBe('control');
    expect(offerVariantOverride('')).toBeNull();
    expect(offerVariantOverride(undefined)).toBeNull();
    expect(offerVariantOverride('true')).toBeNull();
    expect(resolveOfferVariant({ override: 'off', flagValue: 'offer_v2' })).toBe('control');
    expect(resolveOfferVariant({ override: undefined, flagValue: 'offer_v2' })).toBe('offer_v2');
  });

  it('an unknown or missing flag value is control', () => {
    expect(offerVariantFromFlag('offer_v2')).toBe('offer_v2');
    for (const value of [undefined, null, true, false, 'test', 42]) {
      expect(offerVariantFromFlag(value)).toBe('control');
    }
  });

  it('only accounts created at or after OFFER_V2_SINCE are in the experiment', () => {
    expect(OFFER_V2_SINCE).toBe('2026-11-26T00:00:00Z');
    expect(inOfferExperiment('2026-11-26T00:00:00Z', OFFER_V2_SINCE)).toBe(true);
    expect(inOfferExperiment('2026-11-25T23:59:59Z', OFFER_V2_SINCE)).toBe(false);
    expect(inOfferExperiment(null, OFFER_V2_SINCE)).toBe(false);
  });

  it('asks PostHog for a new account and stores the answer', async () => {
    const client = { getFeatureFlag: vi.fn().mockResolvedValue('offer_v2') };
    await expect(
      decideOfferVariant({ userId: 'user-1', createdAt: NEW, persisted: null, env: {}, client })
    ).resolves.toEqual({ variant: 'offer_v2', persist: true, enrolled: true });
    expect(client.getFeatureFlag).toHaveBeenCalledWith(OFFER_V2_FLAG_KEY, 'user-1');
  });

  it('an account created before OFFER_V2_SINCE is shown control without asking PostHog, and is not in the experiment', async () => {
    const client = { getFeatureFlag: vi.fn().mockResolvedValue('offer_v2') };
    await expect(
      decideOfferVariant({ userId: 'old', createdAt: OLD, persisted: null, env: {}, client })
    ).resolves.toEqual({ variant: 'control', persist: false, enrolled: false });
    expect(client.getFeatureFlag).not.toHaveBeenCalled();
  });

  it('a stored assignment wins over PostHog; the env override wins over everything and is never stored', async () => {
    const client = { getFeatureFlag: vi.fn().mockResolvedValue('control') };
    await expect(
      decideOfferVariant({ userId: 'u', createdAt: NEW, persisted: 'offer_v2', env: {}, client })
    ).resolves.toEqual({ variant: 'offer_v2', persist: false, enrolled: true });
    // A forced variant is what everyone is shown; nobody was assigned it.
    await expect(
      decideOfferVariant({ userId: 'u', createdAt: OLD, persisted: 'control', env: { NEXT_PUBLIC_OFFER_V2: 'on' }, client })
    ).resolves.toEqual({ variant: 'offer_v2', persist: false, enrolled: false });
    await expect(
      decideOfferVariant({ userId: 'u', createdAt: NEW, persisted: 'offer_v2', env: { NEXT_PUBLIC_OFFER_V2: 'off' }, client })
    ).resolves.toEqual({ variant: 'control', persist: false, enrolled: false });
    expect(client.getFeatureFlag).not.toHaveBeenCalled();
  });

  it('no PostHog, an error or a timeout: control for now, nothing stored (asked again next time)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(evaluateOfferFlag('u', null)).resolves.toBeNull();
    await expect(
      evaluateOfferFlag('u', { getFeatureFlag: vi.fn().mockRejectedValue(new Error('network')) })
    ).resolves.toBeNull();
    await expect(
      decideOfferVariant({
        userId: 'u',
        createdAt: NEW,
        persisted: null,
        env: {},
        client: { getFeatureFlag: vi.fn().mockRejectedValue(new Error('network')) },
      })
    ).resolves.toEqual({ variant: 'control', persist: false, enrolled: false });

    vi.useFakeTimers();
    try {
      const pending = evaluateOfferFlag('u', { getFeatureFlag: vi.fn(() => new Promise(() => {})) });
      await vi.advanceTimersByTimeAsync(1600);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('assignOfferVariant (GET /api/offer, service role)', () => {
    function admin(stored: string | null, written: unknown[] = [{ offer_variant: 'offer_v2' }]) {
      const select = vi.fn().mockReturnValue({ eq: () => ({ maybeSingle: async () => ({ data: { offer_variant: stored } }) }) });
      const updateSelect = vi.fn().mockResolvedValue({ data: written, error: null });
      const is = vi.fn().mockReturnValue({ select: updateSelect });
      const eq = vi.fn().mockReturnValue({ is });
      const update = vi.fn().mockReturnValue({ eq });
      return { client: { from: vi.fn().mockReturnValue({ select, update }) } as any, update, is };
    }

    it('stores a fresh answer once, only where nothing is stored yet', async () => {
      const a = admin(null);
      const client = { getFeatureFlag: vi.fn().mockResolvedValue('offer_v2') };
      await expect(assignOfferVariant(a.client, { id: 'u', created_at: NEW }, { env: {}, client })).resolves.toBe('offer_v2');
      expect(a.update).toHaveBeenCalledWith({ offer_variant: 'offer_v2' });
      expect(a.is).toHaveBeenCalledWith('offer_variant', null);
    });

    it('returns the stored arm without asking PostHog or writing', async () => {
      const a = admin('control');
      const client = { getFeatureFlag: vi.fn() };
      await expect(assignOfferVariant(a.client, { id: 'u', created_at: NEW }, { env: {}, client })).resolves.toBe('control');
      expect(client.getFeatureFlag).not.toHaveBeenCalled();
      expect(a.update).not.toHaveBeenCalled();
    });

    it('never writes for an old account', async () => {
      const a = admin(null);
      const client = { getFeatureFlag: vi.fn() };
      await expect(assignOfferVariant(a.client, { id: 'u', created_at: OLD }, { env: {}, client })).resolves.toBe('control');
      expect(a.update).not.toHaveBeenCalled();
    });

    describe('says whether the experiment assigned the variant (GET /api/offer `enrolled`)', () => {
      it('a fresh assignment and a stored one are enrolled', async () => {
        const client = { getFeatureFlag: vi.fn().mockResolvedValue('offer_v2') };
        await expect(
          resolveStoredOfferVariant(admin(null).client, { id: 'u', created_at: NEW }, { env: {}, client })
        ).resolves.toEqual({ variant: 'offer_v2', enrolled: true });
        await expect(
          resolveStoredOfferVariant(admin('control').client, { id: 'u', created_at: NEW }, { env: {}, client })
        ).resolves.toEqual({ variant: 'control', enrolled: true });
      });

      it('an account from before the experiment is shown control and is not enrolled', async () => {
        await expect(
          resolveStoredOfferVariant(admin(null).client, { id: 'u', created_at: OLD }, { env: {}, client: { getFeatureFlag: vi.fn() } })
        ).resolves.toEqual({ variant: 'control', enrolled: false });
      });

      it('a forced variant is not enrolled, even over a stored assignment', async () => {
        await expect(
          resolveStoredOfferVariant(admin('control').client, { id: 'u', created_at: NEW }, { env: { NEXT_PUBLIC_OFFER_V2: 'on' }, client: null })
        ).resolves.toEqual({ variant: 'offer_v2', enrolled: false });
      });

      it('a flag that could not be read is control for this request, not enrolled, nothing stored', async () => {
        const a = admin(null);
        await expect(
          resolveStoredOfferVariant(a.client, { id: 'u', created_at: NEW }, { env: {}, client: null })
        ).resolves.toEqual({ variant: 'control', enrolled: false });
        expect(a.update).not.toHaveBeenCalled();
      });

      it('a write that stored nothing (no usage row yet) is not enrolled: checkout would not find an assignment', async () => {
        const client = { getFeatureFlag: vi.fn().mockResolvedValue('offer_v2') };
        // The update matched no row, and the re-read finds no stored variant.
        await expect(
          resolveStoredOfferVariant(admin(null, []).client, { id: 'u', created_at: NEW }, { env: {}, client })
        ).resolves.toEqual({ variant: 'offer_v2', enrolled: false });
      });

      it('never throws: a failing database is control, not enrolled', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const broken = { from: () => { throw new Error('db down'); } } as any;
        await expect(resolveStoredOfferVariant(broken, { id: 'u', created_at: NEW }, { env: {} })).resolves.toEqual({
          variant: 'control',
          enrolled: false,
        });
      });
    });
  });

  it('analytics counts a variant only for an account the experiment assigned', () => {
    // Stored assignment, no override: enrolled.
    expect(isEnrolledInOfferExperiment('offer_v2', undefined)).toBe(true);
    expect(isEnrolledInOfferExperiment('control', '')).toBe(true);
    // Nothing stored (an account from before the experiment, a flag that timed out).
    expect(isEnrolledInOfferExperiment(null, undefined)).toBe(false);
    expect(isEnrolledInOfferExperiment('garbage', undefined)).toBe(false);
    // An override forces everyone into one arm: nobody is enrolled while it is set.
    expect(isEnrolledInOfferExperiment('offer_v2', 'on')).toBe(false);
    expect(isEnrolledInOfferExperiment('control', 'off')).toBe(false);

    expect(offerVariantTag('offer_v2', true)).toBe('offer_v2');
    expect(offerVariantTag('control', true)).toBe('control');
    // Shown control by default is not the control arm.
    expect(offerVariantTag('control', false)).toBe('unassigned');
    expect(offerVariantTag('offer_v2', false)).toBe('unassigned');
    expect(offerVariantTag('control', undefined)).toBe('unassigned');
    expect(isOfferVariantTag('unassigned')).toBe(true);
    expect(isOfferVariantTag('control')).toBe(true);
    expect(isOfferVariantTag('other')).toBe(false);
  });

  it('checkout reads the stored arm (control when none); the override still wins', () => {
    expect(effectiveOfferVariant('offer_v2', undefined)).toBe('offer_v2');
    expect(effectiveOfferVariant(null, undefined)).toBe('control');
    expect(effectiveOfferVariant('garbage', undefined)).toBe('control');
    expect(effectiveOfferVariant('control', 'on')).toBe('offer_v2');
  });
});

describe('offer_v2 copy uses the real constants', () => {
  it('value stack: the Pro edit limit and API limit, compile fixes only while switched on', () => {
    const stack = offerValueStack({ compileErrorFix: true });
    expect(stack[0]).toContain(`${PRO_MONTHLY_EDIT_LIMIT} AI edits a month`);
    expect(stack.some((line) => line.includes(API_PRO_DAILY_COMPILES.toLocaleString('en-US')))).toBe(true);
    expect(stack.some((line) => /compile/i.test(line) && /fix/i.test(line))).toBe(true);
    expect(offerValueStack({ compileErrorFix: false }).some((line) => /fixes when/i.test(line))).toBe(false);
    // No invented dollar values or template counts.
    expect(stack.join(' ')).not.toMatch(/\$|worth|templates/i);
  });

  it('the three lines above the plans are shipped features, each short enough for one line', () => {
    const highlights = offerHighlights({ compileErrorFix: true });
    expect(highlights).toHaveLength(3);
    expect(highlights[0]).toContain(`${PRO_MONTHLY_EDIT_LIMIT} AI edits a month`);
    expect(highlights).toContain('Unlimited PDF and ZIP export');
    expect(highlights.some((line) => /fixes when your document fails to compile/.test(line))).toBe(true);
    // With compile fixes switched off the line is replaced, never promised.
    const without = offerHighlights({ compileErrorFix: false });
    expect(without).toHaveLength(3);
    expect(without.some((line) => /fixes when/i.test(line))).toBe(false);
    expect(without).toContain('Generate a full first draft from a prompt');
    for (const line of [...highlights, ...without]) {
      expect(line.length, line).toBeLessThanOrEqual(52);
      expect(line).not.toMatch(/\$|worth|citations|semantic|collaborat/i);
    }
  });

  it('guarantee names the real support inbox and the guarantee window', () => {
    expect(SUPPORT_EMAIL).toBe('basil@useoctree.com');
    expect(guaranteeText()).toContain(SUPPORT_EMAIL);
    expect(guaranteeText()).toContain(`${MONEY_BACK_GUARANTEE_DAYS} days`);
    expect(guaranteeLine()).toMatch(/^7-day money-back guarantee: /);
    expect(guaranteeLine().length).toBeLessThanOrEqual(1200);
    expect(GUARANTEE_TITLE).toBe('7-day money-back guarantee');
  });

  it('every form of the guarantee states its one condition, and none promises money back for any reason', () => {
    for (const text of [guaranteeText(), guaranteeLine(), guaranteeShort()]) {
      // The condition: the document does not compile.
      expect(text).toMatch(/compil/);
      expect(text).not.toMatch(/no questions asked|any reason|no matter what/i);
    }
    expect(guaranteeShort()).toBe('7-day guarantee: your document compiles or you get a full refund.');
    // The buyer's word is enough, which is all "no questions asked" ever meant here.
    expect(guaranteeText()).toMatch(/No proof needed\.$/);
    expect(guaranteeLine()).toMatch(/No proof needed\.$/);
  });

  it('a plan that starts with the free trial is not sold with the guarantee: nothing is charged in the week it covers', () => {
    expect(planHasGuarantee('annual', 7)).toBe(false);
    expect(planHasGuarantee('monthly', 7)).toBe(false);
    // These charge today, trial or not.
    expect(planHasGuarantee('semester', 7)).toBe(true);
    expect(planHasGuarantee('deadline_pass', 7)).toBe(true);
    for (const plan of ['annual', 'monthly', 'semester', 'deadline_pass'] as const) {
      expect(planHasGuarantee(plan, 0)).toBe(true);
      expect(planHasGuarantee(plan, null)).toBe(true);
    }
  });

  it('testimonials start empty (the owner supplies real ones)', () => {
    expect(TESTIMONIALS).toEqual([]);
  });

  it('proof line only from a real count at or above the threshold', () => {
    expect(proofLine(null)).toBeNull();
    expect(proofLine(MIN_PROOF_COUNT - 1)).toBeNull();
    expect(proofLine(1234)).toBe('1,234 documents started on Octree in the last 7 days');
  });
});

describe('offer_v2 plan cards at every price tier', () => {
  it('the big number is the amount that is billed; the monthly equivalent of a yearly charge is detail', () => {
    expect(perMonthFromAnnual(237)).toBe('$19.75');
    const standard = offerPlanCopy(pricingCatalog('standard'));
    expect(standard.annual.price).toBe('$237/yr');
    expect(standard.annual.detail).toBe('Billed yearly ($19.75 a month). Cancel anytime.');
    expect(standard.monthly.price).toBe('$29.97/mo');
    expect(standard.monthly.detail).toBe('Billed monthly. Cancel anytime.');
    const tier2 = offerPlanCopy(pricingCatalog('tier2'));
    expect(tier2.annual.price).toBe('$141/yr');
    expect(tier2.annual.detail).toContain('$11.75 a month');
    const tier3 = offerPlanCopy(pricingCatalog('tier3'));
    expect(tier3.annual.price).toBe('$93/yr');
    expect(tier3.annual.detail).toContain('$7.75 a month');
    expect(tier3.monthly.price).toBe('$11.97/mo');
    expect(tier3.deadline_pass.price).toBe('$5.99 once');
    expect(tier3.deadline_pass.detail).toContain('7 days of Pro');
    // No card leads with a per-month figure for a charge that is not monthly.
    for (const copy of [standard, tier2, tier3]) {
      expect(copy.annual.price).not.toMatch(/\/mo/);
      expect(copy.semester.price).not.toMatch(/\/mo$/);
    }
  });

  it('the semester plan is named a plan, says it renews, and its button states the period', () => {
    const { semester } = offerPlanCopy(pricingCatalog('standard'));
    expect(semester.label).toBe('Semester plan');
    expect(semester.price).toBe('$87/4 mo');
    expect(semester.detail).toBe('For students. Renews every 4 months until you cancel.');
    expect(semester.cta).toBe('Get Pro for $87 every 4 months');
    expect(`${semester.label} ${semester.detail} ${semester.cta}`).not.toMatch(/pass|one[- ]time|once/i);
    // At a regional price too.
    expect(offerPlanCopy(pricingCatalog('tier3')).semester).toMatchObject({ price: '$36/4 mo', cta: 'Get Pro for $36 every 4 months' });
  });

  it('only the Deadline Pass is a pass: one payment, nothing renews', () => {
    const { deadline_pass: pass } = offerPlanCopy(pricingCatalog('standard'));
    expect(pass).toMatchObject({
      label: 'Deadline Pass',
      price: '$14.99 once',
      detail: '7 days of Pro. No subscription, nothing renews.',
      cta: 'Get 7 days of Pro for $14.99',
    });
  });

  it('without a trial every button names the amount charged today', () => {
    const copy = offerPlanCopy(pricingCatalog('standard'));
    expect(copy.annual.cta).toBe('Get Pro for $237/yr');
    expect(copy.monthly.cta).toBe('Get Pro for $29.97/mo');
    for (const plan of Object.values(copy)) expect(`${plan.detail} ${plan.cta}`).not.toMatch(/free|trial/i);
  });

  it('with a trial, monthly and annual say so and start it; the semester plan and the pass still charge today', () => {
    const copy = offerPlanCopy(pricingCatalog('standard'), { trialDays: 7 });
    expect(copy.annual).toMatchObject({
      price: '$237/yr',
      detail: '7 days free, then billed yearly ($19.75 a month)',
      cta: 'Start 7-day free trial',
    });
    expect(copy.monthly).toMatchObject({ price: '$29.97/mo', detail: '7 days free, then billed monthly', cta: 'Start 7-day free trial' });
    expect(copy.semester.cta).toBe('Get Pro for $87 every 4 months');
    expect(copy.semester.detail).not.toMatch(/free|trial/i);
    expect(copy.deadline_pass.cta).toBe('Get 7 days of Pro for $14.99');
    // The price on a trial card is still what will be billed, never "$0" or "free".
    expect(copy.annual.price).not.toMatch(/free|\$0/i);
  });

  it('carries no discount: the plan step offers the trial, one introductory offer at a time', () => {
    for (const trialDays of [0, 7]) {
      const copy = offerPlanCopy(pricingCatalog('standard'), { trialDays });
      expect(JSON.stringify(copy)).not.toMatch(/% off|first month|WELCOME/i);
      expect(copy.monthly.badge).toBeUndefined();
    }
  });
});

describe('no countdown', () => {
  it('the offer module has no deadline or countdown left to render', () => {
    const names = Object.keys(offerModule).join(' ');
    expect(names).not.toMatch(/deadline|countdown/i);
  });
});

describe('Checkout carries the guarantee for offer_v2 only', () => {
  const base = {
    plan: 'monthly' as const,
    priceId: 'price_1',
    userId: 'user-1',
    customerId: null,
    email: 'a@example.com',
    origin: 'https://app.example',
    nowSeconds: 1_000_000,
  };

  it('offer_v2: custom_text.submit.message and metadata.offer_variant', () => {
    const params = buildCheckoutSessionParams({ ...base, offerVariant: 'offer_v2' });
    expect(params.custom_text?.submit).toEqual({ message: guaranteeLine() });
    expect(params.metadata?.offer_variant).toBe('offer_v2');
  });

  it('offer_v2 with the free trial: the trial terms, not the guarantee', () => {
    const params = buildCheckoutSessionParams({ ...base, offerVariant: 'offer_v2', trialDays: 7 });
    expect(params.custom_text?.submit).toEqual({ message: trialCheckoutMessage(7) });
  });

  it('control: no custom text', () => {
    const params = buildCheckoutSessionParams({ ...base, offerVariant: 'control' });
    expect(params.custom_text).toBeUndefined();
    expect(params.metadata?.offer_variant).toBe('control');
  });
});

describe('<OfferV2Plans />', () => {
  afterEach(() => cleanup());

  const plans = offerPlanCopy(pricingCatalog('standard'));
  const trialPlans = offerPlanCopy(pricingCatalog('standard'), { trialDays: 7 });

  it('lists annual first and hides the Deadline Pass behind the downsell link', () => {
    const onRevealPass = vi.fn();
    render(
      <OfferV2Plans plans={plans} plan="annual" onPlanChange={() => {}} passAvailable passRevealed={false} onRevealPass={onRevealPass} />
    );
    const radios = screen.getAllByRole('radio').map((r) => r.getAttribute('aria-label'));
    expect(radios).toEqual(['Annual', 'Monthly', 'Semester plan']);
    expect(screen.getByRole('radio', { name: 'Annual' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Only need it for one deadline?' }));
    expect(onRevealPass).toHaveBeenCalledTimes(1);
  });

  it('has no countdown, no deadline and no discount on it', () => {
    const { container } = render(
      <OfferV2Plans plans={plans} plan="annual" onPlanChange={() => {}} passAvailable passRevealed={false} onRevealPass={() => {}} />
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('timer')).toBeNull();
    expect(container.textContent).not.toMatch(/ends in|\d+h \d+m|% off|hurry|last chance|only today/i);
  });

  it('shows the billed amount as the largest text on a card, and the monthly equivalent of the yearly plan small', () => {
    render(<OfferV2Plans plans={plans} plan="annual" onPlanChange={() => {}} passAvailable passRevealed={false} onRevealPass={() => {}} />);
    const annual = screen.getByRole('radio', { name: 'Annual' });
    const billed = screen.getByText('$237/yr');
    expect(annual.contains(billed)).toBe(true);
    expect(billed.className).toContain('text-base');
    expect(billed.className).toContain('font-semibold');
    const perMonth = screen.getByText('Billed yearly ($19.75 a month). Cancel anytime.');
    expect(perMonth.className).toContain('text-xs');
    // Nothing on the card is larger than the billed amount.
    expect(annual.innerHTML).not.toMatch(/text-(lg|xl|2xl|3xl)/);
    expect(annual.textContent).not.toContain('$19.75/mo');
  });

  it('puts three benefit lines above the plans and nothing but the plans below them', () => {
    const { container } = render(
      <OfferV2Plans plans={plans} plan="annual" onPlanChange={() => {}} passAvailable passRevealed={false} onRevealPass={() => {}} />
    );
    const text = container.textContent ?? '';
    const highlights = offerHighlights();
    expect(highlights).toHaveLength(3);
    for (const line of highlights) expect(text).toContain(line);
    expect(text.indexOf(highlights[2])).toBeLessThan(text.indexOf('Annual'));
    // The long list, the guarantee and the proof line are below the button (OfferV2Reassurance), not here.
    expect(text).not.toMatch(/money-back|Everything in Pro|documents started|Compile API/);
    // The last thing in the block is the plan group: the host puts the charge line and the button right under it.
    expect(container.firstElementChild?.lastElementChild?.getAttribute('role')).toBe('radiogroup');
  });

  it('with a trial: the cards say so, and the Deadline Pass is not offered beside seven free days', () => {
    render(
      <OfferV2Plans plans={trialPlans} plan="annual" onPlanChange={() => {}} passAvailable={false} passRevealed={false} onRevealPass={() => {}} />
    );
    expect(screen.getByText('7 days free, then billed yearly ($19.75 a month)')).toBeTruthy();
    expect(screen.getByText('7 days free, then billed monthly')).toBeTruthy();
    // Still the billed amount, in the same large text.
    expect(screen.getByText('$237/yr').className).toContain('text-base');
    expect(screen.queryByRole('button', { name: 'Only need it for one deadline?' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Deadline Pass' })).toBeNull();
  });

  it('a revealed Deadline Pass can be selected; a hidden one is never rendered even if revealed', () => {
    const onPlanChange = vi.fn();
    const { rerender } = render(
      <OfferV2Plans plans={plans} plan="deadline_pass" onPlanChange={onPlanChange} passAvailable passRevealed onRevealPass={() => {}} />
    );
    expect(screen.getByRole('radio', { name: 'Deadline Pass' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Monthly' }));
    expect(onPlanChange).toHaveBeenCalledWith('monthly');
    rerender(
      <OfferV2Plans plans={plans} plan="annual" onPlanChange={onPlanChange} passAvailable={false} passRevealed onRevealPass={() => {}} />
    );
    expect(screen.queryByRole('radio', { name: 'Deadline Pass' })).toBeNull();
  });
});

describe('<OfferV2Reassurance /> (below the button)', () => {
  afterEach(() => cleanup());

  it('a plan that charges today: the guarantee with its condition, the full list, and the proof line above the threshold', () => {
    render(<OfferV2Reassurance trialSteps={null} proofCount={1234} />);
    const guarantee = screen.getByTestId('guarantee');
    expect(guarantee.textContent).toContain('7-day money-back guarantee');
    expect(guarantee.textContent).toContain("If Octree doesn't get your document compiling within 7 days of your purchase");
    expect(guarantee.textContent).not.toMatch(/no questions asked/i);
    expect(screen.queryByTestId('trial-steps')).toBeNull();
    for (const line of offerValueStack()) expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByText('1,234 documents started on Octree in the last 7 days')).toBeTruthy();
  });

  it('a plan that starts with the trial: the three dated steps instead of the guarantee, and no reminder promised', () => {
    const steps = trialSteps({
      plan: 'annual',
      catalog: pricingCatalog('standard'),
      trialDays: 7,
      now: new Date('2026-12-26T12:00:00Z'),
      locale: 'en-US',
    });
    render(<OfferV2Reassurance trialSteps={steps} proofCount={10} />);
    const block = screen.getByTestId('trial-steps');
    expect(block.textContent).toContain('How your free trial works');
    expect(block.textContent).toContain('TodayFull Pro access. Nothing is charged.');
    expect(block.textContent).toContain('Until Jan 2Cancel in Settings, under Billing, and you pay nothing.');
    expect(block.textContent).toContain('Jan 2Your plan starts and $237 for the year is charged.');
    expect(block.textContent).not.toMatch(/remind|email you/i);
    expect(screen.queryByTestId('guarantee')).toBeNull();
    // Below the threshold: no proof line.
    expect(screen.queryByText(/documents started/)).toBeNull();
  });
});

describe('bounded fetches', () => {
  it('useOffer falls back to control on a network error or a timeout', async () => {
    const original = global.fetch;
    try {
      // Control, not counted in the experiment, and no trial wording.
      const fallback = { variant: 'control', enrolled: false, trial: null };
      global.fetch = vi.fn().mockRejectedValue(new DOMException('timed out', 'TimeoutError')) as any;
      await expect(fetchOffer('/api/offer', 10)).resolves.toEqual(fallback);
      global.fetch = vi.fn().mockResolvedValue({ ok: false }) as any;
      await expect(fetchOffer('/api/offer', 10)).resolves.toEqual(fallback);
      global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ variant: 'nonsense', trial: { days: 7 } }) }) as any;
      await expect(fetchOffer('/api/offer', 10)).resolves.toEqual(fallback);
      global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ variant: 'offer_v2' }) }) as any;
      await expect(fetchOffer('/api/offer', 10)).resolves.toEqual({ variant: 'offer_v2', enrolled: false, trial: null });
    } finally {
      global.fetch = original;
    }
  });

  it('useOffer keeps only what the server may have sent: a true `enrolled`, a whole positive number of trial days', async () => {
    const original = global.fetch;
    const answer = (body: unknown) => {
      global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => body }) as any;
      return fetchOffer('/api/offer', 10);
    };
    try {
      await expect(answer({ variant: 'offer_v2', enrolled: true, trial: { days: 7 }, proof: { count: 99 } })).resolves.toEqual({
        variant: 'offer_v2',
        enrolled: true,
        trial: { days: 7 },
        proof: { count: 99 },
      });
      await expect(answer({ variant: 'control', enrolled: 'yes', trial: null })).resolves.toMatchObject({ enrolled: false, trial: null });
      for (const days of [0, -3, 2.5, '7', null, undefined, Number.NaN]) {
        await expect(answer({ variant: 'control', enrolled: true, trial: { days } }), String(days)).resolves.toMatchObject({ trial: null });
      }
    } finally {
      global.fetch = original;
    }
  });

  it('the proof count is skipped (null, not cached) on a slow or failing query', async () => {
    resetProofCacheForTests();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const slow = { from: () => ({ select: () => ({ gte: () => new Promise(() => {}) }) }) } as any;
    await expect(projectsCreatedLastWeek(slow, 0, 10)).resolves.toBeNull();
    const failing = { from: () => ({ select: () => ({ gte: async () => ({ count: null, error: new Error('x') }) }) }) } as any;
    await expect(projectsCreatedLastWeek(failing, 0, 10)).resolves.toBeNull();
    const ok = { from: () => ({ select: () => ({ gte: async () => ({ count: 321, error: null }) }) }) } as any;
    await expect(projectsCreatedLastWeek(ok, 0, 10)).resolves.toBe(321);
    // Cached now: the failing client is not consulted.
    await expect(projectsCreatedLastWeek(failing, 1000, 10)).resolves.toBe(321);
  });
});

describe('Checkout guarantee only on Pro plans', () => {
  it('no custom text for the export unlock, a generation credit or a credit pack', () => {
    const base = {
      priceId: 'p',
      userId: 'user-1',
      customerId: null,
      email: null,
      origin: 'https://app.example',
      nowSeconds: 1_000_000,
      offerVariant: 'offer_v2' as const,
    };
    expect(buildCheckoutSessionParams({ ...base, plan: 'credits_100' }).custom_text).toBeUndefined();
    expect(buildCheckoutSessionParams({ ...base, plan: 'generate_single' }).custom_text).toBeUndefined();
    expect(
      buildCheckoutSessionParams({ ...base, plan: 'export_single', projectId: '2f1c7d4e-8a9b-4c3d-9e2f-1a2b3c4d5e6f' }).custom_text
    ).toBeUndefined();
    expect(buildCheckoutSessionParams({ ...base, plan: 'deadline_pass' }).custom_text).toEqual({
      submit: { message: guaranteeLine() },
    });
  });
});
