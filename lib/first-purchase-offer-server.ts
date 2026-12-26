import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { CheckoutOfferId } from '@/lib/checkout-offers';
import { isMissingExportUnlockSchema } from '@/lib/export-unlock';
import { hasUnlimitedEdits } from '@/lib/paywall';
import {
  FIRST_PURCHASE_OFFER_ID,
  firstPurchaseOfferEnabled,
  firstPurchaseOfferFor,
  neverPurchased,
  type FirstPurchaseOfferContext,
  type FirstPurchaseOfferRow,
} from '@/lib/first-purchase-offer';
import { trialDaysFor, type TrialRow } from '@/lib/trial';

/**
 * True when the user has a one-off purchase on record (credit pack, single
 * generation or export unlock). The ledgers are service-role only, so
 * `admin` is the service-role client. Three small existence reads, in
 * parallel, on the user_id indexes (credit_purchases_user_id_idx,
 * generation_purchases_user_id_idx, project_export_unlocks_user_id_idx).
 * Throws on a query error: the caller fails closed.
 */
async function hasOneOffPurchase(admin: SupabaseClient<any, any, any>, userId: string): Promise<boolean> {
  const [credits, generations, unlocks] = await Promise.all([
    admin.from('credit_purchases').select('id').eq('user_id', userId).limit(1),
    admin.from('generation_purchases').select('id').eq('user_id', userId).limit(1),
    // project_export_unlocks also holds the free first export: a row with no
    // Stripe session, at most one per user (the partial unique index of
    // migration 20261108120000). Two rows therefore always include a bought
    // unlock when the user has one.
    admin.from('project_export_unlocks').select('stripe_session_id').eq('user_id', userId).limit(2),
  ]);
  if (credits.error) throw credits.error;
  if (generations.error) throw generations.error;
  // The unlock table arrives with a migration applied by hand
  // (lib/export-unlock.ts): while it is missing, nobody has bought one.
  if (unlocks.error && !isMissingExportUnlockSchema(unlocks.error)) throw unlocks.error;
  // A Deadline Pass sets user_usage.pro_until, which neverPurchased already
  // rules out; no fourth ledger read is needed.
  return (
    (credits.data?.length ?? 0) > 0 ||
    (generations.data?.length ?? 0) > 0 ||
    isPaidExportUnlock(unlocks.data)
  );
}

/** Whether any of these project_export_unlocks rows was bought (the free first export has no Stripe session). */
function isPaidExportUnlock(rows: Array<{ stripe_session_id?: string | null }> | null | undefined): boolean {
  return (rows ?? []).some((row) => !!row?.stripe_session_id);
}

/**
 * What a first-time buyer is offered: the first-purchase discount
 * (lib/first-purchase-offer.ts) and the free trial of the onboarding plan
 * step (lib/trial.ts). Both rest on the same rule (never bought anything)
 * and each has its own switch. A checkout takes one of the two, never both
 * (app/api/checkout-session).
 */
export interface IntroOffers {
  /**
   * The rule itself: nothing was ever bought, the ledgers included. The
   * checkout route honours an offer a link names (an email already sent) on
   * this alone, whatever the switches below say.
   */
  firstPurchase: boolean;
  /** The first-purchase discount the app hands out, or null (also null with its switch off). */
  offer: CheckoutOfferId | null;
  /** Days of free trial on the monthly and annual plans; 0 for none. */
  trialDays: number;
  /**
   * The rule could not be evaluated (a read failed): nothing is offered,
   * and this says it is "unknown", not "has bought before".
   */
  failed?: true;
}

export const NO_INTRO_OFFERS: IntroOffers = { firstPurchase: false, offer: null, trialDays: 0 };
const UNKNOWN_INTRO_OFFERS: IntroOffers = { ...NO_INTRO_OFFERS, failed: true };

type ResolveContext = Omit<FirstPurchaseOfferContext, 'hasPurchaseHistory'> & { now?: Date };

/**
 * The intro offers for a `user_usage` row, with the purchase ledgers
 * consulted. The ledgers are read only for a row that already passes every
 * other check (a user who never paid), so paying users cost no extra
 * query. No Stripe call. Any failure means no offer and no trial.
 */
export async function resolveIntroOffers(
  admin: SupabaseClient<any, any, any>,
  userId: string,
  row: TrialRow | null | undefined,
  context: ResolveContext = {}
): Promise<IntroOffers> {
  const { now = new Date(), env, ...rest } = context;
  if (!neverPurchased(row, now, rest)) return NO_INTRO_OFFERS;
  try {
    if (await hasOneOffPurchase(admin, userId)) return NO_INTRO_OFFERS;
  } catch (error) {
    console.error('[first-purchase-offer] purchase ledger lookup failed:', error);
    return UNKNOWN_INTRO_OFFERS;
  }
  return {
    firstPurchase: true,
    offer: firstPurchaseOfferEnabled(env) ? FIRST_PURCHASE_OFFER_ID : null,
    trialDays: trialDaysFor(row, now, { ...rest, env }),
  };
}

/**
 * `firstPurchaseOfferFor` with the purchase ledgers consulted (GET
 * /api/subscription-status). With the offer switched off the ledgers are
 * not read at all.
 */
export async function resolveFirstPurchaseOffer(
  admin: SupabaseClient<any, any, any>,
  userId: string,
  row: FirstPurchaseOfferRow | null | undefined,
  context: ResolveContext = {}
): Promise<CheckoutOfferId | null> {
  const { now = new Date(), ...rest } = context;
  if (!firstPurchaseOfferFor(row, now, rest)) return null;
  return (await resolveIntroOffers(admin, userId, row, context)).offer;
}

/**
 * The intro offers for the signed-in user of a server-rendered page (/buy)
 * or of GET /api/offer, by the same rule GET /api/subscription-status and
 * the checkout route use: the user_usage row, the allowlist and the ledgers
 * (no Stripe call). One user_usage read, plus the three ledger reads only for
 * an eligible row. Never throws; any failure is no offer and no trial.
 */
export async function introOffersForUser(
  supabase: SupabaseClient<any, any, any>,
  getAdmin: () => SupabaseClient<any, any, any>,
  user: { id: string; email?: string | null },
  now: Date = new Date()
): Promise<IntroOffers> {
  try {
    const { data: row, error } = await supabase.from('user_usage').select('*').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    const hasUnlimited = hasUnlimitedEdits(user.email);
    if (!neverPurchased(row, now, { hasUnlimited })) return NO_INTRO_OFFERS;
    return await resolveIntroOffers(getAdmin(), user.id, row, { hasUnlimited, now });
  } catch (error) {
    console.error('[first-purchase-offer] eligibility check failed:', error);
    return UNKNOWN_INTRO_OFFERS;
  }
}

/** The first-purchase discount alone (see `introOffersForUser`). */
export async function firstPurchaseOfferForUser(
  supabase: SupabaseClient<any, any, any>,
  getAdmin: () => SupabaseClient<any, any, any>,
  user: { id: string; email?: string | null },
  now: Date = new Date()
): Promise<CheckoutOfferId | null> {
  return (await introOffersForUser(supabase, getAdmin, user, now)).offer;
}
