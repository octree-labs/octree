const isProduction = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_');

// Key names are historical: `pro` is the retired $4.99/week price and
// `proAnnual` is the $9.99/month price sold until 2026-12-08. Neither is sold
// any more (lib/stripe-prices.ts provisions the current prices by lookup key);
// they are kept so the webhook recognises the subscriptions still on them.
export const STRIPE_PRICE_IDS = {
  pro: isProduction
    ? 'price_1SrStMGiQyLSHGp2VHT7Amjv'
    : 'price_1SrSvUGiQyLSHGp2SlUX8dFa',
  proAnnual: isProduction
    ? 'price_1SrT4OGiQyLSHGp24sw9t4Xf'
    : 'price_1SrT1VGiQyLSHGp2lFnKxgET',
} as const;

export type StripePriceType = keyof typeof STRIPE_PRICE_IDS;
