import { NextResponse } from 'next/server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { resolveOfferVariant } from '@/lib/offer-v2/variant-server';
import type { OfferResponse } from '@/lib/offer-v2/offer';
import { projectsCreatedLastWeek } from '@/lib/offer-v2/proof-server';
import { introOffersForUser } from '@/lib/first-purchase-offer-server';

export const dynamic = 'force-dynamic';

const NO_STORE = { headers: { 'Cache-Control': 'private, no-store' } };

/**
 * GET /api/offer: which paywall this user sees (`onboarding-offer-v2`) and
 * what it may offer. Called only where the offer is shown (the onboarding
 * plan step, the paywall dialog when it opens): this is where the arm is
 * assigned and stored, once per user (lib/offer-v2/variant-server.ts
 * `resolveOfferVariant`).
 *
 * - `enrolled`: whether the experiment assigned `variant` (false for an
 *   account from before it, a forced variant or an unreadable flag);
 *   analytics tags those `unassigned`.
 * - `trial`: the free trial this user gets on the monthly and annual plans
 *   (lib/trial.ts: never bought anything, onboarding not finished), in both
 *   arms; null otherwise, and the page then shows no trial wording. POST
 *   /api/checkout-session applies the same rule before it grants one.
 * - `proof` (offer_v2 only): projects created on Octree in the last 7 days
 *   (cached, bounded; null on failure, and the line is skipped).
 *
 * There is no deadline and no countdown: nothing here expires.
 *
 * Never fails the page: an error is `control`, not enrolled, no trial.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const admin = createAdminClient();
    const now = new Date();
    const [{ variant, enrolled }, intro] = await Promise.all([
      resolveOfferVariant(admin, user),
      introOffersForUser(supabase, () => admin, user, now),
    ]);
    const trial = intro.trialDays > 0 ? { days: intro.trialDays } : null;
    if (variant !== 'offer_v2') {
      return NextResponse.json({ variant, enrolled, trial } satisfies OfferResponse, NO_STORE);
    }

    const count = await projectsCreatedLastWeek(admin, now.getTime());
    const body: OfferResponse = { variant, enrolled, trial, proof: count !== null ? { count } : null };
    return NextResponse.json(body, NO_STORE);
  } catch (error) {
    console.error('[api/offer] failed; answering control:', error);
    return NextResponse.json({ variant: 'control' } satisfies OfferResponse);
  }
}
