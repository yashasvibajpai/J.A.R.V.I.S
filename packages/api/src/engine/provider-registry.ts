import { createHash } from 'node:crypto';
import type { ProviderProfile, ProviderState, RateLimits } from './SmartRouter.js';

import { AnthropicAdapter } from '../adapters/AnthropicAdapter.js';
import { OpenAIAdapter } from '../adapters/OpenAIAdapter.js';
import { OllamaAdapter } from '../adapters/OllamaAdapter.js';
import { OllamaCloudAdapter } from '../adapters/OllamaCloudAdapter.js';
import { OpenAICompatibleAdapter } from '../adapters/OpenAICompatibleAdapter.js';
import { nvidiaResearchBaseURL, nvidiaResearchKey, nvidiaResearchProviderId, selectedNvidiaResearchModels } from './NvidiaResearchModels.js';

// ─── Default Provider State ──────────────────────────────────────────────────

function freshState(): ProviderState {
  const now = Date.now();
  return {
    requestsThisMinute: 0,
    requestsToday: 0,
    tokensToday: 0,
    cooldownUntil: null,
    consecutiveFailures: 0,
    lastUsed: null,
    minuteWindowStart: now,
    dayWindowStart: now,
  };
}

function configuredLimits(prefix: string, limits: RateLimits): RateLimits {
  const resolved = { ...limits };
  const fields = [['RPM', 'rpm'], ['RPD', 'rpd'], ['TPM', 'tokensPerMinute'], ['OTPM', 'outputTokensPerMinute'], ['TPD', 'tokensPerDay']] as const;
  for (const [suffix, key] of fields) {
    const raw = process.env[prefix + suffix];
    if (!raw?.trim()) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${prefix + suffix} must be a positive integer`);
    resolved[key] = value;
  }
  return resolved;
}

function nvidiaResearchProfiles(): ProviderProfile[] {
  if (process.env.JARVIS_NVIDIA_NIM_ENABLED !== 'true') return [];
  const apiKey = nvidiaResearchKey();
  if (!apiKey) {
    console.warn('[registry] NVIDIA NIM enabled but no Developer Program API key is configured');
    return [];
  }
  const models = selectedNvidiaResearchModels();
  const providerId = nvidiaResearchProviderId;
  // Keep quotas and suspensions shared across workers using the same key, without storing the key.
  const keyFingerprint = createHash('sha256').update(apiKey).digest('hex').slice(0, 24);
  const quotaKey = `${providerId}/${keyFingerprint}`;
  const state = freshState();
  const limits = configuredLimits('JARVIS_NVIDIA_NIM_', { rpm: 5, rpd: 100, tokensPerMinute: 24_000, tokensPerDay: 300_000 });
  console.log(`[registry] NVIDIA NIM research pool configured with ${models.length} Free Endpoint models`);
  return models.map(model => ({
    provider: new OpenAICompatibleAdapter({
      apiKey, baseURL: nvidiaResearchBaseURL, model: model.id, providerId, contextWindow: model.contextWindow,
      chatParameters: model.chatParameters,
    }),
    providerId, modelId: model.id, quotaKey, limits, state, contextWindow: model.contextWindow, tier: 'free',
    scores: { general: 0, coding: 0, reasoning: model.reasoning, creative: 0, quick: 0, tool_use: 0, embedding: 0 },
    researchPool: {
      ranks: model.ranks,
      nativeSchema: model.nativeSchema,
      preferredInputTokens: model.preferredInputTokens,
      modelQuota: {
        key: `${quotaKey}/${model.id}`,
        limits: configuredLimits(`JARVIS_NVIDIA_NIM_${model.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_`, limits),
        state: freshState(),
      },
    },
  }));
}

// ─── Provider Registry Builder ───────────────────────────────────────────────

/**
 * Auto-discovers configured LLM providers from environment variables
 * and returns a fully scored ProviderProfile[] for the SmartRouter.
 *
 * Providers are registered in recommended priority order per tier.
 * The SmartRouter's ranking algorithm handles the actual selection
 * based on task type, scores, and rate limit budget.
 */
export function buildProviderRegistry(): ProviderProfile[] {
  const profiles: ProviderProfile[] = [];

  // ─── Free-Tier Cloud Providers ──────────────────────────────────────────

  // Google AI Studio — Tiered Multi-Model Pool (independent per-model quotaKeys)
  const googleApiKey = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY;
  if (googleApiKey) {
    type GoogleModelSpec = {
      id: string;
      scores: ProviderProfile['scores'];
      limits: RateLimits;
      contextWindow: number;
      preferredInputTokens: number;
      supportsTools: boolean;
      supportsVision: boolean;
    };

    const googleModels: GoogleModelSpec[] = [
      // Flagship Flash / Hydrogen (5 RPM · 250K TPM · 20 RPD each) — reserved for genuine reasoning, complex coding & vision
      {
        id: 'gemini-3.8-flash',
        scores: { general: 7, coding: 9, reasoning: 10, creative: 7, quick: 5, tool_use: 7, embedding: 0 },
        limits: { rpm: 5, rpd: 20, tokensPerMinute: 250_000, tokensPerDay: 1_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 20_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: 'gemini-4-hydrogen',
        scores: { general: 7, coding: 9, reasoning: 10, creative: 7, quick: 5, tool_use: 7, embedding: 0 },
        limits: { rpm: 5, rpd: 20, tokensPerMinute: 250_000, tokensPerDay: 1_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 20_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: 'gemini-3.5-flash',
        scores: { general: 8, coding: 8, reasoning: 8, creative: 8, quick: 6, tool_use: 8, embedding: 0 },
        limits: { rpm: 5, rpd: 20, tokensPerMinute: 250_000, tokensPerDay: 1_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 20_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: 'gemini-3-flash-preview',
        scores: { general: 8, coding: 8, reasoning: 8, creative: 8, quick: 6, tool_use: 8, embedding: 0 },
        limits: { rpm: 5, rpd: 20, tokensPerMinute: 250_000, tokensPerDay: 1_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 20_000,
        supportsTools: true,
        supportsVision: true,
      },
      // Flash Lite workhorses (15 RPM · 250K TPM · 500 RPD each) — default for general chat, tools, quick replies & background tasks
      {
        id: 'gemini-3.5-flash-lite',
        scores: { general: 9, coding: 8, reasoning: 7, creative: 9, quick: 9, tool_use: 9, embedding: 0 },
        limits: { rpm: 15, rpd: 500, tokensPerMinute: 250_000, tokensPerDay: 3_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 16_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: 'gemini-3.1-flash-lite',
        scores: { general: 9, coding: 8, reasoning: 7, creative: 9, quick: 9, tool_use: 9, embedding: 0 },
        limits: { rpm: 15, rpd: 500, tokensPerMinute: 250_000, tokensPerDay: 3_000_000 },
        contextWindow: 1_000_000,
        preferredInputTokens: 16_000,
        supportsTools: true,
        supportsVision: true,
      },
      // Gemma 4 high-RPD text pool (30 RPM · 15K TPM · 14.4K RPD each) — high-volume lightweight text fallback
      {
        id: 'gemma-4-31b-it',
        scores: { general: 7, coding: 7, reasoning: 7, creative: 7, quick: 8, tool_use: 5, embedding: 0 },
        limits: { rpm: 30, rpd: 14_400, tokensPerMinute: 15_000, tokensPerDay: 5_000_000 },
        contextWindow: 128_000,
        preferredInputTokens: 8_000,
        supportsTools: false,
        supportsVision: false,
      },
      {
        id: 'gemma-4-26b-a4b-it',
        scores: { general: 7, coding: 7, reasoning: 6, creative: 7, quick: 8, tool_use: 5, embedding: 0 },
        limits: { rpm: 30, rpd: 14_400, tokensPerMinute: 15_000, tokensPerDay: 5_000_000 },
        contextWindow: 128_000,
        preferredInputTokens: 8_000,
        supportsTools: false,
        supportsVision: false,
      },
    ];

    const customGemini = process.env.GEMINI_MODEL?.trim();
    if (customGemini && !googleModels.some((m) => m.id === customGemini)) {
      googleModels.unshift({
        id: customGemini,
        scores: { general: 9, coding: 8, reasoning: 9, creative: 8, quick: 7, tool_use: 9, embedding: 0 },
        limits: configuredLimits('JARVIS_GOOGLE_', { rpm: 5, rpd: 20, tokensPerMinute: 250_000, tokensPerDay: 1_000_000 }),
        contextWindow: 1_000_000,
        preferredInputTokens: 20_000,
        supportsTools: true,
        supportsVision: true,
      });
    }

    for (const spec of googleModels) {
      const envPrefix = `JARVIS_GOOGLE_${spec.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_`;
      profiles.push({
        provider: new OpenAICompatibleAdapter({
          apiKey: googleApiKey,
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          model: spec.id,
          providerId: 'google',
          contextWindow: spec.contextWindow,
          supportsTools: spec.supportsTools,
          supportsVision: spec.supportsVision,
        }),
        providerId: 'google',
        modelId: spec.id,
        quotaKey: `google/${spec.id}`,
        scores: spec.scores,
        limits: configuredLimits(envPrefix, spec.limits),
        state: freshState(),
        tier: 'free',
        contextWindow: spec.contextWindow,
        preferredInputTokens: spec.preferredInputTokens,
        supportsVision: spec.supportsVision,
      });
    }
    console.log(`[registry] ✓ Google AI Studio (${googleModels.length} tiered models: 3.8-flash, 4-hydrogen, flash-lite, gemma-4) registered — free tier`);
  }

  // Groq — Qwen 3.8 27B / GPT-OSS 120B (ultra-low latency)
  if (process.env.GROQ_API_KEY) {
    const groqModel = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
    profiles.push({
      provider: new OpenAICompatibleAdapter({
        apiKey: process.env.GROQ_API_KEY,
        baseURL: 'https://api.groq.com/openai/v1',
        model: groqModel,
        providerId: 'groq',
        contextWindow: 128_000,
        supportsTools: true,
      }),
      providerId: 'groq',
      modelId: groqModel.includes('/') ? groqModel.split('/')[1] : groqModel,
      scores: { general: 8, coding: 8, reasoning: 9, creative: 7, quick: 10, tool_use: 8, embedding: 0 },
      limits: { rpm: 30, rpd: 14400, tokensPerDay: 500_000, tokensPerMinute: 8000, outputTokensPerMinute: 1000 },
      state: freshState(),
      tier: 'free',
      contextWindow: 128_000,
      preferredInputTokens: 5_000,
    });
    console.log(`[registry] ✓ Groq (${groqModel}) registered — free tier`);
  }

  // Cerebras (optional — requires active billing on API key)
  if (process.env.CEREBRAS_API_KEY && process.env.CEREBRAS_ENABLED === 'true') {
    profiles.push({
      provider: new OpenAICompatibleAdapter({
        apiKey: process.env.CEREBRAS_API_KEY,
        baseURL: 'https://api.cerebras.ai/v1',
        model: 'llama3.3-70b',
        providerId: 'cerebras',
        contextWindow: 128_000,
        supportsTools: false,
      }),
      providerId: 'cerebras',
      modelId: 'llama3.3-70b',
      excludeFromResearch: true,
      scores: { general: 7, coding: 7, reasoning: 6, creative: 6, quick: 9, tool_use: 6, embedding: 0 },
      limits: { rpm: 30, rpd: 1000, tokensPerDay: 1_000_000 },
      state: freshState(),
      tier: 'free',
      contextWindow: 128_000,
      preferredInputTokens: 12_000,
    });
    console.log('[registry] ✓ Cerebras registered — free tier');
  }

  // Mistral — Codestral & Mistral Embed
  if (process.env.MISTRAL_API_KEY) {
    profiles.push({
      provider: new OpenAICompatibleAdapter({
        apiKey: process.env.MISTRAL_API_KEY,
        baseURL: 'https://api.mistral.ai/v1',
        model: 'codestral-latest',
        providerId: 'mistral-code',
        contextWindow: 256_000,
        supportsTools: false,
        embedModel: 'mistral-embed',
      }),
      providerId: 'mistral-code',
      modelId: 'codestral-latest',
      scores: { general: 6, coding: 10, reasoning: 6, creative: 4, quick: 6, tool_use: 5, embedding: 2 },
      limits: { rpm: 2, rpd: 500, tokensPerDay: 500_000_000 }, // 1B tokens/month ≈ ~33M/day
      state: freshState(),
      tier: 'free',
      contextWindow: 256_000,
      preferredInputTokens: 24_000,
    });
    console.log('[registry] ✓ Mistral (Codestral + mistral-embed) registered — free tier');
  }

  // OpenRouter — free router by default, with an optional model override
  if (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()) {
    const openrouterModel = process.env.OPENROUTER_MODEL || 'openrouter/free';
    const modelId = openrouterModel.includes('/') ? openrouterModel.split('/')[1] : openrouterModel;
    const tier = openrouterModel === 'openrouter/free' || openrouterModel.endsWith(':free') ? 'free' : 'paid';
    profiles.push({
      provider: new OpenAICompatibleAdapter({
        apiKey: process.env.OPENROUTER_API_KEY.trim(),
        baseURL: 'https://openrouter.ai/api/v1',
        model: openrouterModel,
        providerId: 'openrouter',
        contextWindow: 128_000,
        supportsTools: false,
        extraHeaders: {
          'HTTP-Referer': 'https://github.com/jarvis-assistant',
          'X-Title': 'JARVIS',
        },
      }),
      providerId: 'openrouter',
      modelId,
      scores: { general: 7, coding: 6, reasoning: 6, creative: 6, quick: 7, tool_use: 5, embedding: 0 },
      limits: { rpm: 20, rpd: 200, tokensPerDay: 1_000_000 },
      state: freshState(),
      tier,
      contextWindow: 128_000,
      preferredInputTokens: 6_000,
    });
    console.log(`[registry] ✓ OpenRouter (${openrouterModel}) registered — ${tier} tier`);
  }

  // FreeAI — OpenAI-compatible multi-provider free gateway
  if (process.env.FREEAI_API_KEY && process.env.FREEAI_API_KEY.trim()) {
    const freeaiModel = process.env.FREEAI_MODEL?.trim() || 'auto/coding:free';
    const freeaiBaseUrl = process.env.FREEAI_BASE_URL?.trim() || 'https://www.freeai.com/api/v1';
    const tier = freeaiModel.endsWith(':free') ? 'free' : 'paid';
    profiles.push({
      provider: new OpenAICompatibleAdapter({
        apiKey: process.env.FREEAI_API_KEY.trim(),
        baseURL: freeaiBaseUrl,
        model: freeaiModel,
        providerId: 'freeai',
        contextWindow: 128_000,
        supportsTools: false,
      }),
      providerId: 'freeai',
      modelId: freeaiModel,
      scores: { general: 7, coding: 8, reasoning: 7, creative: 6, quick: 7, tool_use: 5, embedding: 0 },
      limits: { rpm: 20, rpd: 200, tokensPerDay: 1_000_000 },
      state: freshState(),
      tier,
      contextWindow: 128_000,
      preferredInputTokens: 6_000,
    });
    console.log(`[registry] ✓ FreeAI (${freeaiModel}) registered — ${tier} tier`);
  }

  // Ollama Cloud — large models on remote infrastructure
  if (process.env.OLLAMA_CLOUD_API_KEY) {
    profiles.push({
      provider: new OllamaCloudAdapter(
        process.env.OLLAMA_CLOUD_API_KEY,
        process.env.OLLAMA_CLOUD_MODEL || 'qwen3:32b-cloud'
      ),
      providerId: 'ollama-cloud',
      modelId: process.env.OLLAMA_CLOUD_MODEL || 'qwen3:32b-cloud',
      scores: { general: 7, coding: 7, reasoning: 7, creative: 6, quick: 6, tool_use: 5, embedding: 0 },
      limits: { rpm: 10, rpd: 500, tokensPerDay: 500_000 },
      state: freshState(),
      tier: 'free',
      contextWindow: 128_000,
      preferredInputTokens: 12_000,
    });
    console.log('[registry] ✓ Ollama Cloud registered — free tier');
  }

  // ─── Local Providers ───────────────────────────────────────────────────

  // Ollama Local — runs on your hardware, no limits
  if (process.env.OLLAMA_LOCAL_ENABLED !== 'false') {
    profiles.push({
      provider: new OllamaAdapter(
        process.env.OLLAMA_HOST || 'http://localhost:11434',
        process.env.OLLAMA_MODEL || 'gemma4:e2B'
      ),
      providerId: 'ollama-local',
      modelId: process.env.OLLAMA_MODEL || 'gemma4:e2B',
      scores: { general: 6, coding: 5, reasoning: 5, creative: 5, quick: 6, tool_use: 5, embedding: 10 },
      limits: { rpm: 999, rpd: 999999, tokensPerDay: 999_999_999 }, // effectively unlimited
      state: freshState(),
      tier: 'local',
      contextWindow: 8192,
      preferredInputTokens: 3_200,
      supportsVision: /\b(llava|vision|vl|gemma3|gemma4|minicpm-v|moondream|pixtral)\b/i.test(process.env.OLLAMA_MODEL || 'gemma4:e2B'),
    });
    console.log('[registry] ✓ Ollama Local registered — unlimited (768-dim embeddings)');
  }

  // ─── Paid Providers (fallback when all free exhausted) ──────────────────

  if (process.env.ANTHROPIC_API_KEY) {
    profiles.push({
      provider: new AnthropicAdapter(process.env.ANTHROPIC_API_KEY),
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-20250514',
      scores: { general: 10, coding: 9, reasoning: 10, creative: 10, quick: 7, tool_use: 10, embedding: 0 },
      limits: { rpm: 50, rpd: 100000, tokensPerDay: 999_999_999 }, // pay-per-use, effectively unlimited
      state: freshState(),
      tier: 'paid',
      contextWindow: 200_000,
      preferredInputTokens: 32_000,
    });
    console.log('[registry] ✓ Anthropic Claude registered — paid fallback');
  }

  if (process.env.OPENAI_API_KEY) {
    profiles.push({
      provider: new OpenAIAdapter(process.env.OPENAI_API_KEY),
      providerId: 'openai',
      modelId: 'gpt-4o',
      scores: { general: 9, coding: 9, reasoning: 9, creative: 9, quick: 8, tool_use: 9, embedding: 8 },
      limits: { rpm: 60, rpd: 100000, tokensPerDay: 999_999_999 },
      state: freshState(),
      tier: 'paid',
      contextWindow: 128_000,
      preferredInputTokens: 28_000,
    });
    console.log('[registry] ✓ OpenAI GPT-4o registered — paid fallback');
  }

  // ─── Summary ────────────────────────────────────────────────────────────

  for (const profile of profiles) {
    if (profile.tier !== 'free') continue;
    const prefix = `JARVIS_${profile.providerId.toUpperCase().replaceAll('-', '_')}_`;
    profile.limits = configuredLimits(prefix, profile.limits);
  }
  profiles.push(...nvidiaResearchProfiles());

  const freeTierCount = profiles.filter(p => p.tier === 'free').length;
  const localCount = profiles.filter(p => p.tier === 'local').length;
  const paidCount = profiles.filter(p => p.tier === 'paid').length;
  console.log(`[registry] Total: ${profiles.length} providers (${freeTierCount} free, ${localCount} local, ${paidCount} paid)`);

  return profiles;
}
