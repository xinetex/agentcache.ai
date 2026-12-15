import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  SharedFetchCacheService,
  assertSafePublicUrl,
  canonicalizeUrl,
  extractMarkdownFromHtml,
  resolveSmartTtlSeconds,
  HIT_CREDIT_COST,
  MISS_CREDIT_COST,
  DEFAULT_FREE_CREDITS,
  sharedFetchCacheService,
} from '../../src/services/SharedFetchCacheService.js';
import { redis } from '../../src/lib/redis.js';
import { app } from '../../src/index.js';
import { fulfillFetchCreditSession } from '../../src/api/fetch.js';

function createMemoryRedis() {
  const store = new Map<string, any>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, val: any) {
      store.set(key, val);
      return 'OK';
    },
    async setex(key: string, _ttl: number, val: any) {
      store.set(key, val);
      return 'OK';
    },
    async exists(key: string) {
      return store.has(key) ? 1 : 0;
    },
    async incr(key: string) {
      const next = (Number.parseInt(String(store.get(key) || '0'), 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    },
    async incrby(key: string, n: number) {
      const next = (Number.parseInt(String(store.get(key) || '0'), 10) || 0) + n;
      store.set(key, String(next));
      return next;
    },
    async incrbyfloat(key: string, n: number) {
      const next = (Number.parseFloat(String(store.get(key) || '0')) || 0) + n;
      store.set(key, String(next));
      return next;
    },
  };
}

describe('SharedFetchCacheService', () => {
  describe('URL canonicalization & SSRF safety', () => {
    it('strips tracking parameters, fragments, default ports, and sorts query params', () => {
      const a = canonicalizeUrl('HTTPS://Docs.Example.com:443/guide/?b=2&utm_source=twitter&a=1&fbclid=xyz#intro');
      const b = canonicalizeUrl('https://docs.example.com/guide?a=1&b=2');
      expect(a).toBe(b);
      expect(a).toBe('https://docs.example.com/guide?a=1&b=2');
    });

    it('blocks private, loopback, metadata, and non-http URLs', () => {
      expect(() => assertSafePublicUrl('http://localhost:3000/secret')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('http://127.0.0.1/admin')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('http://10.0.0.5/internal')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('http://192.168.1.1/router')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('http://[::1]/local')).toThrow(/Blocked host/i);
      expect(() => assertSafePublicUrl('file:///etc/passwd')).toThrow(/Unsupported protocol/i);
    });
  });

  describe('Smart TTLs & HTML to Markdown extraction', () => {
    it('selects domain-aware TTLs', () => {
      expect(resolveSmartTtlSeconds('arxiv.org')).toBe(604_800);
      expect(resolveSmartTtlSeconds('docs.stripe.com')).toBe(86_400);
      expect(resolveSmartTtlSeconds('news.ycombinator.com')).toBe(900);
      expect(resolveSmartTtlSeconds('example.com')).toBe(3_600);
      expect(resolveSmartTtlSeconds('example.com', 120)).toBe(120);
    });

    it('extracts clean LLM-ready Markdown and strips scripts/nav/footer', () => {
      const html = `
        <html>
          <head>
            <title>AgentCache Docs</title>
            <meta name="description" content="Shared tool cache for AI agents." />
          </head>
          <body>
            <nav>Home | Pricing | Login</nav>
            <main>
              <h1>Getting Started</h1>
              <p>Read the <a href="/api">API guide</a> to begin.</p>
              <pre><code>curl https://agentcache.ai/api/v1/fetch</code></pre>
              <ul><li>Fast hits</li><li>Low cost</li></ul>
              <script>alert('ignore me')</script>
            </main>
            <footer>Copyright 2026</footer>
          </body>
        </html>
      `;
      const extracted = extractMarkdownFromHtml(html, 'https://agentcache.ai/docs');
      expect(extracted.title).toBe('AgentCache Docs');
      expect(extracted.description).toBe('Shared tool cache for AI agents.');
      expect(extracted.markdown).toContain('# Getting Started');
      expect(extracted.markdown).toContain('[API guide](https://agentcache.ai/api)');
      expect(extracted.markdown).toContain('curl https://agentcache.ai/api/v1/fetch');
      expect(extracted.markdown).toContain('- Fast hits');
      expect(extracted.markdown).not.toContain('alert(');
      expect(extracted.markdown).not.toContain('Copyright 2026');
    });
  });

  describe('Singleflight coalescing, cache hits, and flywheel stats', () => {
    it('coalesces concurrent misses into a single upstream fetch and serves subsequent hits from cache', async () => {
      const memRedis = createMemoryRedis();
      let upstreamCalls = 0;

      const mockFetch = vi.fn(async () => {
        upstreamCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response('<html><head><title>Paper</title></head><body><main><h1>e-means</h1><p>Fast clustering.</p></main></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      });

      const service = new SharedFetchCacheService(memRedis, mockFetch);

      // Fire 6 concurrent requests for the same URL (with different tracking params)
      const concurrentResults = await Promise.all([
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1' }),
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1?utm_source=hn' }),
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1#abstract' }),
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1?ref=x' }),
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1' }),
        service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1' }),
      ]);

      expect(upstreamCalls).toBe(1);
      const misses = concurrentResults.filter((r) => r.cacheStatus === 'MISS');
      const coalesced = concurrentResults.filter((r) => r.cacheStatus === 'COALESCED');
      expect(misses.length).toBe(1);
      expect(coalesced.length).toBe(5);
      expect(misses[0].creditsCost).toBe(MISS_CREDIT_COST);
      expect(coalesced[0].creditsCost).toBe(HIT_CREDIT_COST);

      // Next request should be a warm HIT
      const warmHit = await service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1?fbclid=123' });
      expect(upstreamCalls).toBe(1);
      expect(warmHit.hit).toBe(true);
      expect(warmHit.cacheStatus).toBe('HIT');
      expect(warmHit.creditsCost).toBe(HIT_CREDIT_COST);
      expect(warmHit.document.title).toBe('Paper');
      expect(warmHit.document.markdown).toContain('# e-means');

      // Explicit force refresh via maxAgeSeconds: 0
      const refreshed = await service.fetchCached({ url: 'https://arxiv.org/html/2611.09501v1', maxAgeSeconds: 0 });
      expect(upstreamCalls).toBe(2);
      expect(refreshed.cacheStatus).toBe('MISS');

      const stats = await service.getGlobalStats();
      expect(stats.hits).toBe(1);
      expect(stats.coalesced).toBe(5);
      expect(stats.misses).toBe(2);
      expect(stats.uniqueUrlsCached).toBe(1);
      expect(stats.totalEstimatedSavingsUsd).toBeGreaterThan(0);
    });

    it('tracks starter credits and rejects when balance is insufficient', async () => {
      const memRedis = createMemoryRedis();
      const service = new SharedFetchCacheService(memRedis);

      const initial = await service.getCreditBalance('key_hash_1');
      expect(initial).toBe(DEFAULT_FREE_CREDITS);

      const spendOk = await service.deductCredits('key_hash_1', 495);
      expect(spendOk.ok).toBe(true);
      expect(spendOk.balance).toBe(5);

      const spendFail = await service.deductCredits('key_hash_1', 6);
      expect(spendFail.ok).toBe(false);
      expect(spendFail.balance).toBe(5);

      const toppedUp = await service.grantCredits('key_hash_1', 1000);
      expect(toppedUp).toBe(1005);
    });
  });

  describe('Hono /api/v1/fetch route integration', () => {
    beforeEach(async () => {
      await redis.del('webcache:stats:hits');
      await redis.del('webcache:stats:misses');
    });

    it('serves public /api/v1/fetch/stats without auth and enforces auth on /api/v1/fetch/peek', async () => {
      const statsRes = await app.request('/api/v1/fetch/stats');
      expect(statsRes.status).toBe(200);
      const statsBody = (await statsRes.json()) as any;
      expect(statsBody.success).toBe(true);
      expect(statsBody.pricing.hitCredits).toBe(HIT_CREDIT_COST);
      expect(statsBody.pricing.missCredits).toBe(MISS_CREDIT_COST);

      const unauthPeek = await app.request('/api/v1/fetch/peek?url=https://example.com');
      expect(unauthPeek.status).toBe(401);

      const authPeek = await app.request('/api/v1/fetch/peek?url=https://example.com', {
        headers: { 'X-API-Key': 'ac_demo_shared_fetch_test' },
      });
      expect(authPeek.status).toBe(200);
      const peekBody = (await authPeek.json()) as any;
      expect(peekBody.success).toBe(true);
      expect(peekBody.canonicalUrl).toBe('https://example.com/');
    });

    it('returns 402 when an API key has insufficient fetch credits', async () => {
      const apiKey = 'ac_demo_zero_balance_key';
      const { createHash } = await import('crypto');
      const keyHash = createHash('sha256').update(apiKey).digest('hex');
      await redis.set(`fetch_credits:${keyHash}`, '0');

      const res = await app.request('/api/v1/fetch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': apiKey,
        },
        body: JSON.stringify({ url: 'https://example.com/unwarmed-page' }),
      });

      expect(res.status).toBe(402);
      const body = (await res.json()) as any;
      expect(body.code).toBe('insufficient_credits');
      expect(body.creditsBalance).toBe(0);
    });

    it('rejects private URLs on public /api/v1/fetch/demo and validates packId on /api/v1/fetch/checkout', async () => {
      const demoSsrf = await app.request('/api/v1/fetch/demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:8080/internal' }),
      });
      expect(demoSsrf.status).toBe(400);

      const badPack = await app.request('/api/v1/fetch/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId: 'nonexistent_pack' }),
      });
      expect(badPack.status).toBe(400);

      const unconfiguredStripe = await app.request('/api/v1/fetch/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId: 'builder_50' }),
      });
      expect([200, 503]).toContain(unconfiguredStripe.status);
    });

    it('provisions an instant free API key with 500 credits that immediately authenticates on /credits and /peek', async () => {
      const issueRes = await app.request('/api/v1/fetch/keys/free', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.42',
        },
        body: JSON.stringify({ email: 'builder@example.com' }),
      });

      expect(issueRes.status).toBe(201);
      const issued = (await issueRes.json()) as any;
      expect(issued.success).toBe(true);
      expect(issued.apiKey).toMatch(/^ac_live_[a-f0-9]{40}$/);
      expect(issued.creditsRemaining).toBe(DEFAULT_FREE_CREDITS);

      const creditsRes = await app.request('/api/v1/fetch/credits', {
        headers: { Authorization: `Bearer ${issued.apiKey}` },
      });
      expect(creditsRes.status).toBe(200);
      const creditsBody = (await creditsRes.json()) as any;
      expect(creditsBody.creditsRemaining).toBe(DEFAULT_FREE_CREDITS);

      const peekRes = await app.request('/api/v1/fetch/peek?url=https://docs.stripe.com/api', {
        headers: { 'X-API-Key': issued.apiKey },
      });
      expect(peekRes.status).toBe(200);
    });

    it('fulfills Stripe credit pack sessions idempotently (exactly once) and validates /checkout/confirm', async () => {
      const keyHash = 'test_stripe_key_hash_001';
      await redis.set(`fetch_credits:${keyHash}`, '500');
      await redis.del('fetch_checkout:fulfilled:cs_test_idempotent_1');

      const first = await fulfillFetchCreditSession({
        id: 'cs_test_idempotent_1',
        payment_status: 'paid',
        metadata: {
          type: 'fetch_credit_pack',
          packId: 'builder_50',
          credits: '60000',
          keyHash,
        },
      });
      expect(first.fulfilled).toBe(true);
      expect(first.alreadyFulfilled).toBe(false);
      expect(first.creditsAdded).toBe(60000);
      expect(first.creditsRemaining).toBe(60500);

      // Second call (e.g. webhook + redirect confirm race) must NOT double-credit
      const second = await fulfillFetchCreditSession({
        id: 'cs_test_idempotent_1',
        payment_status: 'paid',
        metadata: {
          type: 'fetch_credit_pack',
          packId: 'builder_50',
          credits: '60000',
          keyHash,
        },
      });
      expect(second.fulfilled).toBe(true);
      expect(second.alreadyFulfilled).toBe(true);
      expect(second.creditsRemaining).toBe(60500);

      const badConfirm = await app.request('/api/v1/fetch/checkout/confirm?session_id=invalid');
      expect(badConfirm.status).toBe(400);
    });
  });
});
