/**
 * @license
 * Copyright (c) 2026 AgentCache.ai. All rights reserved.
 *
 * PROPRIETARY AND CONFIDENTIAL:
 * This software and its documentation are the property of AgentCache.ai.
 * Unauthorized copying, distribution, or modification of this file,
 * via any medium, is strictly prohibited.
 */

import { ToolModule, ToolHandlerContext } from '../registry.js';
import { getAgentCacheApiKey } from '../config.js';

const AGENTCACHE_API_URL = process.env.AGENTCACHE_API_URL || 'https://agentcache.ai';

async function callFetchApi(
  endpoint: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | undefined,
  apiKey: string | undefined
): Promise<any> {
  const key = getAgentCacheApiKey(apiKey);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    'X-API-Key': key,
  };
  const init: RequestInit = { method, headers };
  if (body && method === 'POST') {
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${AGENTCACHE_API_URL}${endpoint}`, init);
  const payload = (await response.json().catch(() => ({}))) as any;
  if (!response.ok) {
    throw new Error(`AgentCache Fetch API error (${response.status}): ${payload.error || response.statusText}`);
  }
  return payload;
}

export const FetchTools: ToolModule = {
  tools: [
    {
      name: 'agentcache_fetch_url',
      description:
        'Fetch any public web page, documentation page, or JSON endpoint through AgentCache’s global shared cache. Returns clean LLM-ready Markdown, cache status (HIT/MISS/COALESCED), token estimate, and latency saved. Warm HITs cost 1 credit (<40ms); cold MISSes cost 5 credits and warm the global cache for all agents.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'Public http:// or https:// URL to fetch and extract as clean Markdown.',
          },
          maxAgeSeconds: {
            type: 'number',
            description: 'Optional maximum acceptable cache age in seconds. Pass 0 to force a fresh fetch.',
          },
          maxChars: {
            type: 'number',
            description: 'Optional character limit to truncate long pages before returning to the agent context.',
          },
        },
        required: ['url'],
      },
    },
    {
      name: 'agentcache_fetch_peek',
      description:
        'Free (0-credit) check to see if a URL is already warm in the AgentCache global shared cache, including its age, TTL, and estimated token count.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'Public http:// or https:// URL to inspect.',
          },
        },
        required: ['url'],
      },
    },
    {
      name: 'agentcache_fetch_stats',
      description:
        'Read live global shared-cache flywheel metrics (total hits, misses, hit rate, unique URLs cached, latency saved, and estimated USD saved).',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ],
  handlers: {
    agentcache_fetch_url: async (args: any, context: ToolHandlerContext) => {
      const data = await callFetchApi(
        '/api/v1/fetch',
        'POST',
        {
          url: args.url,
          maxAgeSeconds: args.maxAgeSeconds,
          maxChars: args.maxChars,
        },
        context.apiKey
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    },
    agentcache_fetch_peek: async (args: any, context: ToolHandlerContext) => {
      const encoded = encodeURIComponent(String(args.url || ''));
      const data = await callFetchApi(`/api/v1/fetch/peek?url=${encoded}`, 'GET', undefined, context.apiKey);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    },
    agentcache_fetch_stats: async (_args: any, context: ToolHandlerContext) => {
      const data = await callFetchApi('/api/v1/fetch/stats', 'GET', undefined, context.apiKey);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    },
  },
};
