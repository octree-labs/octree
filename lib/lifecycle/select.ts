/**
 * Eligibility rules for the lifecycle emails, pure over injected rows so
 * they can be unit-tested without Supabase or Stripe. The cron route
 * (app/api/cron/lifecycle) loads the rows, calls `selectLifecycleCandidates`
 * and sends what comes back.
 *
 * Rules (all require an email, no suppression, no opt-out, not already sent,
 * not staff and no subscription relationship — see `hasSubscription`):
 *   welcome    1..3d after sign-up, no project. The Inngest "Welcome to
 *              Octree" goes out at confirmation, so this one waits a day.
 *   limit_hit  free user whose daily counter sits at the limit
 *              (edit_count >= 5) for today or yesterday. `daily_reset_date`
 *              is the day the counter started, set by increment_edit_count.
 *   day7       7..14d after sign-up, has a project
 *   winback    has a Stripe customer, subscription ended >= 7d ago
 *   pro_inactive  entitled to Pro (lib/subscription/entitlement.ts), at
 *              least 7 days into the current billing period, and no
 *              activity for 7 days (no project saved, no document generated,
 *              no AI edit counted). The only template for subscribers; at
 *              most one per calendar month (ledger ref = `YYYY-MM`).
 *   warm_lead_offer  free user who has never paid (not entitled to Pro, no
 *              subscription relationship, no Stripe customer, no one-off
 *              purchase: the discount is for a first purchase only) whose
 *              latest paywall hit (paywall_hits, last 7 days) is an
 *              in-product paywall 1h..3d old: the first-purchase discount
 *              on the first Pro month (lib/checkout-offers.ts). Once per
 *              user under any ledger ref, and mutually exclusive with
 *              limit_hit: whoever got one of the two never gets the other.
 *   plan_step_reminder  a sign-up who has never paid and is still on the
 *              onboarding plan step (onboarding not completed) whose latest
 *              paywall hit is that step, 25h..4d old: one reminder that the
 *              account is a step from ready, naming the free trial when the
 *              plan step offers one. Once per user. Not for anyone who
 *              opened a checkout there: the checkout-recovery sequence
 *              (lib/lifecycle/billing-recovery.ts) is theirs. The plan step
 *              records a hit on arrival and again on the checkout button,
 *              so the 25 hours always run from after the checkout was
 *              opened: by then its session has expired and its email is in
 *              the ledger.
 *
 * One email per user per run, highest-priority template first
 * (warm_lead_offer > plan_step_reminder > limit_hit > day7 > welcome >
 * winback > pro_inactive), oldest-eligible first, capped. Which templates may send is decided by
 * `enabledTemplates` (lib/lifecycle/config.ts): welcome and day7 are paused
 * by default; disabled templates are still evaluated so a dry run can report
 * their eligible counts.
 */
import {
  planStepReminderEmail,
  warmLeadOfferEmail,
  type LifecycleEmailContent,
  type LifecycleTemplate,
  type LifecycleTemplateInput,
  type ScheduledLifecycleTemplate,
} from '@/lib/email/lifecycle';
import { isAdminEmail } from '@/lib/admin';
import { hasUnlimitedEdits } from '@/lib/paywall';
import { isProEntitled, proPassActive } from '@/lib/subscription/entitlement';
import { trialDaysFromEnv } from '@/lib/trial';

export interface LifecycleUserRow {
  userId: string;
  /** null when the auth user has no email (phone/anonymous). */
  email: string | null;
  /** Sign-up time (auth.users.created_at). */
  createdAt: string | null;
  /** user_usage.edit_count: the free daily counter, capped at the limit. */
  editCount: number;
  /** user_usage.daily_reset_date: the day `editCount` started counting. */
  dailyResetDate: string | null;
  isPro: boolean;
  subscriptionStatus: string | null;
  stripeCustomerId: string | null;
  /** user_usage.stripe_subscription_id / current_period_end: the entitlement rule reads them. */
  stripeSubscriptionId?: string | null;
  currentPeriodEnd?: string | null;
  /** user_usage.pro_until: the end of a Deadline Pass (lib/subscription/entitlement.ts). */
  proUntil?: string | null;
  /**
   * user_usage.current_period_start: written by the Stripe webhook when the
   * subscription starts and on every renewal. Null for rows from before the
   * period columns existed.
   */
  currentPeriodStart?: string | null;
  /** `unlimited` and other staff roles never get upsell email. */
  role: string | null;
  /** Earliest projects.created_at for the user, null when they have none. */
  firstProjectAt: string | null;
  /**
   * When the user's last Stripe subscription ended (ended_at / canceled_at),
   * null when unknown or still active. Loaded only for win-back candidates.
   */
  subscriptionEndedAt: string | null;
  /**
   * The latest of: any projects.updated_at (bumped on every file save), any
   * generated_documents.created_at, user_usage.updated_at (bumped by
   * increment_edit_count and consume_generation on every counted edit or
   * generation, for Pro and free alike) and user_usage.daily_reset_date
   * (free users only). Null when none is known. Loaded for the pro_inactive
   * rule.
   */
  lastActivityAt?: string | null;
  /**
   * The user's latest paywall_hits row of the last 7 days, null when none
   * (or the table is not there yet). Loaded for the warm_lead_offer and
   * plan_step_reminder rules.
   */
  lastPaywallHit?: PaywallHit | null;
  /**
   * user_usage.onboarding_completed. False means the user is still on the
   * onboarding plan step; null or absent means unknown (no row), which the
   * plan_step_reminder rule treats as "not known to be there".
   */
  onboardingCompleted?: boolean | null;
  /**
   * The user has a credit_purchases or generation_purchases row, or a bought
   * project_export_unlocks row: they have paid Octree before (credit pack,
   * single generation, export unlock), so the checkout withholds the
   * first-purchase discount. Loaded for warm_lead_offer.
   */
  hasOneOffPurchase?: boolean;
}

export interface PaywallHit {
  /** PaywallFeature: 'ai-edit' | 'export' | 'generate' | 'ats', or 'onboarding' for the plan step. */
  feature: string;
  /** PaywallReason: 'daily_limit' | 'pro_feature' | 'generate_quota' | 'onboarding_required' | ... */
  reason: string;
  createdAt: string;
}

/** `paywall_hits.feature` of the onboarding plan step (app/onboarding/components/plan-step-actions.tsx). */
export const ONBOARDING_PAYWALL_FEATURE = 'onboarding';

export interface LifecycleSelectionInput {
  users: LifecycleUserRow[];
  /** Lower-cased addresses from email_suppressions. */
  suppressedEmails: Iterable<string>;
  /** user ids with email_preferences.marketing_opt_out = true. */
  optedOutUserIds: Iterable<string>;
  /**
   * Already-sent (user_id, template, ref) rows from lifecycle_emails. The
   * scheduled templates match on ref '' (once per user), pro_inactive on
   * the month ref (once per month); the billing-recovery rows never match.
   */
  sent: Iterable<{ userId: string; template: string; ref?: string }>;
  enabledTemplates: ReadonlySet<ScheduledLifecycleTemplate> | ScheduledLifecycleTemplate[];
  now: Date;
  /** Maximum sends per run across all templates. */
  cap?: number;
  /**
   * Days of free trial the onboarding plan step offers (lib/trial.ts), 0
   * for none: plan_step_reminder only mentions a trial that is on offer.
   * Defaults to this deployment's setting.
   */
  trialDays?: number;
}

export interface LifecycleCandidate {
  userId: string;
  email: string;
  template: LifecycleTemplate;
  /** The timestamp that made the user eligible; the run sends oldest first. */
  eligibleSince: number;
  /**
   * Ledger key for the billing-recovery templates: the invoice or Checkout
   * Session id the email is about. The calendar month (`YYYY-MM`) for
   * pro_inactive, which goes out at most once a month. Absent ('' in the
   * table) for the other scheduled templates, which go out once per user.
   */
  ref?: string;
  /** Stored on the ledger row for the follow-up to use (recovery url, plan, amounts). */
  payload?: Record<string, unknown>;
  /**
   * Renders the email for a billing-recovery template, which needs its
   * Stripe data; the scheduled templates render from the app URLs alone.
   */
  render?: (input: LifecycleTemplateInput) => LifecycleEmailContent;
  /** Transactional notices skip the marketing opt-out (suppressions still apply). */
  transactional?: boolean;
}

export interface LifecycleSelection {
  /** Candidates to send this run, in send order (already capped). */
  toSend: LifecycleCandidate[];
  /** Everyone eligible per template before the cap, oldest first. */
  eligible: Record<ScheduledLifecycleTemplate, LifecycleCandidate[]>;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const LIFECYCLE_RULES = {
  welcome: { minAgeMs: 1 * DAY_MS, maxAgeMs: 3 * DAY_MS },
  /**
   * `recencyMs` is measured from 00:00 UTC of `daily_reset_date` (a date,
   * not a timestamp), so 2 days means "the limit was hit today or yesterday".
   */
  limit_hit: { minEdits: 5, recencyMs: 2 * DAY_MS },
  day7: { minAgeMs: 7 * DAY_MS, maxAgeMs: 14 * DAY_MS },
  winback: { minLapsedMs: 7 * DAY_MS },
  pro_inactive: { minIdleMs: 7 * DAY_MS },
  /**
   * Measured from the latest paywall hit: at least an hour (they may still
   * be deciding) and at most three days (the moment has passed). The loader
   * reads `lookbackMs` of paywall_hits.
   */
  warm_lead_offer: { minHitAgeMs: 1 * HOUR_MS, maxHitAgeMs: 3 * DAY_MS, lookbackMs: 7 * DAY_MS },
  /**
   * Measured from the latest hit on the onboarding plan step (arriving
   * there, and the checkout button: app/onboarding/page.tsx). At least 25
   * hours: a Checkout Session opened from that step lives just under a day
   * (lib/checkout-plans.ts) and its recovery email goes out when it
   * expires, so by now anyone who opened one is in the ledger and is left
   * to that sequence. At most four days, which the daily cron cannot miss.
   * Inside the loader's 7 days of paywall_hits.
   */
  plan_step_reminder: { minHitAgeMs: 25 * HOUR_MS, maxHitAgeMs: 4 * DAY_MS },
} as const;

/**
 * Templates never sent to someone who already got one of the listed ones
 * (under any ledger ref). The warm-lead discount and the plain limit_hit
 * upsell pitch the same moment; the plan-step reminder stands aside for the
 * checkout-recovery sequence, which already chases the same sign-up.
 */
const EXCLUDED_BY: Partial<Record<ScheduledLifecycleTemplate, readonly LifecycleTemplate[]>> = {
  warm_lead_offer: ['limit_hit'],
  limit_hit: ['warm_lead_offer'],
  plan_step_reminder: ['checkout_recovery', 'checkout_recovery_offer'],
};

/** Templates that go out at most once per user whatever ref the ledger row has. */
const ONCE_EVER = new Set<ScheduledLifecycleTemplate>(['warm_lead_offer', 'plan_step_reminder']);

export const DEFAULT_SEND_CAP = 200;

/** Templates in the order a user who qualifies for several gets them. */
export const TEMPLATE_PRIORITY: readonly ScheduledLifecycleTemplate[] = [
  'warm_lead_offer',
  'plan_step_reminder',
  'limit_hit',
  'day7',
  'welcome',
  'winback',
  'pro_inactive',
];

/**
 * Statuses that mean the user has a subscription relationship Octree must
 * not upsell or win back against: live (`active`, `trialing`), in dunning
 * (`past_due`: Stripe is still retrying the card), paused through the cancel
 * flow (`paused`, PR #398: free tier until collection resumes), or staff
 * (`unlimited`).
 */
export const SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due', 'paused', 'unlimited']);
const STAFF_ROLES = new Set(['unlimited', 'admin']);

function ms(value: string | null): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/** Pro, or any status in `SUBSCRIPTION_STATUSES`. */
export function hasSubscription(user: LifecycleUserRow): boolean {
  return user.isPro || SUBSCRIPTION_STATUSES.has(user.subscriptionStatus ?? '');
}

/** Staff by role or by the edit/admin email whitelists (lib/paywall, lib/admin). */
export function isStaff(user: LifecycleUserRow): boolean {
  return STAFF_ROLES.has(user.role ?? '') || hasUnlimitedEdits(user.email) || isAdminEmail(user.email);
}

/**
 * Pro right now, by the one entitlement rule (lib/subscription/entitlement.ts)
 * applied to the user_usage row: Stripe is not consulted here, so a stale
 * `active` row whose period end has passed is not Pro, and a bare `is_pro`
 * flag grants nothing.
 */
export function isEntitledToPro(user: LifecycleUserRow, now: Date): boolean {
  return isProEntitled({
    row: {
      is_pro: user.isPro,
      subscription_status: user.subscriptionStatus,
      stripe_subscription_id: user.stripeSubscriptionId ?? null,
      current_period_end: user.currentPeriodEnd ?? null,
      pro_until: user.proUntil ?? null,
    },
    hasUnlimited: hasUnlimitedEdits(user.email),
    now,
  });
}

/** `YYYY-MM` of `now` (UTC): the pro_inactive ledger ref. */
export function monthRef(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** The ledger ref a scheduled template is keyed on this run. */
export function scheduledRef(template: ScheduledLifecycleTemplate, now: Date): string {
  return template === 'pro_inactive' ? monthRef(now) : '';
}

/**
 * Returns the timestamp that makes the user eligible for the template, or
 * null when the rule does not apply. Independent of suppression, opt-out and
 * dedupe, which `selectLifecycleCandidates` layers on top.
 */
export function eligibleSince(user: LifecycleUserRow, template: ScheduledLifecycleTemplate, now: Date): number | null {
  const nowMs = now.getTime();
  if (isStaff(user)) return null;
  // A running Deadline Pass: a week of Pro bought for a deadline. No upsell
  // and no "you have not used Pro" nudge while it runs.
  if (proPassActive({ pro_until: user.proUntil ?? null }, now)) return null;

  if (template === 'pro_inactive') {
    // `unlimited` is a manual grant (staff, partners), not a plan to come back to.
    if (user.subscriptionStatus === 'unlimited' || !isEntitledToPro(user, now)) return null;
    const { minIdleMs } = LIFECYCLE_RULES.pro_inactive;
    // Someone who paid (or renewed) this week is not inactive, whatever the
    // activity tables say: a free user idle for ten days who buys Pro today
    // writes nothing to projects or generated_documents by buying. The quiet
    // week therefore starts no earlier than the period did.
    const periodStart = ms(user.currentPeriodStart ?? null);
    if (periodStart !== null && nowMs - periodStart < minIdleMs) return null;
    const lastActive = ms(user.lastActivityAt ?? null);
    if (lastActive === null || nowMs - lastActive < minIdleMs) return null;
    return Math.max(lastActive, periodStart ?? 0) + minIdleMs;
  }

  if (hasSubscription(user)) return null;

  switch (template) {
    case 'welcome': {
      const created = ms(user.createdAt);
      if (created === null || user.firstProjectAt) return null;
      const age = nowMs - created;
      if (age < LIFECYCLE_RULES.welcome.minAgeMs || age > LIFECYCLE_RULES.welcome.maxAgeMs) return null;
      return created + LIFECYCLE_RULES.welcome.minAgeMs;
    }
    case 'limit_hit': {
      if (user.editCount < LIFECYCLE_RULES.limit_hit.minEdits) return null;
      const resetDay = ms(user.dailyResetDate);
      if (resetDay === null || nowMs - resetDay > LIFECYCLE_RULES.limit_hit.recencyMs) return null;
      return resetDay;
    }
    case 'day7': {
      const created = ms(user.createdAt);
      if (created === null || !user.firstProjectAt) return null;
      const age = nowMs - created;
      if (age < LIFECYCLE_RULES.day7.minAgeMs || age > LIFECYCLE_RULES.day7.maxAgeMs) return null;
      return created + LIFECYCLE_RULES.day7.minAgeMs;
    }
    case 'winback': {
      if (!user.stripeCustomerId) return null;
      const ended = ms(user.subscriptionEndedAt);
      if (ended === null || nowMs - ended < LIFECYCLE_RULES.winback.minLapsedMs) return null;
      return ended + LIFECYCLE_RULES.winback.minLapsedMs;
    }
    case 'warm_lead_offer': {
      // A free user who has never paid: not Pro by the entitlement rule (nor
      // by the `is_pro` flag or a past_due / paused / unlimited status, which
      // hasSubscription above already excluded), no Stripe subscription or
      // customer, and no one-off purchase. The discount is for a first
      // purchase only (the checkout route decides), so anyone with prior
      // payments would be promised a discount the checkout then withholds.
      if (!hasNeverPaid(user, now)) return null;
      // The plan step is not an in-product paywall: its visitors get
      // plan_step_reminder (and, on that step, the trial, not this discount).
      if (user.lastPaywallHit?.feature === ONBOARDING_PAYWALL_FEATURE) return null;
      return hitInWindow(user, LIFECYCLE_RULES.warm_lead_offer, nowMs);
    }
    case 'plan_step_reminder': {
      // Still on the plan step, and known to be: an unknown flag is not "there".
      if (user.onboardingCompleted !== false || !hasNeverPaid(user, now)) return null;
      if (user.lastPaywallHit?.feature !== ONBOARDING_PAYWALL_FEATURE) return null;
      return hitInWindow(user, LIFECYCLE_RULES.plan_step_reminder, nowMs);
    }
  }
}

/**
 * Never paid Octree, by the columns the loader has: not Pro by the
 * entitlement rule, no Stripe subscription or customer, no Deadline Pass and
 * no one-off purchase.
 */
function hasNeverPaid(user: LifecycleUserRow, now: Date): boolean {
  if (user.subscriptionStatus === 'unlimited' || isEntitledToPro(user, now)) return false;
  return !(user.stripeSubscriptionId || user.stripeCustomerId || user.hasOneOffPurchase || user.proUntil);
}

/** The time of the user's latest paywall hit when its age is inside the rule's window, else null. */
function hitInWindow(
  user: LifecycleUserRow,
  rule: { minHitAgeMs: number; maxHitAgeMs: number },
  nowMs: number
): number | null {
  const hit = ms(user.lastPaywallHit?.createdAt ?? null);
  if (hit === null) return null;
  const age = nowMs - hit;
  return age < rule.minHitAgeMs || age > rule.maxHitAgeMs ? null : hit;
}

/** "earlier today" / "yesterday" / "a couple of days ago" for a hit `ageMs` old. */
export function hitWhen(ageMs: number): string {
  if (ageMs < 12 * HOUR_MS) return 'earlier today';
  if (ageMs < 36 * HOUR_MS) return 'yesterday';
  return 'a couple of days ago';
}

/** The warm_lead_offer candidate's render and ledger payload, from the hit. */
function warmLeadExtras(user: LifecycleUserRow, now: Date): Pick<LifecycleCandidate, 'render' | 'payload'> {
  const hit = user.lastPaywallHit!;
  const when = hitWhen(now.getTime() - Date.parse(hit.createdAt));
  return {
    payload: { feature: hit.feature, reason: hit.reason, hit_at: hit.createdAt },
    render: (input) => warmLeadOfferEmail({ ...input, reason: hit.reason, feature: hit.feature, when }),
  };
}

/** The plan_step_reminder candidate's render and ledger payload: the hit, and the trial it names (0 for none). */
function planStepExtras(user: LifecycleUserRow, now: Date, trialDays: number): Pick<LifecycleCandidate, 'render' | 'payload'> {
  const hit = user.lastPaywallHit!;
  const when = hitWhen(now.getTime() - Date.parse(hit.createdAt));
  return {
    payload: { feature: hit.feature, reason: hit.reason, hit_at: hit.createdAt, trial_days: trialDays },
    render: (input) => planStepReminderEmail({ ...input, trialDays, when }),
  };
}

/**
 * Cheap pre-filter for win-back: the users whose Stripe subscriptions are
 * worth reading. Everything except the lapsed-for-7-days check, which needs
 * `subscriptionEndedAt`.
 */
export function isWinbackPrecandidate(user: LifecycleUserRow): boolean {
  return !!user.email && !!user.stripeCustomerId && !hasSubscription(user) && !isStaff(user);
}

export function selectLifecycleCandidates(input: LifecycleSelectionInput): LifecycleSelection {
  const suppressed = new Set(Array.from(input.suppressedEmails, (e) => e.toLowerCase()));
  const optedOut = new Set(input.optedOutUserIds);
  const sentKeys = new Set(Array.from(input.sent, (s) => `${s.userId}:${s.template}:${s.ref ?? ''}`));
  // (user, template) under any ref: the once-ever and mutual-exclusion checks.
  const sentAnyRef = new Set(Array.from(input.sent, (s) => `${s.userId}:${s.template}`));
  const enabled = new Set(input.enabledTemplates);
  const cap = input.cap ?? DEFAULT_SEND_CAP;
  const trialDays = input.trialDays ?? trialDaysFromEnv();

  const eligible: Record<ScheduledLifecycleTemplate, LifecycleCandidate[]> = {
    welcome: [],
    limit_hit: [],
    day7: [],
    winback: [],
    pro_inactive: [],
    warm_lead_offer: [],
    plan_step_reminder: [],
  };

  const claimed = new Set<string>();
  for (const template of TEMPLATE_PRIORITY) {
    const ref = scheduledRef(template, input.now);
    for (const user of input.users) {
      if (!user.email) continue;
      const email = user.email.toLowerCase();
      if (suppressed.has(email) || optedOut.has(user.userId)) continue;
      if (sentKeys.has(`${user.userId}:${template}:${ref}`)) continue;
      if (ONCE_EVER.has(template) && sentAnyRef.has(`${user.userId}:${template}`)) continue;
      if (EXCLUDED_BY[template]?.some((other) => sentAnyRef.has(`${user.userId}:${other}`))) continue;
      const since = eligibleSince(user, template, input.now);
      if (since === null) continue;
      eligible[template].push({
        userId: user.userId,
        email,
        template,
        eligibleSince: since,
        ...(ref ? { ref } : {}),
        ...(template === 'warm_lead_offer' ? warmLeadExtras(user, input.now) : {}),
        ...(template === 'plan_step_reminder' ? planStepExtras(user, input.now, trialDays) : {}),
      });
    }
    eligible[template].sort((a, b) => a.eligibleSince - b.eligibleSince || a.userId.localeCompare(b.userId));
  }

  const toSend: LifecycleCandidate[] = [];
  for (const template of TEMPLATE_PRIORITY) {
    if (!enabled.has(template)) continue;
    for (const candidate of eligible[template]) {
      if (toSend.length >= cap) break;
      if (claimed.has(candidate.userId)) continue;
      claimed.add(candidate.userId);
      toSend.push(candidate);
    }
  }

  return { toSend, eligible };
}
