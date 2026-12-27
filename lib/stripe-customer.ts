import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';

import { placeSubscriptions } from '@/lib/octree-subscription';
import { stripe } from '@/lib/stripe';
import { createAdminClient } from '@/lib/supabase/admin';

const LIVE_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'active',
  'trialing',
  'past_due',
]);

export interface ResolvedStripeCustomer {
  customerId: string;
  /** How the id was found; `stored` means user_usage.stripe_customer_id. */
  source: 'stored' | 'email';
}

/**
 * Whether the customer has a live Octree subscription of this user's. The
 * Stripe account is shared with another product, so a live subscription to
 * that product does not count (lib/octree-subscription.ts): its customer
 * must not be preferred over the one that holds the user's Octree plan, nor
 * be written to `user_usage` as if the user had bought from Octree.
 *
 * `unsure`: a live subscription that could not be placed (Stripe could not
 * say which products are Octree's). Such a customer is still preferred over
 * one with no live subscription, but is never written to the row.
 */
async function liveOctreeSubscription(customerId: string, userId: string): Promise<'yes' | 'unsure' | 'no'> {
  const subs = await stripe.subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 10,
  });
  const live = subs.data.filter((s) => LIVE_STATUSES.has(s.status));
  if (live.length === 0) return 'no';
  const placed = await placeSubscriptions(live, userId);
  if (placed.some((entry) => entry.as === 'octree')) return 'yes';
  return placed.some((entry) => entry.as === 'unsure') ? 'unsure' : 'no';
}

/**
 * True when the stored customer id still points at a live Stripe customer.
 * A customer deleted in the dashboard (or by actions/delete-account.ts) comes
 * back as `{ deleted: true }`; an id Stripe has never seen is `resource_missing`.
 * Any other Stripe error is rethrown so callers see it as they did before.
 */
async function storedCustomerExists(customerId: string): Promise<boolean> {
  try {
    const customer = await stripe.customers.retrieve(customerId);
    return !customer.deleted;
  } catch (error: any) {
    if (error?.code === 'resource_missing') return false;
    throw error;
  }
}

/**
 * Finds the Stripe customer for a signed-in user.
 *
 * 1. Prefer `user_usage.stripe_customer_id` (written by the subscription
 *    webhook, so it always points at the customer that owns the newest
 *    subscription), as long as that customer still exists in Stripe.
 * 2. Otherwise search by email. Checkout creates a new customer object per
 *    session, so one email can map to several customers; pick the newest one
 *    that has an active/trialing/past_due Octree subscription, then the
 *    newest one overall. When the pick has a live Octree subscription,
 *    persist it to `user_usage` so the next call is direct.
 *
 * `supabase` is the caller's user-session client and is only read from. The
 * persist step goes through the service-role client: `stripe_customer_id` is
 * one of the columns the user_usage guard trigger refuses to let the
 * `authenticated` role change.
 *
 * Returns null when the user has no Stripe customer at all.
 */
export async function resolveStripeCustomer(
  supabase: SupabaseClient<any, any, any>,
  user: { id: string; email?: string | null }
): Promise<ResolvedStripeCustomer | null> {
  const { data: usage } = await supabase
    .from('user_usage')
    .select('stripe_customer_id')
    .eq('user_id', user.id)
    .maybeSingle();

  const storedId: string | null = usage?.stripe_customer_id ?? null;
  if (storedId && (await storedCustomerExists(storedId))) {
    return { customerId: storedId, source: 'stored' };
  }

  if (!user.email) return null;

  // Stripe returns customers newest first and never lists deleted ones.
  const customers = await stripe.customers.list({
    email: user.email,
    limit: 100,
  });
  const candidates = customers.data.filter((c) => !c.deleted);
  if (candidates.length === 0) return null;

  let picked: Stripe.Customer | null = null;
  let pickedIsLive = false;

  if (candidates.length === 1) {
    picked = candidates[0];
    pickedIsLive = (await liveOctreeSubscription(picked.id, user.id)) === 'yes';
  } else {
    let unsure: Stripe.Customer | null = null;
    for (const candidate of candidates) {
      const live = await liveOctreeSubscription(candidate.id, user.id);
      if (live === 'yes') {
        picked = candidate;
        pickedIsLive = true;
        break;
      }
      if (live === 'unsure') unsure ??= candidate;
    }
    if (!picked) picked = unsure ?? candidates[0];
  }

  // Only a customer that owns a live Octree subscription, placed for sure,
  // is worth remembering: a stale or wrong id must never replace one the
  // webhook will write.
  if (pickedIsLive && picked.id !== storedId) {
    const { error } = await createAdminClient()
      .from('user_usage')
      .update({ stripe_customer_id: picked.id })
      .eq('user_id', user.id);
    if (error) {
      console.error('Failed to persist stripe_customer_id:', error);
    }
  }

  return { customerId: picked.id, source: 'email' };
}
