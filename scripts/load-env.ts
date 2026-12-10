/**
 * Loads .env.local (and the other Next env files) before anything else.
 * Imported first by the scripts: ESM evaluates imports in order, and
 * lib/stripe-config.ts picks its live or test price ids from
 * STRIPE_SECRET_KEY at import time, so a `loadEnvConfig` call in the script
 * body would come too late for it.
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd());
