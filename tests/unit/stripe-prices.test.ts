import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  PRICE_LOOKUP_KEYS,
  getOrCreatePrice,
  resetPriceCacheForTests,
  type PriceClient,
} from '@/lib/stripe-prices';
import { STRIPE_PRICE_IDS } from '@/lib/stripe-config';

function makeClient(overrides: Partial<{ list: any; create: any; retrieve: any }> = {}) {
  const list = overrides.list ?? vi.fn().mockResolvedValue({ data: [] });
  const create =
    overrides.create ?? vi.fn(async (params: any) => ({ id: `price_${params.lookup_key}`, ...params }));
  const retrieve = overrides.retrieve ?? vi.fn(async (id: string) => ({ id, product: `prod_of_${id}` }));
  const client = { prices: { list, create, retrieve } } as unknown as PriceClient;
  return { client, list, create, retrieve };
}

describe('getOrCreatePrice', () => {
  beforeEach(() => {
    resetPriceCacheForTests();
  });

  it('creates the monthly price at $29.97 on the legacy $9.99 price\'s product when no keyed price exists', async () => {
    const { client, create, retrieve } = makeClient();

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.monthly, client);

    expect(id).toBe('price_octree_pro_monthly');
    expect(retrieve).toHaveBeenCalledWith(STRIPE_PRICE_IDS.proAnnual);
    const [params, options] = create.mock.calls[0];
    expect(params).toMatchObject({
      unit_amount: 2997,
      recurring: { interval: 'month' },
      lookup_key: 'octree_pro_monthly',
      transfer_lookup_key: true,
      product: `prod_of_${STRIPE_PRICE_IDS.proAnnual}`,
    });
    expect(params).not.toHaveProperty('product_data');
    expect(options).toEqual({ idempotencyKey: 'octree-price-octree_pro_monthly-2997-v1' });
  });

  it('falls back to a new product when the legacy monthly price cannot be read (other Stripe mode)', async () => {
    const { client, create } = makeClient({ retrieve: vi.fn().mockRejectedValue(new Error('No such price')) });

    await getOrCreatePrice(PRICE_LOOKUP_KEYS.monthly, client);

    const [params] = create.mock.calls[0];
    expect(params).toMatchObject({ product_data: { name: 'Octree Pro (Monthly)' } });
  });

  it('supersedes a keyed price at the old amount: new price at the new amount takes the key, same product', async () => {
    const { client, create } = makeClient({
      list: vi.fn().mockResolvedValue({ data: [{ id: 'price_old_annual', unit_amount: 7900, product: 'prod_annual' }] }),
    });

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);

    expect(id).toBe('price_octree_pro_annual');
    const [params] = create.mock.calls[0];
    expect(params).toMatchObject({ unit_amount: 23700, lookup_key: 'octree_pro_annual', transfer_lookup_key: true, product: 'prod_annual' });
  });

  it('reuses an active price that already carries the lookup key at the current amount', async () => {
    const { client, list, create } = makeClient({
      list: vi.fn().mockResolvedValue({ data: [{ id: 'price_existing', unit_amount: 23700 }] }),
    });

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);

    expect(id).toBe('price_existing');
    expect(list).toHaveBeenCalledWith({ lookup_keys: ['octree_pro_annual'], active: true, limit: 1 });
    expect(create).not.toHaveBeenCalled();
  });

  it('creates product and price with the lookup key, metadata and an idempotency key on a miss', async () => {
    const { client, create } = makeClient();

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.semester, client);

    expect(id).toBe('price_octree_semester_pass');
    expect(create).toHaveBeenCalledTimes(1);
    const [params, options] = create.mock.calls[0];
    expect(params).toMatchObject({
      currency: 'usd',
      unit_amount: 8700,
      recurring: { interval: 'month', interval_count: 4 },
      lookup_key: 'octree_semester_pass',
      transfer_lookup_key: true,
      metadata: { octree_plan: 'octree_semester_pass' },
      product_data: { name: 'Octree Pro (Semester plan)', metadata: { octree_plan: 'octree_semester_pass' } },
    });
    expect(options).toEqual({ idempotencyKey: 'octree-price-octree_semester_pass-8700-v1' });
  });

  it('creates the credit pack as a one-time $15 price', async () => {
    const { client, create } = makeClient();

    await getOrCreatePrice(PRICE_LOOKUP_KEYS.credits_100, client);

    const [params] = create.mock.calls[0];
    expect(params.unit_amount).toBe(1500);
    expect(params).not.toHaveProperty('recurring');
  });

  it('creates the annual plan at $237 per year', async () => {
    const { client, create } = makeClient();

    await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);

    const [params] = create.mock.calls[0];
    expect(params).toMatchObject({ unit_amount: 23700, recurring: { interval: 'year' } });
  });

  it('caches the resolved id per process so a second call makes no Stripe request', async () => {
    const { client, list, create } = makeClient();

    const first = await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);
    const second = await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);

    expect(second).toBe(first);
    expect(list).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('dedupes concurrent callers in one process to a single create', async () => {
    const { client, create } = makeClient();

    const ids = await Promise.all([
      getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client),
      getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client),
      getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client),
    ]);

    expect(new Set(ids).size).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('falls back to a second lookup when another instance created the price first (race)', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ id: 'price_from_other_instance', unit_amount: 23700 }] });
    const create = vi.fn().mockRejectedValue(
      Object.assign(new Error('A price with lookup_key already exists'), {
        code: 'resource_already_exists',
      })
    );
    const { client } = makeClient({ list, create });

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client);

    expect(id).toBe('price_from_other_instance');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('retries after an in-flight idempotent create from another instance', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ id: 'price_after_retry', unit_amount: 1500 }] });
    const create = vi.fn().mockRejectedValue(
      Object.assign(new Error('Keys for idempotent requests...'), { type: 'StripeIdempotencyError' })
    );
    const { client } = makeClient({ list, create });

    await expect(getOrCreatePrice(PRICE_LOOKUP_KEYS.credits_100, client)).resolves.toBe('price_after_retry');
  });

  it('rethrows other Stripe errors and does not cache the failure', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { code: 'rate_limit' }))
      .mockResolvedValueOnce({ id: 'price_second_try' });
    const { client } = makeClient({ create });

    await expect(getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client)).rejects.toThrow('rate limited');
    await expect(getOrCreatePrice(PRICE_LOOKUP_KEYS.annual, client)).resolves.toBe('price_second_try');
  });

  it('creates the $8.99 one-off generation price (no recurring) on a miss', async () => {
    const { client, create } = makeClient();

    const id = await getOrCreatePrice(PRICE_LOOKUP_KEYS.generate_single, client);

    expect(id).toBe('price_octree_generate_single');
    const [params] = create.mock.calls[0];
    expect(params).toMatchObject({
      currency: 'usd',
      unit_amount: 899,
      lookup_key: 'octree_generate_single',
      product_data: { name: 'One AI document generation' },
    });
    expect(params).not.toHaveProperty('recurring');
  });
});
