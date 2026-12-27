import type Stripe from 'stripe';

import { OCTREE_STRIPE_APP } from '@/lib/checkout-plans';
import { stripe } from '@/lib/stripe';
import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';
import { PRICE_LOOKUP_KEYS, PRICE_METADATA_KEY } from '@/lib/stripe-prices';

/*
 * Which subscriptions on a Stripe customer are the user's Octree ones.
 *
 * The Stripe account is shared with other products, and a customer is found
 * by email (lib/stripe-customer.ts), so the customer of an Octree user can
 * carry a subscription to something else. Such a subscription must not make
 * the user Octree Pro, and Octree's cancel, pause and discount routes must
 * not act on it.
 *
 * A subscription counts as Octree's for a user when:
 *
 * - `metadata.app` is set: only when it is ours (a tag always decides; every
 *   subscription the checkout route starts carries it, lib/checkout-plans.ts);
 * - otherwise (subscriptions from before the tag; ones from before
 *   2026-01-11, when the checkout wrote `user_id` on the Checkout Session
 *   only, and ones created by hand in the dashboard, have no metadata at all):
 *   - it names this user (`metadata.user_id`), or
 *   - it bills an Octree price: a catalogue price (lookup key or
 *     `octree_plan` metadata, lib/stripe-prices.ts), one of the two retired
 *     prices (lib/stripe-config.ts) or one of the prices sold before them
 *     (`EARLY_OCTREE_PRICE_IDS`), or
 *   - it bills a product that carries one of those prices (a custom price
 *     added to an Octree product in the dashboard). This is the only step
 *     that asks Stripe, once per server instance, and only for a
 *     subscription the steps above could not place.
 *
 * Anything else is another product's. When the product step cannot be
 * answered (Stripe error, or no Octree price exists yet), the subscription
 * is `unsure`. Each caller decides what that means:
 *
 * - reading who is Pro keeps it: a paying subscriber must never lose Pro to
 *   a lookup that failed;
 * - nothing is written about it (the row, the stored customer id), and the
 *   routes that change a subscription wait: it may be another product's;
 * - the checkout route leaves it out: counting it would block a sale.
 *
 * The webhook has its own, narrower rule (`isOctreeSubscription`,
 * lib/stripe-webhook.ts): an event carries no signed-in user to compare with.
 */

type PriceLike = {
  id?: string;
  lookup_key?: string | null;
  metadata?: Stripe.Metadata | null;
  product?: string | { id: string } | null;
};

export type SubscriptionLike = {
  metadata?: Stripe.Metadata | null;
  items?: { data?: Array<{ price?: PriceLike | null }> | null } | null;
};

/** The part of the Stripe client the product step needs. */
export interface OctreeProductReader {
  prices: {
    list(params: { lookup_keys: string[]; limit: number }): Promise<{ data: Array<Pick<Stripe.Price, 'product'>> }>;
    retrieve(id: string): Promise<Pick<Stripe.Price, 'product'>>;
  };
}

const LOOKUP_KEY_PREFIX = 'octree_';

/**
 * The prices the checkout route sold from 2026-01-05 until the two in
 * lib/stripe-config.ts replaced them on 2026-01-20 (that file's git history;
 * the ids of the Stripe mode in use, chosen as lib/stripe-config.ts does).
 * A subscription bought before 2026-01-11 has no metadata, so only its price
 * (or its product) says it is Octree's.
 */
export const EARLY_OCTREE_PRICE_IDS: readonly string[] = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_')
  ? [
      'price_1SljeIGiQyLSHGp2218XpKqY',
      'price_1Sk6yqGiQyLSHGp2KE9FeLIV',
      'price_1SqiYyGiQyLSHGp2Tdy1FFCy',
      'price_1SqiZzGiQyLSHGp2nYcdGQYL',
    ]
  : ['price_1SlcAwGiQyLSHGp20kQ1Maq3', 'price_1Sm1xOGiQyLSHGp2h5H1FrDN'];

const RETIRED_PRICE_IDS: ReadonlySet<string> = new Set([...Object.values(STRIPE_PRICE_IDS), ...EARLY_OCTREE_PRICE_IDS]);
/** The plans' list prices; a regional price sits on the same product (lib/stripe-prices.ts). */
const PLAN_LOOKUP_KEYS = [PRICE_LOOKUP_KEYS.monthly, PRICE_LOOKUP_KEYS.annual, PRICE_LOOKUP_KEYS.semester];

function pricesOf(subscription: SubscriptionLike): PriceLike[] {
  return (subscription.items?.data ?? []).map((item) => item?.price).filter((price): price is PriceLike => !!price);
}

function isOctreePrice(price: PriceLike): boolean {
  if (typeof price.lookup_key === 'string' && price.lookup_key.startsWith(LOOKUP_KEY_PREFIX)) return true;
  if (price.metadata?.[PRICE_METADATA_KEY]) return true;
  return !!price.id && RETIRED_PRICE_IDS.has(price.id);
}

function productIdOf(price: Pick<PriceLike, 'product'>): string | null {
  const product = price.product;
  if (!product) return null;
  return typeof product === 'string' ? product : product.id ?? null;
}

/**
 * What the subscription itself says, without asking Stripe: `octree`,
 * `other` (tagged for another app), or `unknown` (untagged, does not name
 * this user, and on no price we know).
 */
export function classifySubscription(
  subscription: SubscriptionLike,
  userId: string | null | undefined
): 'octree' | 'other' | 'unknown' {
  const app = subscription.metadata?.app;
  if (app) return app === OCTREE_STRIPE_APP ? 'octree' : 'other';
  if (userId && subscription.metadata?.user_id === userId) return 'octree';
  return pricesOf(subscription).some(isOctreePrice) ? 'octree' : 'unknown';
}

let productIdsOnce: Promise<ReadonlySet<string>> | null = null;

async function loadOctreeProductIds(client: OctreeProductReader): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  // One round of requests, not one after the other: the first status read
  // of a server instance waits for all of them.
  const [keyed, retired] = await Promise.all([
    client.prices.list({ lookup_keys: PLAN_LOOKUP_KEYS, limit: 100 }),
    Promise.all(
      [...RETIRED_PRICE_IDS].map(async (priceId) => {
        try {
          return productIdOf(await client.prices.retrieve(priceId));
        } catch (error: any) {
          // The configured id belongs to the other Stripe mode, or is gone.
          if (error?.code !== 'resource_missing') throw error;
          return null;
        }
      })
    ),
  ]);
  for (const price of keyed.data) {
    const id = productIdOf(price);
    if (id) ids.add(id);
  }
  for (const id of retired) {
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * The products Octree's plans are sold on, read once per server instance.
 * Null when they cannot be told (Stripe error, or no Octree price exists
 * yet); a failure is not remembered, so the next request asks again.
 */
async function octreeProductIds(client: OctreeProductReader): Promise<ReadonlySet<string> | null> {
  const pending = (productIdsOnce ??= loadOctreeProductIds(client));
  try {
    const ids = await pending;
    if (ids.size === 0) {
      if (productIdsOnce === pending) productIdsOnce = null;
      return null;
    }
    return ids;
  } catch (error) {
    if (productIdsOnce === pending) productIdsOnce = null;
    console.error('[octree-subscription] could not read the Octree products:', error);
    return null;
  }
}

/** Test hook: forget the products read by an earlier test. */
export function resetOctreeProductIdsForTests(): void {
  productIdsOnce = null;
}

/**
 * Where a subscription was placed: Octree's, another product's, or `unsure`
 * (only the product step could tell, and it had no answer).
 */
export type SubscriptionPlacement = 'octree' | 'other' | 'unsure';

export interface PlacedSubscription<T> {
  subscription: T;
  as: SubscriptionPlacement;
}

/**
 * Places each of `subscriptions` (all of one Stripe customer) for this user,
 * in the order given. See the rule above. Never throws.
 */
export async function placeSubscriptions<T extends SubscriptionLike>(
  subscriptions: T[],
  userId: string | null | undefined,
  client?: OctreeProductReader
): Promise<Array<PlacedSubscription<T>>> {
  const first = subscriptions.map((subscription) => ({
    subscription,
    as: classifySubscription(subscription, userId),
  }));
  if (!first.some((entry) => entry.as === 'unknown')) {
    return first as Array<PlacedSubscription<T>>;
  }

  const products = await octreeProductIds(client ?? (stripe as unknown as OctreeProductReader));
  return first.map(({ subscription, as }): PlacedSubscription<T> => {
    if (as !== 'unknown') return { subscription, as };
    if (!products) return { subscription, as: 'unsure' };
    const onOctreeProduct = pricesOf(subscription).some((price) => {
      const id = productIdOf(price);
      return !!id && products.has(id);
    });
    return { subscription, as: onOctreeProduct ? 'octree' : 'other' };
  });
}

export interface OctreeSubscriptionOptions {
  /**
   * What to do with an `unsure` subscription. `keep` (default) counts it as
   * Octree's, as every such subscription was before this rule existed.
   * `drop` leaves it out, for the checkout route: there, counting a
   * subscription blocks a sale or withholds an offer.
   */
  whenUnsure?: 'keep' | 'drop';
  client?: OctreeProductReader;
}

/**
 * The subscriptions among `subscriptions` (all of one Stripe customer) that
 * are this user's Octree ones, in the order given. See the rule above.
 */
export async function octreeSubscriptionsOf<T extends SubscriptionLike>(
  subscriptions: T[],
  userId: string | null | undefined,
  options: OctreeSubscriptionOptions = {}
): Promise<T[]> {
  const keepUnsure = (options.whenUnsure ?? 'keep') === 'keep';
  return (await placeSubscriptions(subscriptions, userId, options.client))
    .filter((entry) => entry.as === 'octree' || (keepUnsure && entry.as === 'unsure'))
    .map((entry) => entry.subscription);
}
