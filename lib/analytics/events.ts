/**
 * The PostHog event catalogue. Every `capture` in the app (browser or server)
 * takes its name from here so the funnel
 *
 *   sign-up -> onboarding -> first project -> first AI edit -> paywall
 *   -> checkout -> paid -> churn
 *
 * is built from names that cannot drift. Property types are declared next to
 * the names; `track` (lib/analytics/track.ts) and `captureServerEvent`
 * (lib/posthog-server.ts) are typed against them.
 *
 * Privacy: no event carries LaTeX source, prompts, file names or emails.
 * Emails reach PostHog only through `identify`.
 */

import type { CheckoutOfferId } from '@/lib/checkout-offers';

export const AnalyticsEvents = {
  // --- Acquisition and activation (browser) ---
  SIGNUP_COMPLETED: 'signup_completed',
  ONBOARDING_COMPLETED: 'onboarding_completed',
  ONBOARDING_START_OPTION_SELECTED: 'onboarding_start_option_selected',
  PROJECT_CREATED: 'project_created',
  AI_EDIT_REQUESTED: 'ai_edit_requested',
  AI_EDIT_ACCEPTED: 'ai_edit_accepted',
  GENERATE_SUBMITTED: 'generate_submitted',
  GENERATE_COMPLETED: 'generate_completed',
  COMPILE_COMPLETED: 'compile_completed',
  EXPORT_CLICKED: 'export_clicked',
  IMPORT_PREVIEW_SHOWN: 'import_preview_shown',
  IMPORT_PREVIEW_SIGNUP_CLICKED: 'import_preview_signup_clicked',
  // Post-compile "try one AI edit" card (components/editor/first-edit-nudge.tsx)
  FIRST_EDIT_NUDGE_SHOWN: 'first_edit_nudge_shown',
  FIRST_EDIT_NUDGE_CLICKED: 'first_edit_nudge_clicked',
  FIRST_EDIT_NUDGE_DISMISSED: 'first_edit_nudge_dismissed',
  // "Fix with AI" on a failed compile (lib/compile-error-fix.ts)
  COMPILE_ERROR_FIX_SHOWN: 'compile_error_fix_shown',
  COMPILE_ERROR_FIX_CLICKED: 'compile_error_fix_clicked',

  // --- Monetisation (browser) ---
  PAYWALL_SHOWN: 'paywall_shown',
  PAYWALL_DISMISSED: 'paywall_dismissed',
  // offer_v2: the Deadline Pass downsell was revealed (onboarding link, or the dialog's close).
  PAYWALL_DOWNSELL_SHOWN: 'paywall_downsell_shown',
  // Server: a user's onboarding-offer-v2 arm was assigned and stored (once per user; sets the person property).
  OFFER_VARIANT_ASSIGNED: 'offer_variant_assigned',
  EDIT_LIMIT_HIT: 'edit_limit_hit',
  DUNNING_BANNER_CLICKED: 'dunning_banner_clicked',
  // /buy?offer=<id>: the discount banner rendered (app/buy/buy-page-client.tsx).
  OFFER_BANNER_SHOWN: 'offer_banner_shown',

  // --- Server-side (posthog-node) ---
  // Captured by app/api/checkout-session once Stripe has opened the session,
  // so a browser that blocks analytics scripts still counts.
  CHECKOUT_STARTED: 'checkout_started',
  // A free trial was started at Checkout: a card on file, nothing charged yet.
  TRIAL_STARTED: 'trial_started',
  // The first payment of a subscription: at Checkout, or when a trial ends and the card is charged.
  SUBSCRIPTION_STARTED: 'subscription_started',
  SUBSCRIPTION_CANCELED: 'subscription_canceled',
  SUBSCRIPTION_PAST_DUE: 'subscription_past_due',
  SUBSCRIPTION_REACTIVATED: 'subscription_reactivated',
  CANCEL_FLOW_OPENED: 'cancel_flow_opened',
  CANCEL_OFFER_ACCEPTED: 'cancel_offer_accepted',
  // The save step after the cancel reason (components/subscription/cancel-dialog.tsx).
  CANCEL_SAVE_OFFER_SHOWN: 'cancel_save_offer_shown',
  CANCEL_SAVE_OFFER_ACCEPTED: 'cancel_save_offer_accepted',
  SUBSCRIPTION_PAUSED: 'subscription_paused',
  SUBSCRIPTION_RESUMED: 'subscription_resumed',
  SUBSCRIPTION_CANCEL_CONFIRMED: 'subscription_cancel_confirmed',
  IMPORT_COMPLETED: 'import_completed',
  AI_EDIT_SERVED: 'ai_edit_served',
  EDIT_LIMIT_HIT_SERVER: 'edit_limit_hit_server',
  LIFECYCLE_EMAIL_SENT: 'lifecycle_email_sent',
  // Resend webhook (app/api/webhooks/resend): engagement with those emails.
  EMAIL_OPENED: 'email_opened',
  EMAIL_CLICKED: 'email_clicked',
  CREDITS_PURCHASED: 'credits_purchased',
  GENERATE_ALLOWANCE_USED: 'generate_allowance_used',
  GENERATION_PURCHASED: 'generation_purchased',
  // A one-off export unlock for one project was granted (Stripe webhook).
  EXPORT_UNLOCKED: 'export_unlocked',
  // A Deadline Pass was paid and user_usage.pro_until extended (Stripe webhook or /success).
  PRO_PASS_PURCHASED: 'pro_pass_purchased',
  // A Deadline Pass was fully refunded or disputed and its days taken back (Stripe webhook).
  PRO_PASS_REVOKED: 'pro_pass_revoked',
  // The free first export was used on a project (actions/claim-free-export.ts).
  EXPORT_FREE_USED: 'export_free_used',
  // Billing recovery (Stripe webhook + lifecycle cron)
  CHECKOUT_ABANDONED: 'checkout_abandoned',
  // The buyer left Stripe Checkout with its back link (app/checkout/canceled).
  CHECKOUT_CANCELED: 'checkout_canceled',
  CHECKOUT_RECOVERY_EMAIL_SENT: 'checkout_recovery_email_sent',
  PAYMENT_FAILED_EMAIL_SENT: 'payment_failed_email_sent',
  PRO_ENTITLEMENT_REVOKED: 'pro_entitlement_revoked',
  // Public compile API and MCP server (app/api/v1, app/api/mcp, actions/api-keys.ts)
  API_KEY_CREATED: 'api_key_created',
  API_COMPILE: 'api_compile',
  API_QUOTA_EXCEEDED: 'api_quota_exceeded',
  // Device authorization for headless agents (app/api/v1/device, app/activate)
  DEVICE_CODE_ISSUED: 'device_code_issued',
  DEVICE_AUTHORIZATION_APPROVED: 'device_authorization_approved',
  DEVICE_AUTHORIZATION_DENIED: 'device_authorization_denied',
  DEVICE_TOKEN_ISSUED: 'device_token_issued',
  // OAuth 2.1 authorization server for MCP clients (app/oauth, lib/oauth)
  OAUTH_CLIENT_REGISTERED: 'oauth_client_registered',
  OAUTH_AUTHORIZED: 'oauth_authorized',
  OAUTH_DENIED: 'oauth_denied',
  OAUTH_TOKEN_ISSUED: 'oauth_token_issued',
  OAUTH_TOKEN_REFRESHED: 'oauth_token_refreshed',
  OAUTH_TOKEN_REVOKED: 'oauth_token_revoked',
} as const;

export type AnalyticsEvent = (typeof AnalyticsEvents)[keyof typeof AnalyticsEvents];

export type SignupProvider = 'email' | 'google' | (string & {});
export type OnboardingPlan = 'free' | 'pro';
/** `onboarding`: the plan step of /onboarding under the onboarding paywall (data/constants.ts ONBOARDING_PAYWALL_REQUIRED). */
export type PaywallFeature = 'ai-edit' | 'export' | 'generate' | 'ats' | 'onboarding';
/**
 * `free_export_used`: the export paywall for a free user who already spent
 * the free first export (data/constants.ts FREE_FIRST_EXPORT_ENABLED).
 */
export type PaywallReason =
  | 'daily_limit'
  | 'pro_feature'
  | 'monthly_limit'
  | 'generate_quota'
  | 'free_export_used'
  /** A new user's onboarding plan step, which has no free path. */
  | 'onboarding_required';
/** Where a paywall was shown: the in-product dialog, or the onboarding plan step. */
export type PaywallPlacement = 'dialog' | 'onboarding';
/** What the paywall can sell: the subscription, one generation credit / export, or the Deadline Pass. */
export type PaywallOffer = 'pro' | 'single' | 'pass';
/** An arm of the `onboarding-offer-v2` experiment (lib/offer-v2/variant.ts). */
export type OfferArm = 'control' | 'offer_v2';
/**
 * `offer_variant` on an event: the arm, for an account the experiment
 * assigned; `unassigned` for everyone else (an account from before the
 * experiment, a forced variant, a flag that could not be read). Those are
 * shown the control paywall, and until 2026-12-26 their events said
 * `control`, which put them in the control arm of any comparison by this
 * property. Compare `control` with `offer_v2` and leave `unassigned` out.
 */
export type OfferVariantProperty = OfferArm | 'unassigned';
/** The save step's offers (lib/stripe-subscription.ts SAVE_ONCE_COUPON_ID, a 1-month pause). */
export type CancelSaveOffer = 'discount_once' | 'pause_1m';
/** Recurring plans. `weekly` is retired for new purchases but still appears on legacy subscriptions. */
export type CheckoutPlan = 'monthly' | 'annual' | 'semester' | 'weekly';
/**
 * Everything checkout can sell: the recurring plans, the one-time AI edit
 * credit pack, the one-off generation credit and the one-off export unlock
 * for one project (prices: data/constants.ts).
 */
export type PurchasePlan =
  | CheckoutPlan
  | 'credits_100'
  | 'generate_single'
  | 'export_single'
  /** The one-off Deadline Pass: 7 days of Pro (lib/checkout-plans.ts). */
  | 'deadline_pass';
/** How a generation was paid for (consume_generation in the database). */
export type GenerationKind = 'pro' | 'free' | 'credit';
export const CHECKOUT_SOURCES = ['onboarding', 'paywall', 'settings', 'generate-preview', 'toolbar', 'buy'] as const;
export type CheckoutSource = (typeof CHECKOUT_SOURCES)[number];
/** Validates a `source` sent by the browser before it reaches Stripe metadata. */
export function isCheckoutSource(value: unknown): value is CheckoutSource {
  return typeof value === 'string' && (CHECKOUT_SOURCES as readonly string[]).includes(value);
}
/**
 * How a project came to exist. `upload` / `paste` / `sample` / `blank` are the
 * "Start with your document" options (onboarding step and the empty
 * dashboard); `import` is the dashboard Import dialog (ZIP); `generate` is the
 * AI generator; `blank` is also the dashboard "New Project" dialog.
 */
export type ProjectSource = 'upload' | 'paste' | 'sample' | 'blank' | 'generate' | 'import';
/**
 * What a new user picked on the "Start with your document" screen. The four
 * cards map 1:1 onto a ProjectSource; `generate` is the small text link and
 * `later` is "I'll do this later".
 */
export type StartOptionChoice = 'upload' | 'paste' | 'sample' | 'blank' | 'resume' | 'generate' | 'later';
export type StartOptionContext = 'onboarding' | 'dashboard';
/** `?from=` on /generate; anything else (deep link, sidebar, bookmark) is `direct`. */
export type GenerateEntry = StartOptionContext | 'direct';
const GENERATE_ENTRIES: ReadonlySet<string> = new Set(['onboarding', 'dashboard']);
export function generateEntryFromParam(value: string | null | undefined): GenerateEntry {
  return value && GENERATE_ENTRIES.has(value) ? (value as GenerateEntry) : 'direct';
}
export function isGenerateEntry(value: unknown): value is GenerateEntry {
  return value === 'direct' || (typeof value === 'string' && GENERATE_ENTRIES.has(value));
}
/**
 * Why a generation attempt did not produce a document. Short categories
 * only; the raw message never leaves the browser.
 */
export type GenerateErrorKind =
  | 'aborted'
  | 'quota'
  | 'too_large'
  | 'request_failed'
  | 'no_stream'
  | 'stream_error'
  /** The stream ended with neither a document nor an error (connection cut). */
  | 'incomplete'
  /** The model ran out of output tokens or time before `\end{document}`. */
  | 'truncated'
  /** The model finished but what came back was not a LaTeX document. */
  | 'invalid_output'
  /** The route reported an error (provider failure, bad response). */
  | 'server_error'
  | 'empty'
  | 'unknown';
/**
 * Why a compile failed (lib/analytics/compile.ts). The LaTeX buckets come
 * from the first `! ` line of the log; the rest are transport failures that
 * never reached TeX (`request_rejected`: the service refused the request
 * itself, e.g. too large or an invalid file path; `network`: no usable
 * response at all).
 */
export type CompileErrorKind =
  | 'missing_package'
  | 'undefined_control_sequence'
  | 'missing_dollar'
  | 'missing_brace'
  | 'latex_error'
  | 'timeout'
  | 'service_unavailable'
  | 'unauthorized'
  | 'request_rejected'
  | 'network';
/** Which surface of the public API served a request. */
export type ApiVia = 'rest' | 'mcp';
export type ApiAuthMethod = 'api_key' | 'device' | 'oauth';
export type CancelOffer = 'pause' | 'discount';
/** Stripe's `cancellation_details.feedback` enum. */
export type CancelFeedback =
  | 'unused'
  | 'too_expensive'
  | 'missing_features'
  | 'low_quality'
  | 'switched_service'
  | 'other';
export type ExportFormat = 'pdf' | 'zip';
/** Every email the lifecycle ledger can record (lib/email/lifecycle). */
export type LifecycleEmailTemplate =
  | 'welcome'
  | 'limit_hit'
  | 'day7'
  | 'winback'
  | 'pro_inactive'
  | 'warm_lead_offer'
  | 'plan_step_reminder'
  | 'payment_failed'
  | 'payment_failed_reminder'
  | 'checkout_recovery'
  | 'checkout_recovery_offer';
/** Which control on the logged-out import landing started sign-up. */
export type ImportPreviewCta = 'google' | 'email' | 'login';
/** The one-click prompts on the post-compile nudge (lib/first-edit-nudge.ts). */
export type FirstEditNudgeSuggestion =
  | 'fix_formatting'
  | 'tighten_abstract'
  | 'tighten_introduction'
  | 'check_citations'
  | 'add_toc';

/** Shared by `compile_error_fix_shown` and `compile_error_fix_clicked`. */
export interface CompileErrorFixProperties {
  error_kind: CompileErrorKind;
  /** TeX error lines in the log (0 when no log came back). */
  error_count: number;
  /** Successful compiles on this browser so far; see `compile_completed.compile_index`. */
  compile_index: number | null;
}

export interface AnalyticsEventProperties {
  [AnalyticsEvents.SIGNUP_COMPLETED]: {
    provider: SignupProvider;
    /** 'tools' when an OAuth sign-up arrived from tools.useoctree.com (app/auth/oauth/route.ts). */
    referral_source?: 'tools';
  };
  [AnalyticsEvents.ONBOARDING_COMPLETED]: {
    plan: OnboardingPlan;
    /** The "how did you find Octree" answer from the onboarding form (free plan only). */
    referral_source?: string;
    /**
     * Pro only, from the subscription's Checkout metadata
     * (lib/checkout-plans.ts): which plan was bought, which button in the
     * app started the checkout and, for /generate, how the visitor got there.
     */
    checkout_plan?: CheckoutPlan;
    source?: CheckoutSource;
    entry?: GenerateEntry;
  };
  [AnalyticsEvents.ONBOARDING_START_OPTION_SELECTED]: {
    option: StartOptionChoice;
    /** `onboarding`: the final onboarding step; `dashboard`: the empty dashboard. */
    context: StartOptionContext;
  };
  [AnalyticsEvents.PROJECT_CREATED]: { source: ProjectSource };
  [AnalyticsEvents.AI_EDIT_REQUESTED]: {
    has_selection: boolean;
    attachment_count: number;
  };
  [AnalyticsEvents.AI_EDIT_ACCEPTED]: { count: number; mode: 'single' | 'all' };
  [AnalyticsEvents.GENERATE_SUBMITTED]: {
    attachment_count: number;
    is_continuation: boolean;
    /** Characters in the prompt as typed. */
    prompt_length: number;
    /** Raw bytes of the attachments (before base64). */
    attachment_bytes: number;
    /** Where the visit to /generate started; ties a submission back to the
     * `onboarding_start_option_selected` or dashboard card that sent it. */
    entry: GenerateEntry;
  };
  /**
   * One generation attempt ended (hooks/use-generate.ts): exactly one per
   * `generate_submitted` or retry, success or not. `duration_ms` runs from
   * the request leaving the browser to the document being saved.
   */
  [AnalyticsEvents.GENERATE_COMPLETED]: {
    success: boolean;
    duration_ms: number;
    is_continuation: boolean;
    error_kind?: GenerateErrorKind;
    /** Characters of LaTeX produced, on success. */
    latex_length?: number;
    prompt_length: number;
    attachment_count: number;
    attachment_bytes: number;
    /** The model's stop reason as the route saw it (`end_turn`, `max_tokens`,
     * or `deadline` when the route stopped reading); absent when the stream
     * never got that far. */
    stop_reason?: string;
    output_tokens?: number;
  };
  /**
   * One compile ended (hooks/use-editor-compilation.ts). Failures and the
   * browser's first FIRST_COMPILES_UNSAMPLED successes are always captured;
   * later successes 1 in N (`sample_rate` says which).
   */
  [AnalyticsEvents.COMPILE_COMPLETED]: {
    success: boolean;
    duration_ms: number;
    /** 1 when this capture was not sampled, otherwise the N of "1 in N". */
    sample_rate: number;
    /**
     * Successful compiles seen on this browser, counted in localStorage: on
     * success the ordinal of this one (1 = first ever success); on failure
     * the successes so far (0 = the user has never compiled successfully).
     * `null` when storage is unavailable.
     */
    compile_index: number | null;
    /**
     * Whether the compile service reported errors. Always true on failure;
     * true on success when a PDF came back alongside a failed TeX run (the
     * editor shows that PDF and no error UI). The `error_*` properties below
     * are present whenever this is true.
     */
    had_errors: boolean;
    error_kind?: CompileErrorKind;
    /** First `! ` line of the log (or the error message), at most 200 chars. */
    error_summary?: string;
    /** Number of `! ` lines in the log, when a log came back. */
    error_count?: number;
    /** HTTP status of the compile response, when there was one. */
    http_status?: number;
  };
  [AnalyticsEvents.EXPORT_CLICKED]: {
    format: ExportFormat;
    allowed: boolean;
    /** This project has a one-off export unlock (project_export_unlocks). */
    unlocked: boolean;
    /** The click uses the account's free first export. */
    free_first?: boolean;
  };
  /**
   * The logged-out /import/start landing finished loading its PDF preview.
   * `source` is the draft's origin slug (e.g. `tools:templates:x`); `ok` is
   * false when the compile failed or the preview was unavailable.
   */
  [AnalyticsEvents.IMPORT_PREVIEW_SHOWN]: {
    source: string;
    ok: boolean;
    reason?: 'compile_failed' | 'unavailable' | 'too_large' | 'unsupported' | 'not_found';
  };
  /** A sign-up / log-in control on that landing was clicked. */
  [AnalyticsEvents.IMPORT_PREVIEW_SIGNUP_CLICKED]: {
    source: string;
    method: ImportPreviewCta;
    preview_ok: boolean | null;
  };
  /**
   * The "Your PDF is ready. Try one AI edit on it" card after a user's first
   * successful compile; shown at most once per user.
   */
  [AnalyticsEvents.FIRST_EDIT_NUDGE_SHOWN]: {
    /** Which three prompts were offered, in order. */
    suggestions: FirstEditNudgeSuggestion[];
  };
  [AnalyticsEvents.FIRST_EDIT_NUDGE_CLICKED]: { suggestion: FirstEditNudgeSuggestion };
  [AnalyticsEvents.FIRST_EDIT_NUDGE_DISMISSED]: Record<string, never>;
  /**
   * A failed compile offered "Fix with AI" (hooks/use-compile-error-fix.ts):
   * once per failed compile, when the error panel or bar rendered with it.
   */
  [AnalyticsEvents.COMPILE_ERROR_FIX_SHOWN]: CompileErrorFixProperties;
  /** That offer was clicked; the prompt goes to the agent chat as an AI edit. */
  [AnalyticsEvents.COMPILE_ERROR_FIX_CLICKED]: CompileErrorFixProperties;

  [AnalyticsEvents.PAYWALL_SHOWN]: {
    feature: PaywallFeature;
    reason: PaywallReason;
    offers?: PaywallOffer[];
    /** The first-purchase offer shown on the Pro offer (lib/first-purchase-offer.ts); absent when none. */
    offer?: CheckoutOfferId;
    /** Absent on events from before the onboarding paywall: those are all `dialog`. */
    placement?: PaywallPlacement;
    /** `onboarding-offer-v2` variant; absent before the experiment. */
    offer_variant?: OfferVariantProperty;
    /** Days of free trial this paywall offered (lib/trial.ts); absent when it offered none. */
    trial_days?: number;
  };
  [AnalyticsEvents.OFFER_VARIANT_ASSIGNED]: {
    offer_variant: OfferArm;
    /** PostHog person property, so every event can be split by arm. */
    $set: { offer_variant: OfferArm };
  };
  [AnalyticsEvents.PAYWALL_DOWNSELL_SHOWN]: {
    placement: PaywallPlacement;
    offers: PaywallOffer[];
    offer_variant: OfferVariantProperty;
    feature?: PaywallFeature;
  };
  [AnalyticsEvents.PAYWALL_DISMISSED]: { feature: PaywallFeature; reason?: PaywallReason };
  [AnalyticsEvents.EDIT_LIMIT_HIT]: { is_pro: boolean; source: 'chat' | 'accept' };
  /**
   * A Stripe Checkout Session was opened (app/api/checkout-session, server
   * side). `source` is 'unknown' only for a request that sent no valid
   * source; every in-app button sends one.
   */
  [AnalyticsEvents.CHECKOUT_STARTED]: {
    plan: PurchasePlan;
    source: CheckoutSource | 'unknown';
    entry?: GenerateEntry;
    /** The session starts with the free trial (granted by the server, lib/trial.ts). */
    with_trial: boolean;
    /** Its length in days, when `with_trial`. */
    trial_days?: number;
    mode: 'subscription' | 'payment';
    /** Stripe price lookup_key (lib/stripe-prices.ts). */
    price_lookup_key: string;
    /** Regional price tier (lib/regional-pricing.ts) and the IP country it came from. */
    price_tier?: 'standard' | 'tier2' | 'tier3';
    country?: string | null;
    /** The Checkout Session id, to join with `subscription_started` / `checkout_abandoned`. */
    session_id: string;
    captured: 'server';
    /**
     * The checkout offer applied to the session (lib/checkout-offers.ts);
     * undefined when none was asked for, or Stripe refused it.
     */
    offer?: CheckoutOfferId;
    /** Present when an offer was asked for: whether the discount made it onto the session. */
    offer_applied?: boolean;
    /** The checkout came from the onboarding plan step while it had no free path. */
    onboarding_paywall?: boolean;
    /** A subscription bought during a Deadline Pass: billing starts when the pass ends (trial_end). */
    trial_until_pass_end?: boolean;
    /** `onboarding-offer-v2` variant, evaluated server side (also on the Stripe metadata). */
    offer_variant?: OfferVariantProperty;
  };
  /**
   * The /buy offer banner. `auto: true` when the page applied the
   * first-purchase offer itself (no `?offer=` in the URL).
   */
  [AnalyticsEvents.OFFER_BANNER_SHOWN]: { offer: CheckoutOfferId; auto?: boolean };
  /** The past-due banner's "Update card" was clicked (opens the billing portal). */
  [AnalyticsEvents.DUNNING_BANNER_CLICKED]: { location: 'dashboard' | 'editor' };

  /**
   * A Checkout Session completed with a free trial: the subscription is
   * `trialing`, a card is on file and nothing was charged. The sale is
   * `subscription_started` with `from_trial`, when the first invoice after
   * the trial is paid; a trial that is cancelled, or whose card declines
   * and is never recovered, does not get one.
   */
  [AnalyticsEvents.TRIAL_STARTED]: {
    plan: CheckoutPlan | 'unknown';
    interval: 'month' | 'week' | 'year' | 'day' | 'unknown';
    trial_days: number;
    /** The plan's price before tax: what is charged when the trial ends. */
    amount: number | null;
    currency: string | null;
    source?: CheckoutSource;
    entry?: GenerateEntry;
    offer_variant?: OfferVariantProperty;
  };
  /**
   * The first payment of a subscription (the "paid" funnel step). Captured
   * when a Checkout Session completes paid, or, for a subscription that
   * began with the free trial, when its first invoice after the trial is
   * paid (`from_trial`, on Stripe's `invoice.paid`).
   *
   * A subscription bought while a Deadline Pass is running is captured at
   * checkout with `amount: 0`: Stripe reports that session as paid, and
   * the first charge, when the pass ends, sends nothing more.
   */
  [AnalyticsEvents.SUBSCRIPTION_STARTED]: {
    plan: CheckoutPlan | 'unknown';
    interval: 'month' | 'week' | 'year' | 'day' | 'unknown';
    /** What was charged, tax included: the Checkout total; for `from_trial`, the first invoice. */
    amount: number | null;
    currency: string | null;
    /** Which button started the checkout (Checkout Session metadata). */
    source?: CheckoutSource;
    /** For a checkout from /generate: how the visitor reached /generate. */
    entry?: GenerateEntry;
    /** `onboarding-offer-v2` variant at checkout (Checkout Session metadata). */
    offer_variant?: OfferVariantProperty;
    /**
     * The first charge came at the end of the plan step's free trial;
     * `trial_days` is its length.
     */
    from_trial?: boolean;
    trial_days?: number;
  };
  [AnalyticsEvents.SUBSCRIPTION_CANCELED]: {
    /** `at_period_end`: user turned off renewal; `deleted`: Stripe ended it. */
    kind: 'at_period_end' | 'deleted';
    status: string;
  };
  [AnalyticsEvents.SUBSCRIPTION_PAST_DUE]: { status: string };
  [AnalyticsEvents.SUBSCRIPTION_REACTIVATED]: {
    previous_status: string | null;
    status: string;
  };
  [AnalyticsEvents.CANCEL_FLOW_OPENED]: {
    is_paused: boolean;
    has_discount: boolean;
    cancel_at_period_end: boolean;
  };
  [AnalyticsEvents.CANCEL_OFFER_ACCEPTED]: { offer: CancelOffer };
  [AnalyticsEvents.CANCEL_SAVE_OFFER_SHOWN]: {
    feedback: CancelFeedback;
    offers: CancelSaveOffer[];
    has_missing_feature: boolean;
  };
  [AnalyticsEvents.CANCEL_SAVE_OFFER_ACCEPTED]: {
    offer: CancelSaveOffer;
    feedback?: CancelFeedback;
  };
  [AnalyticsEvents.SUBSCRIPTION_PAUSED]: {
    months: number;
    /** Unix seconds; when Stripe resumes collection on its own. */
    resumes_at: number;
  };
  [AnalyticsEvents.SUBSCRIPTION_RESUMED]: {
    /** `user`: the Resume button; a scheduled resume is not an app event. */
    source: 'user';
  };
  [AnalyticsEvents.SUBSCRIPTION_CANCEL_CONFIRMED]: {
    feedback: CancelFeedback;
    has_comment: boolean;
    /** `missing_features` only: the user's answer to "Which feature?" (trimmed, at most 200 chars). */
    missing_feature?: string;
    /** Whether the save step was shown before this confirmation. */
    save_offer_shown?: boolean;
  };
  [AnalyticsEvents.IMPORT_COMPLETED]: {
    source: string;
    title_length: number;
    /** Files the project was created with (1 for a single-file draft). */
    file_count: number;
  };
  [AnalyticsEvents.AI_EDIT_SERVED]: {
    model: string;
    is_pro: boolean;
    sample_rate: number;
  };
  [AnalyticsEvents.EDIT_LIMIT_HIT_SERVER]: { is_pro: boolean };
  /** One lifecycle email went out (app/api/cron/lifecycle, or the Stripe webhook for billing recovery). */
  [AnalyticsEvents.LIFECYCLE_EMAIL_SENT]: {
    template: LifecycleEmailTemplate;
  };
  /** Resend reported an open of a ledgered email (app/api/webhooks/resend). */
  [AnalyticsEvents.EMAIL_OPENED]: {
    template: LifecycleEmailTemplate;
  };
  /** Resend reported a click; `link` is hostname + path only, never the query. */
  [AnalyticsEvents.EMAIL_CLICKED]: {
    template: LifecycleEmailTemplate;
    link?: string;
  };
  /** A Checkout Session expired unpaid (Stripe webhook); `amount` in major units. */
  [AnalyticsEvents.CHECKOUT_ABANDONED]: {
    plan: PurchasePlan | 'unknown';
    amount: number | null;
    currency: string | null;
    mode: 'subscription' | 'payment' | 'setup';
    /**
     * Whether a recovery email can follow: Stripe issued a recovery URL for
     * it, or it carried an introductory offer (free trial, first-purchase
     * discount), whose emails link back into the app.
     */
    recoverable: boolean;
  };
  /**
   * The buyer left Stripe Checkout through its back link, before the session
   * expired. `return_path` is the app path they were sent back to, without
   * the query.
   */
  [AnalyticsEvents.CHECKOUT_CANCELED]: {
    plan: PurchasePlan | 'unknown';
    source: CheckoutSource | 'unknown';
    return_path: string;
  };
  /** A recovery email for an expired checkout went out. */
  [AnalyticsEvents.CHECKOUT_RECOVERY_EMAIL_SENT]: {
    template: 'checkout_recovery' | 'checkout_recovery_offer';
    plan: PurchasePlan | 'unknown';
    /** The offer email carried a promotion code. */
    has_offer: boolean;
  };
  /** A dunning email went out; `amount` in major units. */
  [AnalyticsEvents.PAYMENT_FAILED_EMAIL_SENT]: {
    template: 'payment_failed' | 'payment_failed_reminder';
    amount: number | null;
    currency: string | null;
    /** Stripe has another automatic retry scheduled. */
    has_retry: boolean;
    /**
     * What sent a `payment_failed` notice: the cron's sweep of past-due
     * subscriptions that never got one. Absent for the webhook's send and
     * the reminder (additive: existing insights keep matching).
     */
    trigger?: 'sweep';
  };
  /** A credit pack was paid for (Stripe webhook); `amount` in major units. */
  [AnalyticsEvents.CREDITS_PURCHASED]: {
    credits: number;
    amount: number | null;
    currency: string | null;
  };
  /** One generation started; `kind` says what paid for it. */
  [AnalyticsEvents.GENERATE_ALLOWANCE_USED]: {
    kind: GenerationKind;
    is_continuation: boolean;
  };
  /** A one-off generation credit was bought (Stripe webhook). */
  [AnalyticsEvents.GENERATION_PURCHASED]: {
    credits: number;
    amount: number | null;
    currency: string | null;
  };
  /**
   * A paid `export_single` Checkout Session unlocked export for one project
   * (Stripe webhook, grant_export_unlock). Captured once per session;
   * `amount` in major units.
   */
  /**
   * A free (non-entitled) user's first export: the server granted the free
   * export on this project (a project_export_unlocks row, source
   * 'free_first'). Once per account. Server side (`captured: 'server'`).
   */
  [AnalyticsEvents.EXPORT_FREE_USED]: {
    project_id: string;
    format: ExportFormat;
  };
  [AnalyticsEvents.PRO_PASS_REVOKED]: {
    reason: 'refund' | 'dispute';
    session_id: string;
    /** ISO pro_until after the rollback (never earlier than the moment of the refund). */
    pro_until: string;
  };
  [AnalyticsEvents.PRO_PASS_PURCHASED]: {
    plan: 'deadline_pass';
    days: number;
    /** ISO end of Pro after this pass (stacked onto any pass still running). */
    pro_until: string;
    session_id: string;
    amount: number | null;
    currency: string | null;
    /** `webhook` or `success_page`: whichever granted first (the ledger makes it once). */
    granted_by: 'webhook' | 'success_page';
    source?: CheckoutSource;
    entry?: GenerateEntry;
    offer_variant?: OfferVariantProperty;
  };
  [AnalyticsEvents.EXPORT_UNLOCKED]: {
    project_id: string;
    session_id: string;
    amount: number | null;
    source?: CheckoutSource;
    entry?: GenerateEntry;
  };
  /**
   * GET /api/subscription-status found `user_usage` still claiming Pro for
   * a subscription Stripe reports as gone, and rewrote the row to the free
   * tier (lib/subscription/entitlement.ts). `missing` is a Stripe 404.
   */
  [AnalyticsEvents.PRO_ENTITLEMENT_REVOKED]: {
    reason: 'canceled' | 'incomplete_expired' | 'missing';
    previous_status: string | null;
  };
  /** A user created an API key in Settings (the key itself is never sent). */
  [AnalyticsEvents.API_KEY_CREATED]: {
    active_keys: number;
  };
  /**
   * One compile through the public API: POST /api/v1/compile (`rest`) or
   * the MCP `compile_latex` / `check_latex` tools (`mcp`). `ok` false with
   * an `error_kind` is a LaTeX failure, or a service failure
   * (`timeout`, `service_unavailable`, `request_rejected`).
   */
  [AnalyticsEvents.API_COMPILE]: {
    ok: boolean;
    error_kind?: CompileErrorKind;
    via: ApiVia;
    duration_ms: number;
    source_bytes: number;
    plan: 'free' | 'pro';
    /** `check` for MCP check_latex (its own daily counter), else `compile`. */
    mode?: 'compile' | 'check';
    /** Whether a signed PDF link was handed out (successful compiles that asked for one). */
    pdf_url?: boolean;
    /** How the caller authenticated: a Settings key, a device-flow key, or an OAuth access token. */
    auth_method?: ApiAuthMethod;
  };
  /** A compile was refused by the daily API quota (lib/api/quota.ts). */
  [AnalyticsEvents.API_QUOTA_EXCEEDED]: {
    via: ApiVia;
    limit: number;
    plan: 'free' | 'pro';
    counter?: 'compiles' | 'checks';
  };
  /**
   * An agent started device authorization (POST /api/v1/device/code).
   * distinct_id is `device:<request id>` (no user yet). `client_name` is
   * what the agent called itself, as shown on /activate.
   */
  [AnalyticsEvents.DEVICE_CODE_ISSUED]: {
    client_name: string | null;
    scope: string;
    request_id: string;
   $process_person_profile?: boolean; };
  /** The user approved a device at /activate; an API key was created (never sent). */
  [AnalyticsEvents.DEVICE_AUTHORIZATION_APPROVED]: {
    client_name: string | null;
    request_id: string;
  };
  [AnalyticsEvents.DEVICE_AUTHORIZATION_DENIED]: {
    client_name: string | null;
    request_id: string;
  };
  /** The agent collected its API key from POST /api/v1/device/token (the key is never sent). */
  [AnalyticsEvents.DEVICE_TOKEN_ISSUED]: {
    client_name: string | null;
    request_id: string;
    /** Seconds from issue to collection. */
    seconds_to_complete: number;
  };
  /**
   * A client registered at POST /oauth/register (RFC 7591). distinct_id is
   * `oauth-client:<client id>` (no user yet).
   */
  [AnalyticsEvents.OAUTH_CLIENT_REGISTERED]: {
    client_id: string;
    client_name: string | null;
    redirect_kinds: string;
    $process_person_profile?: boolean;
  };
  /** The user approved a client on /oauth/authorize (a code was issued; never sent). */
  [AnalyticsEvents.OAUTH_AUTHORIZED]: {
    client_kind: 'dcr' | 'cimd';
    client_name: string | null;
    /** cimd: the metadata document host; dcr: null. */
    client_host: string | null;
    scope: string;
  };
  [AnalyticsEvents.OAUTH_DENIED]: {
    client_kind: 'dcr' | 'cimd';
    client_name: string | null;
    client_host: string | null;
  };
  /** A code was exchanged for tokens (a new grant). Tokens are never sent. */
  [AnalyticsEvents.OAUTH_TOKEN_ISSUED]: {
    grant_id: string;
    client_kind: 'dcr' | 'cimd';
    client_name: string | null;
  };
  [AnalyticsEvents.OAUTH_TOKEN_REFRESHED]: {
    grant_id: string;
    client_kind: 'dcr' | 'cimd';
  };
  /** A grant or OAuth access token was revoked: by the user (Settings) or the client (/oauth/revoke). */
  [AnalyticsEvents.OAUTH_TOKEN_REVOKED]: {
    grant_id: string;
    by: 'user' | 'client';
    what: 'grant' | 'access_token';
  };
}

/**
 * The legacy `annual` flag of createCheckoutSession: `true` buys the
 * $9.99/month price. `false` used to buy the retired $4.99/week price and is
 * now refused by the route, so it is still reported honestly as `weekly`.
 */
export function checkoutPlanFromAnnualFlag(annual: boolean): CheckoutPlan {
  return annual ? 'monthly' : 'weekly';
}

export function paywallReasonForFeature(feature: PaywallFeature): PaywallReason {
  return feature === 'ai-edit' ? 'daily_limit' : 'pro_feature';
}
