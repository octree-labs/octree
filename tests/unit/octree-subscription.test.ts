import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/stripe', () => ({ stripe: {} }));

import {
  EARLY_OCTREE_PRICE_IDS,
  classifySubscription,
  octreeSubscriptionsOf,
  placeSubscriptions,
  resetOctreeProductIdsForTests,
  type OctreeProductReader,
  type SubscriptionLike,
} from '@/lib/octree-subscription';
import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';

const USER = 'user-1';

type TestSubscription = SubscriptionLike & { id: string; status: string };

function sub(overrides: Record<string, unknown> = {}): TestSubscription {
  return { id: 'sub_1', status: 'active', metadata: {}, items: { data: [] }, ...overrides };
}

function onPrice(price: Record<string, unknown>, overrides: Record<string, unknown> = {}): TestSubscription {
  return sub({ items: { data: [{ price }] }, ...overrides });
}

/** A Stripe client whose Octree plans are sold on `products`. */
function reader(products: string[] = ['prod_octree_monthly', 'prod_octree_annual']) {
  const list = vi.fn(async () => ({ data: products.map((product) => ({ product })) }));
  const retrieve = vi.fn(async (_id: string): Promise<{ product: string }> => {
    throw Object.assign(new Error('No such price'), { code: 'resource_missing' });
  });
  return { client: { prices: { list, retrieve } } as OctreeProductReader, list, retrieve };
}

beforeEach(() => {
  resetOctreeProductIdsForTests();
  vi.restoreAllMocks();
});

describe('classifySubscription (what the subscription itself says)', () => {
  it('a tag decides: ours when it is Octree’s, another product’s otherwise', () => {
    expect(classifySubscription(sub({ metadata: { app: 'octree', user_id: USER } }), USER)).toBe('octree');
    // Tagged ours but bought under another account id (a re-created account): still Octree's.
    expect(classifySubscription(sub({ metadata: { app: 'octree', user_id: 'old-id' } }), USER)).toBe('octree');
    expect(classifySubscription(sub({ metadata: { app: 'another-product', user_id: USER } }), USER)).toBe('other');
    // Even on an Octree price: the tag wins.
    expect(
      classifySubscription(onPrice({ lookup_key: 'octree_pro_monthly' }, { metadata: { app: 'another-product' } }), USER)
    ).toBe('other');
  });

  it('untagged and naming this user: ours (every subscription from before the tag)', () => {
    expect(classifySubscription(sub({ metadata: { user_id: USER } }), USER)).toBe('octree');
  });

  it('untagged on an Octree price: ours, whoever it names (a subscription created by hand names nobody)', () => {
    expect(classifySubscription(onPrice({ id: 'price_new', lookup_key: 'octree_pro_monthly' }), USER)).toBe('octree');
    expect(classifySubscription(onPrice({ id: 'price_r', lookup_key: 'octree_pro_annual__tier3' }), USER)).toBe('octree');
    expect(classifySubscription(onPrice({ id: 'price_s', lookup_key: 'octree_semester_pass' }), USER)).toBe('octree');
    // A price whose lookup key moved to its successor keeps the catalogue's metadata.
    expect(classifySubscription(onPrice({ id: 'price_old', lookup_key: null, metadata: { octree_plan: 'monthly' } }), USER)).toBe('octree');
    // The two retired prices, known by id.
    expect(classifySubscription(onPrice({ id: STRIPE_PRICE_IDS.proAnnual }), USER)).toBe('octree');
    expect(classifySubscription(onPrice({ id: STRIPE_PRICE_IDS.pro }, { metadata: { user_id: 'old-id' } }), USER)).toBe('octree');
  });

  it('no metadata at all, on a price sold before the two retired ones: ours (the checkout wrote no subscription metadata until 2026-01-11)', () => {
    expect(EARLY_OCTREE_PRICE_IDS.length).toBeGreaterThan(0);
    for (const id of EARLY_OCTREE_PRICE_IDS) {
      expect(classifySubscription(onPrice({ id, lookup_key: null, metadata: {} }), USER)).toBe('octree');
    }
  });

  it('untagged, not naming this user, on a price we do not know: cannot tell', () => {
    expect(classifySubscription(sub(), USER)).toBe('unknown');
    expect(classifySubscription(sub({ metadata: { user_id: 'their-user-id' } }), USER)).toBe('unknown');
    expect(classifySubscription(onPrice({ id: 'price_other', lookup_key: 'renamer_pro' }), USER)).toBe('unknown');
    expect(classifySubscription(onPrice({ id: 'price_other', lookup_key: null, metadata: {} }), USER)).toBe('unknown');
    // No signed-in user to compare with.
    expect(classifySubscription(sub({ metadata: { user_id: USER } }), null)).toBe('unknown');
    // Malformed objects do not throw.
    expect(classifySubscription({}, USER)).toBe('unknown');
    expect(classifySubscription({ metadata: null, items: null }, USER)).toBe('unknown');
    expect(classifySubscription({ items: { data: [{ price: null }] } }, USER)).toBe('unknown');
  });
});

describe('placeSubscriptions', () => {
  const own = sub({ id: 'sub_own', metadata: { user_id: USER } });
  const tagged = sub({ id: 'sub_foreign_tag', metadata: { app: 'another-product' } });
  const comped = onPrice({ id: 'price_custom', product: 'prod_octree_monthly' }, { id: 'sub_comped' });
  const renamer = onPrice({ id: 'price_renamer', product: 'prod_renamer' }, { id: 'sub_renamer' });

  it('places each one, in the order given', async () => {
    const { client } = reader();

    const placed = await placeSubscriptions([renamer, own, tagged, comped], USER, client);

    expect(placed.map((entry) => [entry.subscription.id, entry.as])).toEqual([
      ['sub_renamer', 'other'],
      ['sub_own', 'octree'],
      ['sub_foreign_tag', 'other'],
      ['sub_comped', 'octree'],
    ]);
  });

  it('says `unsure`, and only for the ones that needed the products, when they cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client, list } = reader();
    list.mockRejectedValue(new Error('stripe is down'));

    const placed = await placeSubscriptions([renamer, own, tagged, comped], USER, client);

    expect(placed.map((entry) => [entry.subscription.id, entry.as])).toEqual([
      ['sub_renamer', 'unsure'],
      ['sub_own', 'octree'],
      ['sub_foreign_tag', 'other'],
      ['sub_comped', 'unsure'],
    ]);
  });

  it('never asks Stripe when every subscription says what it is', async () => {
    const { client, list } = reader();
    await placeSubscriptions([own, tagged], USER, client);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('octreeSubscriptionsOf', () => {
  it('keeps Octree’s, drops another product’s, in the order given, without asking Stripe', async () => {
    const { client, list } = reader();
    const own = sub({ id: 'sub_own', metadata: { user_id: USER } });
    const tagged = sub({ id: 'sub_tagged', metadata: { app: 'octree', user_id: USER } });
    const foreign = sub({ id: 'sub_foreign', metadata: { app: 'another-product' } });

    const kept = await octreeSubscriptionsOf([foreign, own, tagged], USER, { client });

    expect(kept.map((s) => s.id)).toEqual(['sub_own', 'sub_tagged']);
    expect(list).not.toHaveBeenCalled();
  });

  it('an empty list asks nothing', async () => {
    const { client, list } = reader();
    await expect(octreeSubscriptionsOf([], USER, { client })).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  describe('a subscription it cannot place by itself: the product decides', () => {
    it('drops one on another product’s product (untagged, with that product’s own user id)', async () => {
      const { client, list } = reader();
      const foreign = onPrice(
        { id: 'price_renamer', lookup_key: null, product: 'prod_renamer' },
        { id: 'sub_foreign', metadata: { user_id: 'their-user-id' } }
      );

      await expect(octreeSubscriptionsOf([foreign], USER, { client })).resolves.toEqual([]);
      expect(list).toHaveBeenCalledWith({
        lookup_keys: ['octree_pro_monthly', 'octree_pro_annual', 'octree_semester_pass'],
        limit: 100,
      });
    });

    it('drops one with no metadata on another product’s product (created by hand for that product)', async () => {
      const { client } = reader();
      const foreign = onPrice({ id: 'price_agency', product: { id: 'prod_agency' } }, { id: 'sub_agency' });
      await expect(octreeSubscriptionsOf([foreign], USER, { client })).resolves.toEqual([]);
    });

    it('keeps one created by hand on a custom price of an Octree product', async () => {
      const { client } = reader();
      const comped = onPrice({ id: 'price_custom', lookup_key: null, product: 'prod_octree_monthly' }, { id: 'sub_comped' });
      const expanded = onPrice({ id: 'price_custom2', product: { id: 'prod_octree_annual' } }, { id: 'sub_comped2' });

      const kept = await octreeSubscriptionsOf([comped, expanded], USER, { client });

      expect(kept.map((s) => s.id)).toEqual(['sub_comped', 'sub_comped2']);
    });

    it('counts the products of the two retired prices too (the weekly plan has no catalogue price)', async () => {
      const { client, retrieve } = reader(['prod_octree_monthly']);
      retrieve.mockImplementation(async (id: string) => {
        if (id === STRIPE_PRICE_IDS.pro) return { product: 'prod_octree_weekly' };
        throw Object.assign(new Error('No such price'), { code: 'resource_missing' });
      });
      const weekly = onPrice({ id: 'price_weekly_custom', product: 'prod_octree_weekly' }, { id: 'sub_weekly' });

      const kept = await octreeSubscriptionsOf([weekly], USER, { client });

      expect(kept.map((s) => s.id)).toEqual(['sub_weekly']);
      expect(retrieve).toHaveBeenCalledWith(STRIPE_PRICE_IDS.pro);
      expect(retrieve).toHaveBeenCalledWith(STRIPE_PRICE_IDS.proAnnual);
    });

    it('counts the products of the prices sold before them: a custom price on one is Octree’s', async () => {
      const { client, retrieve } = reader(['prod_octree_monthly']);
      retrieve.mockImplementation(async (id: string) => {
        if (id === EARLY_OCTREE_PRICE_IDS[0]) return { product: 'prod_octree_early' };
        throw Object.assign(new Error('No such price'), { code: 'resource_missing' });
      });
      const early = onPrice({ id: 'price_early_custom', product: 'prod_octree_early' }, { id: 'sub_early' });

      const kept = await octreeSubscriptionsOf([early], USER, { client });

      expect(kept.map((s) => s.id)).toEqual(['sub_early']);
    });

    it('reads the products once per server instance', async () => {
      const { client, list, retrieve } = reader();
      const foreign = onPrice({ id: 'price_renamer', product: 'prod_renamer' });

      await octreeSubscriptionsOf([foreign], USER, { client });
      await octreeSubscriptionsOf([foreign], 'user-2', { client });
      await octreeSubscriptionsOf([foreign, foreign], USER, { client });

      expect(list).toHaveBeenCalledTimes(1);
      // The two retired prices and the ones sold before them, each once.
      expect(retrieve).toHaveBeenCalledTimes(2 + EARLY_OCTREE_PRICE_IDS.length);
    });
  });

  describe('when the products cannot be read', () => {
    it('keeps the subscription by default: a subscriber never loses Pro to a failed lookup', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { client, list } = reader();
      list.mockRejectedValue(new Error('stripe is down'));
      const unsure = onPrice({ id: 'price_x', product: 'prod_x' }, { id: 'sub_unsure' });
      const foreign = sub({ id: 'sub_foreign', metadata: { app: 'another-product' } });

      const kept = await octreeSubscriptionsOf([unsure, foreign], USER, { client });

      // A tag still decides: only the one that needed the products is kept on trust.
      expect(kept.map((s) => s.id)).toEqual(['sub_unsure']);
      expect(error).toHaveBeenCalled();
    });

    it('leaves it out for a caller that asks to (the checkout route)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { client, list } = reader();
      list.mockRejectedValue(new Error('stripe is down'));
      const unsure = onPrice({ id: 'price_x', product: 'prod_x' }, { id: 'sub_unsure' });
      const own = sub({ id: 'sub_own', metadata: { user_id: USER } });

      const kept = await octreeSubscriptionsOf([unsure, own], USER, { client, whenUnsure: 'drop' });

      expect(kept.map((s) => s.id)).toEqual(['sub_own']);
    });

    it('a failure is not remembered: the next request asks again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { client, list } = reader();
      list.mockRejectedValueOnce(new Error('stripe is down'));
      const foreign = onPrice({ id: 'price_renamer', product: 'prod_renamer' });

      await expect(octreeSubscriptionsOf([foreign], USER, { client })).resolves.toHaveLength(1);
      await expect(octreeSubscriptionsOf([foreign], USER, { client })).resolves.toHaveLength(0);
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('a retired price that fails for another reason than "missing" fails the whole read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { client, retrieve } = reader();
      retrieve.mockRejectedValue(Object.assign(new Error('rate limited'), { code: 'rate_limit' }));
      const foreign = onPrice({ id: 'price_renamer', product: 'prod_renamer' });

      await expect(octreeSubscriptionsOf([foreign], USER, { client })).resolves.toHaveLength(1);
    });

    it('no Octree price exists yet (a fresh Stripe account): unsure, and asked again later', async () => {
      const { client, list } = reader([]);
      const unsure = onPrice({ id: 'price_x', product: 'prod_x' });

      await expect(octreeSubscriptionsOf([unsure], USER, { client })).resolves.toHaveLength(1);
      await expect(octreeSubscriptionsOf([unsure], USER, { client, whenUnsure: 'drop' })).resolves.toHaveLength(0);
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('the app’s own Stripe client is used when none is passed, and a client without prices is a failed read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const unsure = onPrice({ id: 'price_x', product: 'prod_x' });
      await expect(octreeSubscriptionsOf([unsure], USER)).resolves.toHaveLength(1);
    });
  });
});
