/**
 * @license
 * Copyright (c) 2026 AgentCache.ai. All rights reserved.
 *
 * PROPRIETARY AND CONFIDENTIAL:
 * This software and its documentation are the property of AgentCache.ai.
 * Unauthorized copying, distribution, or modification of this file,
 * via any medium, is strictly prohibited.
 */

import { createHash, randomBytes } from 'crypto';
import { Hono } from 'hono';
import Stripe from 'stripe';
import { authenticateApiKey } from '../middleware/auth.js';
import { redis } from '../lib/redis.js';
import {
  sharedFetchCacheService,
  HIT_CREDIT_COST,
  MISS_CREDIT_COST,
  DEFAULT_FREE_CREDITS,
  type SharedFetchOptions,
} from '../services/SharedFetchCacheService.js';

type Variables = {
  apiKey?: string;
  tier?: string;
};

export const CREDIT_PACKS = [
  { id: 'starter_10', name: 'Starter Pack', priceUsd: 10, credits: 10_000, hitCalls: 10_000, missCalls: 2_000 },
  { id: 'builder_50', name: 'Builder Pack', priceUsd: 50, credits: 60_000, hitCalls: 60_000, missCalls: 12_000 },
  { id: 'fleet_250', name: 'Agent Fleet Pack', priceUsd: 250, credits: 350_000, hitCalls: 350_000, missCalls: 70_000 },
];

const DEMO_RATE_LIMIT_MAX = 25;
const DEMO_RATE_LIMIT_WINDOW_SECONDS = 600; // 10 minutes
const DEMO_MAX_CHARS = 4_000;
const FREE_KEY_RATE_LIMIT_MAX = 5;
const FREE_KEY_RATE_LIMIT_WINDOW_SECONDS = 86_400; // 24 hours

const fetchRouter = new Hono<{ Variables: Variables }>();

function hashKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

async function authenticateFetchKey(c: any) {
  const apiKey = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace('Bearer ', '');
  if (apiKey && apiKey.startsWith('ac_live_')) {
    const keyHash = hashKey(apiKey);
    const issued = await redis.get(`fetch_keys:${keyHash}`);
    if (issued) {
      c.set('apiKey', apiKey);
      c.set('tier', 'free');
      return null;
    }
  }
  return authenticateApiKey(c);
}

function getStripeClient(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return new Stripe(key, { apiVersion: '2025-02-24.acacia' });
}

async function provisionFetchKey(email: string = ''): Promise<{ apiKey: string; keyHash: string }> {
  const apiKey = `ac_live_${randomBytes(20).toString('hex')}`;
  const keyHash = hashKey(apiKey);
  const principalId = `fetch_user:${keyHash.slice(0, 16)}`;
  const issuedAt = new Date().toISOString();

  await Promise.all([
    redis.set(
      `fetch_keys:${keyHash}`,
      JSON.stringify({
        principalId,
        email: email || null,
        issuedAt,
        tier: 'free',
      })
    ),
    redis.setex(
      `auth:principal:${keyHash}`,
      60 * 60 * 24 * 30,
      JSON.stringify({
        tier: 'free',
        orgId: null,
        userId: principalId,
        principalId,
        principalKind: 'user',
        principalAgentId: null,
      })
    ),
    redis.set(`fetch_credits:${keyHash}`, String(DEFAULT_FREE_CREDITS)),
  ]);

  return { apiKey, keyHash };
}

export async function fulfillFetchCreditSession(session: {
  id: string;
  payment_status?: string | null;
  metadata?: Record<string, string> | null;
}): Promise<{ fulfilled: boolean; alreadyFulfilled: boolean; creditsAdded: number; creditsRemaining: number }> {
  const metadata = session.metadata || {};
  if (metadata.type !== 'fetch_credit_pack') {
    return { fulfilled: false, alreadyFulfilled: false, creditsAdded: 0, creditsRemaining: 0 };
  }

  const keyHash = metadata.keyHash || '';
  const credits = Number.parseInt(metadata.credits || '0', 10) || 0;
  if (!keyHash || credits <= 0) {
    return { fulfilled: false, alreadyFulfilled: false, creditsAdded: 0, creditsRemaining: 0 };
  }

  const fulfilledKey = `fetch_checkout:fulfilled:${session.id}`;
  const already = await redis.exists(fulfilledKey);
  if (already) {
    const balance = await sharedFetchCacheService.getCreditBalance(keyHash);
    return { fulfilled: true, alreadyFulfilled: true, creditsAdded: credits, creditsRemaining: balance };
  }

  // Mark fulfilled before granting to avoid double-credit races between webhook and redirect confirm
  await redis.setex(fulfilledKey, 60 * 60 * 24 * 30, '1');
  const balance = await sharedFetchCacheService.grantCredits(keyHash, credits);
  return { fulfilled: true, alreadyFulfilled: false, creditsAdded: credits, creditsRemaining: balance };
}

async function handleSharedFetch(c: any, options: SharedFetchOptions) {
  const authError = await authenticateFetchKey(c);
  if (authError) return authError;

  const apiKey = c.get('apiKey') || '';
  const keyHash = hashKey(apiKey);

  // Pre-check credit balance before hitting upstream on a miss
  let expectedCost = MISS_CREDIT_COST;
  try {
    const peek = options.maxAgeSeconds === 0 ? { warm: false } : await sharedFetchCacheService.peek(options.url);
    expectedCost = peek.warm ? HIT_CREDIT_COST : MISS_CREDIT_COST;
  } catch (err: any) {
    return c.json({ error: err.message || 'Invalid URL' }, 400);
  }

  const currentBalance = await sharedFetchCacheService.getCreditBalance(keyHash);
  if (currentBalance < expectedCost) {
    return c.json(
      {
        error: 'Insufficient fetch credits',
        code: 'insufficient_credits',
        creditsBalance: currentBalance,
        creditsRequired: expectedCost,
        pricing: {
          hitCredits: HIT_CREDIT_COST,
          missCredits: MISS_CREDIT_COST,
          packs: CREDIT_PACKS,
        },
        topUpUrl: 'https://agentcache.ai/#pricing',
      },
      402
    );
  }

  try {
    const result = await sharedFetchCacheService.fetchCached(options);
    const charge = await sharedFetchCacheService.deductCredits(keyHash, result.creditsCost);

    c.header('X-AgentCache', result.cacheStatus);
    c.header('X-AgentCache-Age', String(result.ageSeconds));
    c.header('X-AgentCache-TTL', String(result.ttlSeconds));
    c.header('X-AgentCache-Latency-Ms', String(result.latencyMs));
    c.header('X-AgentCache-Credits-Used', String(result.creditsCost));
    c.header('X-AgentCache-Credits-Remaining', String(charge.balance));

    return c.json({
      success: true,
      cache: {
        status: result.cacheStatus,
        hit: result.hit,
        coalesced: result.coalesced,
        ageSeconds: result.ageSeconds,
        ttlSeconds: result.ttlSeconds,
        latencyMs: result.latencyMs,
      },
      billing: {
        creditsUsed: result.creditsCost,
        creditsRemaining: charge.balance,
        estimatedSavingsUsd: result.estimatedSavingsUsd,
        estimatedLatencySavedMs: result.estimatedLatencySavedMs,
      },
      document: result.document,
    });
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err);
    const isClientError =
      message.includes('Invalid URL') ||
      message.includes('Unsupported protocol') ||
      message.includes('Blocked host');
    return c.json({ error: message }, isClientError ? 400 : 502);
  }
}

const handlePostFetch = async (c: any) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  if (!body?.url || typeof body.url !== 'string') {
    return c.json({ error: 'Missing required "url" string field' }, 400);
  }

  return handleSharedFetch(c, {
    url: body.url,
    maxAgeSeconds: typeof body.maxAgeSeconds === 'number' ? body.maxAgeSeconds : undefined,
    ttlSeconds: typeof body.ttlSeconds === 'number' ? body.ttlSeconds : undefined,
    maxChars: typeof body.maxChars === 'number' ? body.maxChars : undefined,
    timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
  });
};

const handleGetFetch = async (c: any) => {
  const url = c.req.query('url');
  if (!url) {
    return c.json(
      {
        service: 'AgentCache Shared Fetch',
        usage: 'POST /api/v1/fetch { "url": "https://docs.example.com" } or GET /api/v1/fetch?url=...',
        pricing: {
          freeStarterCredits: DEFAULT_FREE_CREDITS,
          hitCredits: HIT_CREDIT_COST,
          missCredits: MISS_CREDIT_COST,
          packs: CREDIT_PACKS,
        },
      },
      200
    );
  }

  const maxAgeParam = c.req.query('maxAgeSeconds');
  const maxCharsParam = c.req.query('maxChars');
  const ttlParam = c.req.query('ttlSeconds');

  return handleSharedFetch(c, {
    url,
    maxAgeSeconds: maxAgeParam !== undefined ? Number(maxAgeParam) : undefined,
    maxChars: maxCharsParam !== undefined ? Number(maxCharsParam) : undefined,
    ttlSeconds: ttlParam !== undefined ? Number(ttlParam) : undefined,
  });
};

/**
 * POST /api/v1/fetch (and /api/fetch)
 * Shared cross-tenant web/docs cache returning clean LLM-ready Markdown.
 */
fetchRouter.post('/', handlePostFetch);
fetchRouter.post('/fetch', handlePostFetch);

/**
 * GET /api/v1/fetch?url=https://...
 * Convenience GET endpoint for single-line agent tool calls.
 */
fetchRouter.get('/', handleGetFetch);
fetchRouter.get('/fetch', handleGetFetch);

/**
 * POST /api/v1/fetch/demo
 * Public, IP-rate-limited Try-It endpoint for the AgentCache homepage.
 * Uses the real global cache so visitors experience live MISS -> <40ms HIT.
 */
fetchRouter.post('/demo', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  if (!body?.url || typeof body.url !== 'string') {
    return c.json({ error: 'Missing required "url" string field' }, 400);
  }

  const ip = (c.req.header('x-forwarded-for') || '127.0.0.1').split(',')[0].trim();
  const rateKey = `webcache:demo_rl:${createHash('sha256').update(ip).digest('hex').slice(0, 16)}`;
  const count = await redis.incr(rateKey);
  if (count === 1) {
    await redis.expire(rateKey, DEMO_RATE_LIMIT_WINDOW_SECONDS);
  }
  if (count > DEMO_RATE_LIMIT_MAX) {
    return c.json(
      {
        error: 'Demo rate limit reached. Get an instant free API key with 500 credits.',
        code: 'demo_rate_limited',
      },
      429
    );
  }

  try {
    const result = await sharedFetchCacheService.fetchCached({
      url: body.url,
      maxChars: DEMO_MAX_CHARS,
      maxAgeSeconds: body.forceRefresh === true ? 0 : undefined,
    });

    c.header('X-AgentCache', result.cacheStatus);
    c.header('X-AgentCache-Latency-Ms', String(result.latencyMs));

    return c.json({
      success: true,
      demo: true,
      cache: {
        status: result.cacheStatus,
        hit: result.hit,
        coalesced: result.coalesced,
        ageSeconds: result.ageSeconds,
        ttlSeconds: result.ttlSeconds,
        latencyMs: result.latencyMs,
      },
      billing: {
        creditsCost: result.creditsCost,
        estimatedSavingsUsd: result.estimatedSavingsUsd,
        estimatedLatencySavedMs: result.estimatedLatencySavedMs,
      },
      document: result.document,
    });
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err);
    const isClientError =
      message.includes('Invalid URL') ||
      message.includes('Unsupported protocol') ||
      message.includes('Blocked host');
    return c.json({ error: message }, isClientError ? 400 : 502);
  }
});

/**
 * POST /api/v1/fetch/checkout
 * Creates a Stripe Checkout session for a prepaid fetch credit pack.
 */
fetchRouter.post('/checkout', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  const pack = CREDIT_PACKS.find((p) => p.id === body?.packId);
  if (!pack) {
    return c.json(
      {
        error: 'Invalid packId',
        availablePacks: CREDIT_PACKS.map((p) => p.id),
      },
      400
    );
  }

  const stripe = getStripeClient();
  if (!stripe) {
    return c.json(
      {
        error: 'Stripe checkout is not configured in this environment.',
        code: 'stripe_unconfigured',
        pack,
      },
      503
    );
  }

  const rawApiKey =
    c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace('Bearer ', '') ||
    (typeof body?.apiKey === 'string' ? body.apiKey : '');

  let apiKey = rawApiKey.startsWith('ac_') ? rawApiKey : '';
  let keyHash = apiKey ? hashKey(apiKey) : '';
  let provisionedNewKey = false;

  // Guarantee every Stripe checkout is attached to a real API key so paid credits are never orphaned
  if (!keyHash) {
    const provisioned = await provisionFetchKey(typeof body?.email === 'string' ? body.email.trim().slice(0, 160) : '');
    apiKey = provisioned.apiKey;
    keyHash = provisioned.keyHash;
    provisionedNewKey = true;
  }

  const appUrl = process.env.APP_URL || 'https://agentcache.ai';

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: `AgentCache ${pack.name}`,
              description: `${pack.credits.toLocaleString()} prepaid fetch credits (1 credit/HIT, 5 credits/MISS — never expire)`,
            },
            unit_amount: pack.priceUsd * 100,
          },
          quantity: 1,
        },
      ],
      success_url: `${appUrl}/?checkout=success&pack=${pack.id}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/#pricing`,
      metadata: {
        type: 'fetch_credit_pack',
        packId: pack.id,
        credits: String(pack.credits),
        keyHash,
      },
    });

    return c.json({
      success: true,
      checkoutUrl: session.url,
      sessionId: session.id,
      pack,
      ...(provisionedNewKey ? { apiKey } : {}),
    });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to create Stripe checkout session' }, 502);
  }
});

/**
 * GET /api/v1/fetch/checkout/confirm?session_id=cs_...
 * Idempotently verifies a paid Stripe Checkout session on redirect back to the homepage
 * and guarantees credits are reflected immediately even if the webhook is still in flight.
 */
fetchRouter.get('/checkout/confirm', async (c) => {
  const sessionId = c.req.query('session_id');
  if (!sessionId || !sessionId.startsWith('cs_')) {
    return c.json({ error: 'Missing or invalid session_id' }, 400);
  }

  const stripe = getStripeClient();
  if (!stripe) {
    return c.json({ error: 'Stripe is not configured in this environment.', code: 'stripe_unconfigured' }, 503);
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== 'paid') {
      return c.json(
        {
          success: false,
          paid: false,
          paymentStatus: session.payment_status,
        },
        402
      );
    }

    const result = await fulfillFetchCreditSession({
      id: session.id,
      payment_status: session.payment_status,
      metadata: (session.metadata as Record<string, string>) || {},
    });

    return c.json({
      success: true,
      paid: true,
      packId: session.metadata?.packId || null,
      ...result,
    });
  } catch (err: any) {
    return c.json({ error: err?.message || 'Failed to verify Stripe session' }, 502);
  }
});

/**
 * POST /api/v1/fetch/webhook
 * Stripe webhook fulfillment for prepaid fetch credit packs.
 */
fetchRouter.post('/webhook', async (c) => {
  const stripe = getStripeClient();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !webhookSecret) {
    return c.json({ error: 'Stripe webhook not configured' }, 503);
  }

  const sig = c.req.header('stripe-signature');
  if (!sig) {
    return c.json({ error: 'Missing stripe-signature header' }, 400);
  }

  let event: Stripe.Event;
  try {
    const rawBody = await c.req.text();
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err: any) {
    return c.json({ error: `Webhook signature verification failed: ${err?.message || 'invalid'}` }, 400);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    await fulfillFetchCreditSession({
      id: session.id,
      payment_status: session.payment_status,
      metadata: (session.metadata as Record<string, string>) || {},
    });
  }

  return c.json({ received: true });
});

/**
 * POST /api/v1/fetch/keys/free
 * Instant self-serve free API key provisioning (500 starter credits, no credit card).
 */
fetchRouter.post('/keys/free', async (c) => {
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const email = typeof body?.email === 'string' ? body.email.trim().slice(0, 160) : '';
  const ip = (c.req.header('x-forwarded-for') || '127.0.0.1').split(',')[0].trim();
  const rlKey = `webcache:free_key_rl:${createHash('sha256').update(ip).digest('hex').slice(0, 16)}`;
  const count = await redis.incr(rlKey);
  if (count === 1) {
    await redis.expire(rlKey, FREE_KEY_RATE_LIMIT_WINDOW_SECONDS);
  }
  if (count > FREE_KEY_RATE_LIMIT_MAX) {
    return c.json(
      {
        error: 'Daily free key limit reached for this IP. Reuse your existing key or top up credits.',
        code: 'free_key_rate_limited',
      },
      429
    );
  }

  const { apiKey } = await provisionFetchKey(email);

  return c.json(
    {
      success: true,
      apiKey,
      creditsRemaining: DEFAULT_FREE_CREDITS,
      pricing: {
        hitCredits: HIT_CREDIT_COST,
        missCredits: MISS_CREDIT_COST,
      },
      mcpConfig: {
        mcpServers: {
          agentcache: {
            command: 'npx',
            args: ['-y', 'agentcache-mcp'],
            env: {
              AGENTCACHE_API_KEY: apiKey,
            },
          },
        },
      },
    },
    201
  );
});

/**
 * GET /api/v1/fetch/peek?url=...
 * Free (0-credit) check to see if a URL is already warm in the global cache.
 */
fetchRouter.get('/peek', async (c) => {
  const authError = await authenticateFetchKey(c);
  if (authError) return authError;

  const url = c.req.query('url');
  if (!url) {
    return c.json({ error: 'Missing required "url" query parameter' }, 400);
  }

  try {
    const result = await sharedFetchCacheService.peek(url);
    return c.json({
      success: true,
      ...result,
      estimatedCredits: result.warm ? HIT_CREDIT_COST : MISS_CREDIT_COST,
    });
  } catch (err: any) {
    return c.json({ error: err.message || 'Invalid URL' }, 400);
  }
});

/**
 * GET /api/v1/fetch/credits
 * Returns the authenticated API key's remaining fetch credit balance.
 */
fetchRouter.get('/credits', async (c) => {
  const authError = await authenticateFetchKey(c);
  if (authError) return authError;

  const apiKey = c.get('apiKey') || '';
  const balance = await sharedFetchCacheService.getCreditBalance(hashKey(apiKey));

  return c.json({
    success: true,
    creditsRemaining: balance,
    pricing: {
      hitCredits: HIT_CREDIT_COST,
      missCredits: MISS_CREDIT_COST,
      packs: CREDIT_PACKS,
    },
  });
});

/**
 * GET /api/v1/fetch/stats
 * Public live flywheel telemetry for the AgentCache homepage and dashboards.
 */
fetchRouter.get('/stats', async (c) => {
  const stats = await sharedFetchCacheService.getGlobalStats();
  return c.json({
    success: true,
    stats,
    pricing: {
      freeStarterCredits: DEFAULT_FREE_CREDITS,
      hitCredits: HIT_CREDIT_COST,
      missCredits: MISS_CREDIT_COST,
      packs: CREDIT_PACKS,
    },
  });
});

export default fetchRouter;
