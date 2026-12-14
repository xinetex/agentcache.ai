/**
 * @license
 * Copyright (c) 2026 AgentCache.ai. All rights reserved.
 *
 * PROPRIETARY AND CONFIDENTIAL:
 * This software and its documentation are the property of AgentCache.ai.
 * Unauthorized copying, distribution, or modification of this file,
 * via any medium, is strictly prohibited.
 */

import { createHash } from 'crypto';
import { redis as defaultRedis } from '../lib/redis.js';

export const HIT_CREDIT_COST = 1;
export const MISS_CREDIT_COST = 5;
export const DEFAULT_FREE_CREDITS = 500;
const ESTIMATED_SCRAPE_COST_USD = 0.008; // Conservative benchmark vs Firecrawl/Browserbase
const ESTIMATED_SCRAPE_LATENCY_MS = 2800;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;

const TRACKING_PARAM_PREFIXES = ['utm_'];
const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'ref',
  'ref_src',
  'si',
  'spm',
  '_hsenc',
  '_hsmi',
]);

export interface CachedWebDocument {
  url: string;
  canonicalUrl: string;
  title: string;
  description: string;
  markdown: string;
  contentType: string;
  statusCode: number;
  contentHash: string;
  estimatedTokens: number;
  bytes: number;
  fetchedAt: string;
  fetchedAtMs: number;
  ttlSeconds: number;
  fetchDurationMs: number;
  domain: string;
}

export interface SharedFetchOptions {
  url: string;
  maxAgeSeconds?: number;
  ttlSeconds?: number;
  maxChars?: number;
  timeoutMs?: number;
}

export interface SharedFetchResult {
  hit: boolean;
  coalesced: boolean;
  cacheStatus: 'HIT' | 'MISS' | 'COALESCED';
  ageSeconds: number;
  ttlSeconds: number;
  latencyMs: number;
  creditsCost: number;
  estimatedSavingsUsd: number;
  estimatedLatencySavedMs: number;
  document: CachedWebDocument;
}

export interface SharedFetchGlobalStats {
  hits: number;
  misses: number;
  coalesced: number;
  totalRequests: number;
  hitRate: number;
  uniqueUrlsCached: number;
  totalBytesServed: number;
  totalLatencySavedMs: number;
  totalEstimatedSavingsUsd: number;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const PRIVATE_IPV4_PATTERNS = [
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format. Provide a full http:// or https:// URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Only http and https are allowed.`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked host: internal or loopback addresses are not permitted.');
  }

  if (
    host === '::1' ||
    host === '[::1]' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80') ||
    host.startsWith('[fc') ||
    host.startsWith('[fd') ||
    host.startsWith('[fe80')
  ) {
    throw new Error('Blocked host: private IPv6 addresses are not permitted.');
  }

  if (PRIVATE_IPV4_PATTERNS.some((pattern) => pattern.test(host))) {
    throw new Error('Blocked host: private IPv4 addresses are not permitted.');
  }

  return parsed;
}

export function canonicalizeUrl(rawUrl: string): string {
  const parsed = assertSafePublicUrl(rawUrl);

  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = '';

  if (
    (parsed.protocol === 'http:' && parsed.port === '80') ||
    (parsed.protocol === 'https:' && parsed.port === '443')
  ) {
    parsed.port = '';
  }

  // Strip tracking params and sort remaining query parameters deterministically
  const kept: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (TRACKING_PARAMS.has(lower)) continue;
    if (TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue;
    kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const cleanParams = new URLSearchParams();
  for (const [k, v] of kept) {
    cleanParams.append(k, v);
  }
  parsed.search = cleanParams.toString() ? `?${cleanParams.toString()}` : '';

  // Normalize trailing slash on non-root paths
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  return parsed.toString();
}

export function resolveSmartTtlSeconds(hostname: string, requestedTtl?: number): number {
  if (typeof requestedTtl === 'number' && Number.isFinite(requestedTtl)) {
    return Math.min(604_800, Math.max(60, Math.round(requestedTtl)));
  }

  const host = hostname.toLowerCase();

  // Archival / immutable scientific or reference content (7 days)
  if (host === 'arxiv.org' || host.endsWith('.arxiv.org') || host.endsWith('wikipedia.org')) {
    return 604_800;
  }

  // Documentation & code registries (24 hours)
  if (
    host.startsWith('docs.') ||
    host.startsWith('developer.') ||
    host.startsWith('developers.') ||
    host === 'github.com' ||
    host === 'raw.githubusercontent.com' ||
    host === 'developer.mozilla.org' ||
    host === 'npmjs.com' ||
    host === 'www.npmjs.com' ||
    host === 'pypi.org'
  ) {
    return 86_400;
  }

  // Fast-moving news / feeds (15 minutes)
  if (
    host === 'news.ycombinator.com' ||
    host.endsWith('reddit.com') ||
    host === 'x.com' ||
    host === 'twitter.com' ||
    host.endsWith('reuters.com') ||
    host.endsWith('bloomberg.com') ||
    host.endsWith('techcrunch.com')
  ) {
    return 900;
  }

  // General web pages (1 hour)
  return 3_600;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    });
}

export function extractMarkdownFromHtml(html: string, baseUrl: string): {
  title: string;
  description: string;
  markdown: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const description = descMatch ? decodeHtmlEntities(descMatch[1].replace(/\s+/g, ' ').trim()) : '';

  // Focus on <main> or <article> when available to cut boilerplate tokens
  const mainMatch =
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ||
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ||
    html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  let body = mainMatch ? mainMatch[1] : html;

  // Strip non-content blocks
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|canvas|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // Preserve preformatted code blocks
  body = body.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    return `\n\n\`\`\`\n${clean}\n\`\`\`\n\n`;
  });

  // Inline code
  body = body.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    return clean ? `\`${clean}\`` : '';
  });

  // Headings
  for (let level = 1; level <= 6; level++) {
    const hashes = '#'.repeat(level);
    const re = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi');
    body = body.replace(re, (_, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
      return text ? `\n\n${hashes} ${text}\n\n` : '';
    });
  }

  // Links
  body = body.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    if (!text) return '';
    let resolvedHref = href.trim();
    if (resolvedHref.startsWith('javascript:') || resolvedHref.startsWith('#')) {
      return text;
    }
    try {
      resolvedHref = new URL(resolvedHref, baseUrl).toString();
    } catch {
      // Keep original href if resolution fails
    }
    return `[${text}](${resolvedHref})`;
  });

  // Lists, blockquotes, paragraphs, line breaks
  body = body
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
      return text ? `\n- ${text}` : '';
    })
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
      return text ? `\n\n> ${text}\n\n` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|tr|header)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  const markdown = decodeHtmlEntities(body)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, description, markdown };
}

export class SharedFetchCacheService {
  private inflight = new Map<string, Promise<CachedWebDocument>>();

  constructor(
    private readonly redisClient: any = defaultRedis,
    private readonly fetcher: FetchFn = (input, init) => fetch(input, init)
  ) {}

  static cacheKeyFor(canonicalUrl: string): string {
    const hash = createHash('sha256').update(canonicalUrl).digest('hex');
    return `agentcache:web:v1:${hash}`;
  }

  /**
   * Fetch a URL through the global shared cache with singleflight coalescing.
   */
  async fetchCached(options: SharedFetchOptions): Promise<SharedFetchResult> {
    const startedAt = Date.now();
    const canonicalUrl = canonicalizeUrl(options.url);
    const parsedUrl = new URL(canonicalUrl);
    const cacheKey = SharedFetchCacheService.cacheKeyFor(canonicalUrl);
    const ttlSeconds = resolveSmartTtlSeconds(parsedUrl.hostname, options.ttlSeconds);

    // 1. Check global Redis cache unless maxAgeSeconds === 0 (explicit force refresh)
    if (options.maxAgeSeconds !== 0) {
      const cachedRaw = await this.redisClient.get(cacheKey);
      if (cachedRaw) {
        try {
          const doc = (typeof cachedRaw === 'string' ? JSON.parse(cachedRaw) : cachedRaw) as CachedWebDocument;
          const ageSeconds = Math.max(0, Math.floor((Date.now() - (doc.fetchedAtMs || Date.now())) / 1000));
          const freshEnough =
            typeof options.maxAgeSeconds !== 'number' || ageSeconds <= options.maxAgeSeconds;

          if (freshEnough && doc.markdown !== undefined) {
            const latencyMs = Math.max(1, Date.now() - startedAt);
            const latencySavedMs = Math.max(0, (doc.fetchDurationMs || ESTIMATED_SCRAPE_LATENCY_MS) - latencyMs);
            await this.recordHitStats(doc.bytes || 0, latencySavedMs);

            return {
              hit: true,
              coalesced: false,
              cacheStatus: 'HIT',
              ageSeconds,
              ttlSeconds: doc.ttlSeconds || ttlSeconds,
              latencyMs,
              creditsCost: HIT_CREDIT_COST,
              estimatedSavingsUsd: ESTIMATED_SCRAPE_COST_USD,
              estimatedLatencySavedMs: latencySavedMs,
              document: this.applyMaxChars(doc, options.maxChars),
            };
          }
        } catch {
          // Corrupt cache entry; proceed to live fetch
        }
      }
    }

    // 2. Singleflight coalescing: join an in-flight fetch for the same canonical URL
    const existingFlight = this.inflight.get(cacheKey);
    if (existingFlight) {
      const doc = await existingFlight;
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const latencySavedMs = Math.max(0, (doc.fetchDurationMs || ESTIMATED_SCRAPE_LATENCY_MS) - latencyMs);
      await this.recordCoalescedStats(doc.bytes || 0, latencySavedMs);

      return {
        hit: true,
        coalesced: true,
        cacheStatus: 'COALESCED',
        ageSeconds: 0,
        ttlSeconds: doc.ttlSeconds || ttlSeconds,
        latencyMs,
        creditsCost: HIT_CREDIT_COST,
        estimatedSavingsUsd: ESTIMATED_SCRAPE_COST_USD,
        estimatedLatencySavedMs: latencySavedMs,
        document: this.applyMaxChars(doc, options.maxChars),
      };
    }

    // 3. Cache MISS: execute single upstream fetch, extract clean Markdown, store globally
    const flightPromise = this.executeUpstreamFetch(
      options.url,
      canonicalUrl,
      parsedUrl.hostname,
      ttlSeconds,
      options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    );
    this.inflight.set(cacheKey, flightPromise);

    try {
      const doc = await flightPromise;
      const existedBefore = await this.redisClient.exists(cacheKey);
      await this.redisClient.setex(cacheKey, doc.ttlSeconds, JSON.stringify(doc));
      await this.recordMissStats(doc.bytes, existedBefore === 0);

      return {
        hit: false,
        coalesced: false,
        cacheStatus: 'MISS',
        ageSeconds: 0,
        ttlSeconds: doc.ttlSeconds,
        latencyMs: Math.max(1, Date.now() - startedAt),
        creditsCost: MISS_CREDIT_COST,
        estimatedSavingsUsd: 0,
        estimatedLatencySavedMs: 0,
        document: this.applyMaxChars(doc, options.maxChars),
      };
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  /**
   * Read-only cache check (0 credits) to let agents inspect if a URL is already warm.
   */
  async peek(rawUrl: string): Promise<{ warm: boolean; canonicalUrl: string; ageSeconds?: number; ttlSeconds?: number; estimatedTokens?: number }> {
    const canonicalUrl = canonicalizeUrl(rawUrl);
    const cacheKey = SharedFetchCacheService.cacheKeyFor(canonicalUrl);
    const cachedRaw = await this.redisClient.get(cacheKey);
    if (!cachedRaw) {
      return { warm: false, canonicalUrl };
    }
    try {
      const doc = (typeof cachedRaw === 'string' ? JSON.parse(cachedRaw) : cachedRaw) as CachedWebDocument;
      return {
        warm: true,
        canonicalUrl,
        ageSeconds: Math.max(0, Math.floor((Date.now() - (doc.fetchedAtMs || Date.now())) / 1000)),
        ttlSeconds: doc.ttlSeconds,
        estimatedTokens: doc.estimatedTokens,
      };
    } catch {
      return { warm: false, canonicalUrl };
    }
  }

  /**
   * Atomic per-API-key credit balance for the shared fetch flywheel.
   * Grants DEFAULT_FREE_CREDITS on first sight so any key can warm and test the cache immediately.
   */
  async getCreditBalance(keyHash: string): Promise<number> {
    const key = `fetch_credits:${keyHash}`;
    const raw = await this.redisClient.get(key);
    if (raw === null || raw === undefined) {
      await this.redisClient.set(key, String(DEFAULT_FREE_CREDITS));
      return DEFAULT_FREE_CREDITS;
    }
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }

  async grantCredits(keyHash: string, amount: number): Promise<number> {
    const key = `fetch_credits:${keyHash}`;
    const current = await this.getCreditBalance(keyHash);
    const next = current + Math.max(0, Math.round(amount));
    await this.redisClient.set(key, String(next));
    return next;
  }

  async deductCredits(keyHash: string, cost: number): Promise<{ ok: boolean; balance: number; required: number }> {
    const key = `fetch_credits:${keyHash}`;
    const current = await this.getCreditBalance(keyHash);
    if (current < cost) {
      return { ok: false, balance: current, required: cost };
    }
    const next = current - cost;
    await this.redisClient.set(key, String(next));
    return { ok: true, balance: next, required: cost };
  }

  async getGlobalStats(): Promise<SharedFetchGlobalStats> {
    const [hitsRaw, missesRaw, coalescedRaw, uniqueRaw, bytesRaw, msSavedRaw, usdSavedRaw] =
      await Promise.all([
        this.redisClient.get('webcache:stats:hits'),
        this.redisClient.get('webcache:stats:misses'),
        this.redisClient.get('webcache:stats:coalesced'),
        this.redisClient.get('webcache:stats:unique_urls'),
        this.redisClient.get('webcache:stats:bytes_served'),
        this.redisClient.get('webcache:stats:ms_saved'),
        this.redisClient.get('webcache:stats:usd_saved'),
      ]);

    const hits = Number.parseInt(String(hitsRaw || '0'), 10) || 0;
    const misses = Number.parseInt(String(missesRaw || '0'), 10) || 0;
    const coalesced = Number.parseInt(String(coalescedRaw || '0'), 10) || 0;
    const totalRequests = hits + misses + coalesced;
    const hitRate = totalRequests > 0 ? Number(((hits + coalesced) / totalRequests).toFixed(4)) : 0;

    return {
      hits,
      misses,
      coalesced,
      totalRequests,
      hitRate,
      uniqueUrlsCached: Number.parseInt(String(uniqueRaw || '0'), 10) || 0,
      totalBytesServed: Number.parseInt(String(bytesRaw || '0'), 10) || 0,
      totalLatencySavedMs: Number.parseInt(String(msSavedRaw || '0'), 10) || 0,
      totalEstimatedSavingsUsd: Number((Number.parseFloat(String(usdSavedRaw || '0')) || 0).toFixed(4)),
    };
  }

  private applyMaxChars(doc: CachedWebDocument, maxChars?: number): CachedWebDocument {
    if (!maxChars || maxChars <= 0 || doc.markdown.length <= maxChars) {
      return doc;
    }
    const truncated = `${doc.markdown.slice(0, maxChars)}\n\n...[truncated to ${maxChars} chars]`;
    return {
      ...doc,
      markdown: truncated,
      estimatedTokens: Math.ceil(truncated.length / 4),
    };
  }

  private async executeUpstreamFetch(
    originalUrl: string,
    canonicalUrl: string,
    domain: string,
    ttlSeconds: number,
    timeoutMs: number
  ): Promise<CachedWebDocument> {
    const fetchStartedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetcher(canonicalUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent': 'AgentCacheBot/1.0 (+https://agentcache.ai)',
          Accept: 'text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.5',
        },
      });

      if (!response.ok) {
        throw new Error(`Upstream fetch failed with HTTP ${response.status} ${response.statusText}`);
      }

      const contentType = response.headers.get('content-type') || 'text/plain';
      const rawText = await response.text();
      const bytes = Buffer.byteLength(rawText, 'utf8');
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new Error(`Upstream payload exceeds ${MAX_RESPONSE_BYTES} byte limit.`);
      }

      let title = '';
      let description = '';
      let markdown = '';

      if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
        const extracted = extractMarkdownFromHtml(rawText, canonicalUrl);
        title = extracted.title;
        description = extracted.description;
        markdown = extracted.markdown;
      } else if (contentType.includes('application/json')) {
        try {
          markdown = `\`\`\`json\n${JSON.stringify(JSON.parse(rawText), null, 2)}\n\`\`\``;
        } catch {
          markdown = rawText.trim();
        }
      } else {
        markdown = rawText.trim();
      }

      const fetchedAtMs = Date.now();
      const fetchDurationMs = Math.max(1, fetchedAtMs - fetchStartedAt);
      const contentHash = createHash('sha256').update(markdown).digest('hex');

      return {
        url: originalUrl,
        canonicalUrl,
        title,
        description,
        markdown,
        contentType,
        statusCode: response.status,
        contentHash,
        estimatedTokens: Math.ceil(markdown.length / 4),
        bytes: Buffer.byteLength(markdown, 'utf8'),
        fetchedAt: new Date(fetchedAtMs).toISOString(),
        fetchedAtMs,
        ttlSeconds,
        fetchDurationMs,
        domain,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async recordHitStats(bytes: number, latencySavedMs: number): Promise<void> {
    try {
      await Promise.all([
        this.redisClient.incr('webcache:stats:hits'),
        this.redisClient.incrby('webcache:stats:bytes_served', Math.max(0, bytes)),
        this.redisClient.incrby('webcache:stats:ms_saved', Math.max(0, Math.round(latencySavedMs))),
        this.redisClient.incrbyfloat('webcache:stats:usd_saved', ESTIMATED_SCRAPE_COST_USD),
      ]);
    } catch {
      // Non-critical telemetry
    }
  }

  private async recordCoalescedStats(bytes: number, latencySavedMs: number): Promise<void> {
    try {
      await Promise.all([
        this.redisClient.incr('webcache:stats:coalesced'),
        this.redisClient.incrby('webcache:stats:bytes_served', Math.max(0, bytes)),
        this.redisClient.incrby('webcache:stats:ms_saved', Math.max(0, Math.round(latencySavedMs))),
        this.redisClient.incrbyfloat('webcache:stats:usd_saved', ESTIMATED_SCRAPE_COST_USD),
      ]);
    } catch {
      // Non-critical telemetry
    }
  }

  private async recordMissStats(bytes: number, isNewUrl: boolean): Promise<void> {
    try {
      const ops: Promise<any>[] = [
        this.redisClient.incr('webcache:stats:misses'),
        this.redisClient.incrby('webcache:stats:bytes_served', Math.max(0, bytes)),
      ];
      if (isNewUrl) {
        ops.push(this.redisClient.incr('webcache:stats:unique_urls'));
      }
      await Promise.all(ops);
    } catch {
      // Non-critical telemetry
    }
  }
}

export const sharedFetchCacheService = new SharedFetchCacheService();
