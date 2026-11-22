import type { LLMOptions } from '@jarvis/shared';
import type { ResearchPhase } from './ResearchModelOutput.js';

type NvidiaModel = {
  id: string;
  contextWindow: number;
  reasoning: number;
  ranks: Partial<Record<ResearchPhase, number>>;
  nativeSchema?: boolean;
  preferredInputTokens?: number;
  chatParameters?: (options?: LLMOptions) => Record<string, unknown>;
};

export const nvidiaResearchModels: readonly NvidiaModel[] = [
  {
    id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', contextWindow: 262_144, reasoning: 9,
    ranks: { deep_verify: 10, deep_check_briefing: 10, deep_review: 8 }, nativeSchema: true,
    chatParameters: () => ({ reasoning_effort: 'low' }),
  },
  {
    id: 'z-ai/glm-5.3-flash', contextWindow: 1_000_000, reasoning: 9,
    ranks: { deep_plan: 8, deep_review: 8.25, deep_verify: 8, deep_check_briefing: 8 },
  },
  {
    id: 'mistralai/mistral-large-4-1t-a52b', contextWindow: 262_144, reasoning: 9,
    ranks: { deep_synthesize: 10 },
    chatParameters: () => ({ reasoning_effort: 'none' }),
  },
  {
    id: 'nvidia/nemotron-3.5-lightning-30b-a3b', contextWindow: 1_000_000, reasoning: 7,
    ranks: { deep_review: 8.5 }, preferredInputTokens: 6000,
    chatParameters: options => ({
      chat_template_kwargs: { enable_thinking: true },
      reasoning_budget: Math.min(768, Math.floor((options?.maxTokens ?? 4096) / 4)),
    }),
  },
  {
    id: 'moonshotai/kimi-k3.1-pro', contextWindow: 1_000_000, reasoning: 9,
    ranks: { deep_plan: 9, deep_review: 8 }, chatParameters: () => ({ reasoning_effort: 'low' }),
  },
  {
    id: 'minimaxai/minimax-m3.1-flash', contextWindow: 262_144, reasoning: 8,
    ranks: { deep_plan: 8, deep_synthesize: 8 },
  },
  {
    id: 'nvidia/nemotron-3-ultra-550b-a55b', contextWindow: 1_000_000, reasoning: 8,
    ranks: { deep_plan: 8 },
  },
  {
    id: 'stepfun-ai/step-5-preview', contextWindow: 1_000_000, reasoning: 8,
    ranks: { deep_plan: 8, deep_review: 7 },
  },
  {
    id: 'meta/muse-glimmer-30b', contextWindow: 131_072, reasoning: 7,
    ranks: { deep_review: 7 },
  },
  {
    id: 'google/gemma-4-31b-it', contextWindow: 262_144, reasoning: 7,
    ranks: { deep_plan: 7, deep_synthesize: 7 },
  },
  {
    id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', contextWindow: 262_144, reasoning: 7,
    ranks: { deep_review: 7 },
  },
  {
    id: 'nvidia/nemotron-3.5-bolt-e4b', contextWindow: 65_536, reasoning: 6,
    ranks: { deep_review: 6 }, nativeSchema: true, preferredInputTokens: 4000,
    chatParameters: () => ({ chat_template_kwargs: { enable_thinking: false } }),
  },
  {
    id: 'poolside/laguna-xs-2.1', contextWindow: 262_144, reasoning: 6,
    ranks: { deep_plan: 6 },
  },
];

export const nvidiaResearchProviderId = 'nvidia-nim';
export const nvidiaResearchBaseURL = 'https://integrate.api.nvidia.com/v1';

export function selectedNvidiaResearchModels() {
  const requested = process.env.JARVIS_NVIDIA_NIM_MODELS?.trim();
  if (!requested) return nvidiaResearchModels.slice(0, 4);
  if (requested === 'all') return nvidiaResearchModels;
  const ids = new Set(requested.split(',').map(id => id.trim()).filter(Boolean));
  const selected = nvidiaResearchModels.filter(model => ids.has(model.id));
  if (!selected.length || selected.length !== ids.size) {
    throw new Error('JARVIS_NVIDIA_NIM_MODELS must contain supported NVIDIA Free Endpoint model IDs');
  }
  return selected;
}

export function nvidiaResearchKey() {
  return process.env.NVIDIA_API_KEY?.trim() || process.env.NVIDIA_NIM_API_KEY?.trim();
}
