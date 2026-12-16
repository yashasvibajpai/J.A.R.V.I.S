import type { LLMProvider, LLMOptions, LLMCapabilities, LLMTokenUsage, Message } from '@jarvis/shared';
import { normalizeMessages } from './pipeline.js';
import type { SQLiteProviderQuota } from '../stores/SQLiteProviderQuota.js';
import { ResearchResponseError, researchSchemas, validateResearchResponse, type ResearchOutputCheck, type ResearchPhase, type ResearchResponseFailure } from './ResearchModelOutput.js';

// ─── Task Classification ─────────────────────────────────────────────────────

/** Task categories for intelligent routing */
export type TaskType = 'general' | 'coding' | 'reasoning' | 'creative' | 'quick' | 'tool_use' | 'embedding';

/** Keyword sets for heuristic classification — zero LLM cost */
const CODING_KEYWORDS = [
  'function', 'error', 'debug', 'code', 'compile', 'syntax',
  'typescript', 'javascript', 'python', 'rust', 'java', 'import',
  'class', 'const ', 'let ', 'var ', 'def ', 'async', 'await',
  'npm', 'pnpm', 'yarn', 'git', 'docker', 'api', 'endpoint',
  'bug', 'fix', 'refactor', 'test', 'module', 'package',
  'script', 'scripts',
  '```', 'stacktrace', 'traceback', 'exception', '.ts', '.js', '.py',
];

const REASONING_KEYWORDS = [
  'analyze', 'compare', 'explain why', 'step by step', 'evaluate',
  'trade-off', 'pros and cons', 'difference between', 'best approach',
  'architecture', 'design', 'strategy', 'plan', 'think through',
  'implications', 'consequences', 'reasoning', 'logic',
  'investigate', 'investigation', 'root cause', 'post-mortem',
  'incident report', 'outage', 'outages', 'downtime', 'impact',
  'reasons', 'comprehensive', 'deep dive', 'audit', 'findings',
  'timeline', 'assessment', 'synthesis', 'breakdown', 'why did',
];

const CREATIVE_KEYWORDS = [
  'write', 'story', 'poem', 'draft', 'compose', 'brainstorm',
  'creative', 'imagine', 'fiction', 'essay', 'blog', 'article',
  'rewrite', 'rephrase', 'tone', 'headline', 'slogan', 'email',
  'letter', 'speech', 'lyrics',
];

const TOOL_USE_KEYWORDS = [
  'search the web', 'look up', 'browse', 'open', 'run command',
  'execute', 'list files', 'read file', 'write file', 'schedule',
  'search online', 'google', 'fetch', 'download',
  'latest on', 'latest news', 'what is the latest', "what's the latest",
  'breaking news', 'current events', 'today in', 'news on', 'weather in',
  'stock price', 'price of',
  'create pdf', 'generate pdf', 'compile pdf', 'save pdf', '.pdf', 'pdf report', 'pdf',
  'create file', 'save to file', 'save as', 'write to file',
];

/**
 * Classify a user query into a task type using keyword heuristics.
 * Fast, deterministic, zero API cost.
 */
export function classifyTask(userMessage: string, _history?: Message[]): TaskType {
  const lower = userMessage.toLowerCase();
  const wordCount = userMessage.trim().split(/\s+/).length;

  const isDocumentOrFileAction =
    TOOL_USE_KEYWORDS.some(k => lower.includes(k)) ||
    /\b(create|generate|compile|save|make|produce)\b.*\b(pdf|report|file|document|briefing|summary)\b/i.test(lower);

  const hasAnalyticalIntent =
    /\b(analysis|report|investigat(e|ion|ing)|impact|reasons?|outages?|downtimes?|root\s*cause|post-?mortem|audit|assessment|comprehensive|deep\s*dive|trade-?offs?|benchmark)\b/i.test(lower);

  // 1. Coding check first if explicit programming keywords exist
  const codingScore = CODING_KEYWORDS.filter(k => lower.includes(k)).length;
  if (codingScore >= 2 || lower.includes('```') || (codingScore >= 1 && /\b(script|function|code|debug|refactor)\b/i.test(lower))) {
    return 'coding';
  }

  // 2. If an analytical or investigative document/report is requested,
  // classify as 'reasoning' so the model spends deliberate thinking effort BEFORE generating the document!
  if (isDocumentOrFileAction && hasAnalyticalIntent) {
    return 'reasoning';
  }

  // 3. Pure utility / file writing / real-time search action
  if (isDocumentOrFileAction) {
    return 'tool_use';
  }

  // 4. Pure analytical / reasoning questions
  const reasoningScore = REASONING_KEYWORDS.filter(k => lower.includes(k)).length;
  if (reasoningScore >= 2 || hasAnalyticalIntent) {
    return 'reasoning';
  }

  // 5. Quick queries — short, simple questions
  if (wordCount <= 12 && !lower.includes('```') && !lower.includes('code')) {
    const isSimple = !REASONING_KEYWORDS.some(k => lower.includes(k))
      && !CREATIVE_KEYWORDS.some(k => lower.includes(k));
    if (isSimple) return 'quick';
  }

  // 6. Creative — writing/composition keywords
  const creativeScore = CREATIVE_KEYWORDS.filter(k => lower.includes(k)).length;
  if (creativeScore >= 1) return 'creative';

  // Default fallback
  return 'general';
}

// ─── Provider Profile ─────────────────────────────────────────────────────────

/** Capability scores per task type (0–10) */
export interface TaskScores {
  general: number;
  coding: number;
  reasoning: number;
  creative: number;
  quick: number;      // latency-weighted
  tool_use: number;
  embedding: number;
}

/** Rate limit budget definition */
export interface RateLimits {
  rpm: number;          // requests per minute
  rpd: number;          // requests per day
  tokensPerDay: number; // daily token budget
  tokensPerMinute?: number;
  outputTokensPerMinute?: number;
}

/** Live mutable state for a provider */
export interface ProviderState {
  requestsThisMinute: number;
  requestsToday: number;
  tokensToday: number;
  tokensThisMinute?: number;
  outputTokensThisMinute?: number;
  unconfirmedTokensToday?: number;
  researchFailures?: number;
  researchProbeAt?: number;
  cooldownUntil: Date | null;
  consecutiveFailures: number;
  lastUsed: Date | null;
  minuteWindowStart: number; // epoch ms
  dayWindowStart: number;    // epoch ms
  blockedReason?: string;
  blockedUntil?: number;
}

/** Full profile for a registered provider */
export interface ProviderProfile {
  provider: LLMProvider;
  providerId: string;
  modelId: string;
  scores: TaskScores;
  limits: RateLimits;
  state: ProviderState;
  tier: 'free' | 'paid' | 'local';
  contextWindow: number;
  /** Preferred max input tokens to stay in the model's reasoning sweet spot / TPM headroom */
  preferredInputTokens?: number;
  /** Fraction of contextWindow considered the "smart zone" (default 0.40) */
  smartZoneRatio?: number;
  /** Whether this model supports multimodal image input */
  supportsVision?: boolean;
  excludeFromResearch?: boolean;
  researchPool?: {
    ranks: Partial<Record<ResearchPhase, number>>;
    nativeSchema?: boolean;
    preferredInputTokens?: number;
    modelQuota: { key: string; limits: RateLimits; state: ProviderState };
  };
  quotaKey?: string;
}

type QuotaScope = { limits: RateLimits; state: ProviderState };
type QuotaReservation = { day: number; minute: number }[];

// ─── Rate Limit Gate ──────────────────────────────────────────────────────────

/** Manages per-provider rate limit budgets and cooldowns */
class RateLimitGate {
  constructor(private readonly quota?: SQLiteProviderQuota) {}

  private scopes(profile: ProviderProfile): { key: string; target: QuotaScope }[] {
    const scopes = [{ key: profile.quotaKey ?? profile.providerId, target: profile }];
    const model = profile.researchPool?.modelQuota;
    return model ? [...scopes, { key: model.key, target: model }] : scopes;
  }

  refresh(profile: ProviderProfile): void {
    for (const { key, target } of this.scopes(profile)) {
      const state = profile.tier === 'local' ? undefined : this.quota?.read(key);
      if (state) target.state = state;
      this.maybeResetWindows(target);
    }
  }

  private update<T>(profile: ProviderProfile, apply: () => T): T {
    if (!this.quota || profile.tier === 'local') return apply();
    return this.quota.update(profile.quotaKey ?? profile.providerId, profile.state, state => {
      profile.state = state;
      return apply();
    });
  }

  private updateScopes<T>(profile: ProviderProfile, apply: (scopes: QuotaScope[]) => T): T {
    const scopes = this.scopes(profile);
    const targets = scopes.map(({ target }) => target);
    if (!this.quota || profile.tier === 'local') return apply(targets);
    return this.quota.updateMany(scopes.map(({ key, target }) => ({ key, initial: target.state })), states => {
      targets.forEach((target, index) => { target.state = states[index]; });
      return apply(targets);
    });
  }

  blocked(profile: ProviderProfile): string | undefined {
    this.refresh(profile);
    return profile.state.blockedReason ?? profile.researchPool?.modelQuota.state.blockedReason;
  }

  block(profile: ProviderProfile, reason: string, account: boolean): void {
    this.updateScopes(profile, ([shared, model]) => {
      const { state } = account ? shared : model ?? shared;
      state.blockedReason = reason;
      state.blockedUntil = account ? undefined : Date.now() + 3_600_000;
    });
  }

  /** Check if a provider can handle a request right now */
  canUse(profile: ProviderProfile): boolean {
    this.refresh(profile);
    return this.scopes(profile).every(({ target }) => this.hasCapacity(target));
  }

  private hasCapacity(profile: QuotaScope): boolean {
    this.maybeResetWindows(profile);
    if (profile.state.blockedReason) return false;

    // In cooldown?
    if (profile.state.cooldownUntil && new Date() < profile.state.cooldownUntil) {
      return false;
    }

    // Per-minute limit
    if (profile.state.requestsThisMinute >= profile.limits.rpm ||
      (profile.state.tokensThisMinute ?? 0) >= (profile.limits.tokensPerMinute ?? Infinity)) {
      return false;
    }

    // Per-day request limit
    if (profile.state.requestsToday >= profile.limits.rpd) {
      return false;
    }

    // Daily token budget
    if (profile.state.tokensToday >= profile.limits.tokensPerDay) {
      return false;
    }

    return true;
  }

  reserve(profile: ProviderProfile, estimatedTokens: number, output = 0, publicationHeadroom = 0, research = false): QuotaReservation | null {
    return this.updateScopes(profile, scopes => {
      if (scopes.some((scope, index) => !this.hasCapacity(scope) || scope.state.tokensToday + estimatedTokens > scope.limits.tokensPerDay - (index === 0 ? publicationHeadroom : 0) ||
        (research && (scope.state.researchProbeAt ?? 0) > Date.now()) ||
        (scope.state.outputTokensThisMinute ?? 0) + output > (scope.limits.outputTokensPerMinute ?? Infinity) ||
        (scope.state.tokensThisMinute ?? 0) + estimatedTokens > (scope.limits.tokensPerMinute ?? Infinity))) return null;
      return scopes.map(({ state }) => {
        if (research && state.researchProbeAt) state.researchProbeAt = Date.now() + 150_000;
        state.outputTokensThisMinute = (state.outputTokensThisMinute ?? 0) + output;
        state.requestsThisMinute++;
        state.requestsToday++;
        state.tokensToday += estimatedTokens;
        state.tokensThisMinute = (state.tokensThisMinute ?? 0) + estimatedTokens;
        return { day: state.dayWindowStart, minute: state.minuteWindowStart };
      });
    });
  }

  reconcile(profile: ProviderProfile, windows: QuotaReservation, reserved: number, actual: number, reservedOutput = 0, actualOutput = reservedOutput): void {
    this.updateScopes(profile, scopes => {
      scopes.forEach(({ state }, index) => {
        if (state.dayWindowStart === windows[index].day) state.tokensToday += actual - reserved;
        if (state.minuteWindowStart === windows[index].minute) {
          state.tokensThisMinute = (state.tokensThisMinute ?? 0) + actual - reserved;
          state.outputTokensThisMinute = (state.outputTokensThisMinute ?? 0) + actualOutput - reservedOutput;
        }
      });
    });
  }

  nextAvailability(profile: ProviderProfile, estimatedTokens = 0, output = 0, publicationHeadroom = 0): number {
    this.refresh(profile);
    return Math.max(Date.now(), ...this.scopes(profile).map(({ target: { state, limits } }, index) => Math.max(
      state.cooldownUntil?.getTime() ?? 0, state.researchProbeAt ?? 0,
      (state.outputTokensThisMinute ?? 0) + output > (limits.outputTokensPerMinute ?? Infinity) ? state.minuteWindowStart + 60_001 : 0,
      state.requestsThisMinute >= limits.rpm || (state.tokensThisMinute ?? 0) + estimatedTokens > (limits.tokensPerMinute ?? Infinity)
        ? state.minuteWindowStart + 60_001 : 0,
      state.requestsToday >= limits.rpd || state.tokensToday + estimatedTokens > limits.tokensPerDay - (index === 0 ? publicationHeadroom : 0)
        ? state.dayWindowStart + 86_400_001 : 0,
    )));
  }

  researchFailure(profile: ProviderProfile, windows: QuotaReservation, unconfirmed: number, failed: boolean): void {
    this.updateScopes(profile, scopes => {
      scopes.forEach(({ state }, index) => {
        if (state.dayWindowStart === windows[index].day) state.unconfirmedTokensToday = (state.unconfirmedTokensToday ?? 0) + unconfirmed;
      });
      if (!failed) return;
      const { state } = scopes.at(-1)!;
      state.researchFailures = (state.researchFailures ?? 0) + 1;
      if (state.researchFailures >= 2) state.researchProbeAt = Date.now() + 600_000;
    });
  }

  complete(profile: ProviderProfile, research = false): void {
    this.updateScopes(profile, scopes => {
      const now = new Date();
      for (const { state } of scopes) {
        if (research) {
          delete state.researchFailures;
          delete state.researchProbeAt;
        }
        state.consecutiveFailures = 0;
        state.lastUsed = now;
      }
    });
  }

  fail(profile: ProviderProfile): void {
    this.update(profile, () => { profile.state.consecutiveFailures++; });
  }

  /** Trigger a cooldown after a rate limit (429) error */
  triggerCooldown(profile: ProviderProfile, retryAfterMs?: number, log = true): void {
    const cooldownMs = this.update(profile, () => {
      const backoff = Math.min(30_000 * Math.pow(2, profile.state.consecutiveFailures), 300_000);
      const until = Math.max(profile.state.cooldownUntil?.getTime() ?? 0, Date.now() + (retryAfterMs ?? backoff));
      profile.state.cooldownUntil = new Date(until);
      profile.state.consecutiveFailures++;
      return until - Date.now();
    });
    if (log) console.log(
      `[gate] ⏳ ${profile.providerId}/${profile.modelId} cooling down for ${Math.round(cooldownMs / 1000)}s`
    );
  }

  /** Automatically reset windowed counters when the window expires */
  private maybeResetWindows(profile: QuotaScope): void {
    const now = Date.now();

    if (profile.state.blockedUntil && profile.state.blockedUntil <= now) {
      delete profile.state.blockedReason;
      delete profile.state.blockedUntil;
    }

    // Reset per-minute window
    if (now - profile.state.minuteWindowStart > 60_000) {
      profile.state.requestsThisMinute = 0;
      profile.state.tokensThisMinute = 0;
      profile.state.outputTokensThisMinute = 0;
      profile.state.minuteWindowStart = now;
    }

    // Reset per-day window (24 hours)
    if (now - profile.state.dayWindowStart > 86_400_000) {
      profile.state.requestsToday = 0;
      profile.state.tokensToday = 0;
      profile.state.unconfirmedTokensToday = 0;
      profile.state.dayWindowStart = now;
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Rough token estimate: ~4 chars per token */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export type ResearchAttemptOutcome = 'succeeded' | 'failed' | 'rate_limited' | 'aborted' | ResearchResponseFailure;

interface ResearchCallOptions {
  phase: ResearchPhase;
  check?: ResearchOutputCheck;
  priorModelId?: string;
}

const researchOutputLimits: Record<ResearchPhase, number> = {
  deep_plan: 2048, deep_review: 4096, deep_verify: 3072, deep_synthesize: 4096, deep_check_briefing: 2048,
};

interface ResearchCallTracker {
  skip?(providerId: string, modelId: string, reason: string): void;
  start(providerId: string, modelId: string, retry: boolean, messages: Message[]): string;
  finish(id: string, outcome: ResearchAttemptOutcome, usage?: LLMTokenUsage, estimated?: boolean, details?: { error?: string; response?: string }): void;
}

export class ResearchQuotaWait extends Error {
  constructor(readonly retryAt: number) {
    super('Waiting for a free model provider');
  }
}

/** Detect rate limit errors from various providers */
function isRateLimitError(err: unknown): boolean {
  const status = httpStatus(err);
  if (status === 429) return true;
  if (status === 401 || status === 402 || status === 403 || status === 404) return false;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return msg.includes('429')
      || msg.includes('rate limit')
      || msg.includes('quota')
      || msg.includes('too many requests')
      || msg.includes('resource_exhausted');
  }
  return false;
}

function httpStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') return error.status;
}

/** Extract retry-after hint from error (ms) */
function parseRetryAfter(err: unknown): number | undefined {
  const headers = (err as { headers?: Headers | Record<string, string> } | null)?.headers;
  const retryAfter = headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  if (err instanceof Error) {
    // Many providers include Retry-After or x-ratelimit headers in the error message
    const match = err.message.match(/retry.?after[:\s]+(\d+)/i);
    if (match) {
      const seconds = parseInt(match[1], 10);
      return seconds * 1000;
    }
  }
  return undefined;
}

function modelFamily(model: string): string {
  const name = model.toLowerCase().split('/').pop()!;
  return name.match(/^(?:qwen|gemini|nemotron|mistral|kimi|glm|gemma|minimax|gpt-oss|deepseek|llama)/)?.[0] ?? name;
}

export interface SmartBudgetInfo {
  providerId: string;
  modelId: string;
  contextWindow: number;
  smartZoneRatio: number;
  effectiveSmartBudget: number;
}

/**
 * Computes the effective "smart zone" input token budget for a provider profile.
 * Accounts for:
 *  - Model's 40% smart-zone window (contextWindow * smartZoneRatio)
 *  - Model-specific preferredInputTokens (local & small cloud sweet spot)
 *  - Per-minute rate limits (65% of TPM to avoid 413/429 spikes)
 *  - Free-tier daily token sustainability (~5% of TPD per turn)
 */
export function computeEffectiveSmartBudget(profile: ProviderProfile): number {
  const ratio = profile.smartZoneRatio ?? 0.40;
  const windowBudget = Math.floor(profile.contextWindow * ratio);
  const preferred = profile.preferredInputTokens ?? profile.researchPool?.preferredInputTokens ?? Infinity;
  const tpmBudget = profile.limits.tokensPerMinute
    ? Math.floor(profile.limits.tokensPerMinute * 0.65)
    : Infinity;
  const tpdBudget =
    profile.tier === 'free' && profile.limits.tokensPerDay < 10_000_000
      ? Math.max(2000, Math.floor(profile.limits.tokensPerDay * 0.05))
      : Infinity;

  return Math.max(512, Math.min(windowBudget, preferred, tpmBudget, tpdBudget));
}

// ─── SmartRouter ──────────────────────────────────────────────────────────────

/**
 * SmartRouter — intelligent multi-provider LLM orchestrator.
 *
 * Implements the same LLMProvider interface so it's a drop-in replacement
 * for FailoverChain. Internally it:
 *
 * 1. Classifies each query by task type (coding, creative, quick, etc.)
 * 2. Scores and ranks providers for that task type
 * 3. Filters out rate-limited/cooling providers
 * 4. Prefers free-tier providers, only falls back to paid when free is exhausted
 * 5. On 429 errors, triggers exponential backoff cooldowns
 */
export class SmartRouter implements LLMProvider {
  private registry: ProviderProfile[];
  private gate: RateLimitGate;

  /** Track which provider handled the last request (for metadata reporting) */
  private lastUsedProvider: { providerId: string; modelId: string } | null = null;

  constructor(registry: ProviderProfile[], quota?: SQLiteProviderQuota) {
    if (registry.length === 0) {
      throw new Error('SmartRouter requires at least one provider');
    }
    this.registry = registry;
    this.gate = new RateLimitGate(quota);
  }

  /**
   * Returns the effective smart-zone input token budget for the top-ranked
   * candidate model for a given task type or raw user prompt.
   */
  getEffectiveBudget(taskOrPrompt?: TaskType | string): SmartBudgetInfo {
    const knownTasks: TaskType[] = ['general', 'coding', 'reasoning', 'creative', 'quick', 'tool_use', 'embedding'];
    const taskType: TaskType =
      taskOrPrompt && knownTasks.includes(taskOrPrompt as TaskType)
        ? (taskOrPrompt as TaskType)
        : taskOrPrompt
          ? classifyTask(taskOrPrompt)
          : 'general';

    const ranked = this.rankProviders(taskType);
    const top = ranked[0] ?? this.registry[0];
    return {
      providerId: top.providerId,
      modelId: top.modelId,
      contextWindow: top.contextWindow,
      smartZoneRatio: top.smartZoneRatio ?? 0.40,
      effectiveSmartBudget: computeEffectiveSmartBudget(top),
    };
  }

  /**
   * Returns `providerId/modelId` for the top ranked available provider for `taskType`.
   */
  getPreferredModelId(taskType: TaskType = 'general'): string | undefined {
    const top = this.rankProviders(taskType)[0];
    return top ? `${top.providerId}/${top.modelId}` : undefined;
  }

  /**
   * Selects an eligible provider for Roam mode, respecting local vs cloud vision
   * approval and `supportsVision` capabilities.
   */
  selectRoamProvider(opts?: {
    allowCloudVision?: boolean;
    requireVision?: boolean;
  }): ProviderProfile | null {
    const allowCloud = opts?.allowCloudVision ?? false;
    const requireVision = opts?.requireVision ?? false;
    const ranked = this.rankProviders('general');

    const hasVision = (p: ProviderProfile) =>
      p.supportsVision ?? p.provider.getCapabilities?.().supportsVision ?? false;

    const visionCandidates = ranked.filter((p) => {
      if (!hasVision(p)) return false;
      if (p.tier !== 'local' && !allowCloud) return false;
      return true;
    });

    if (visionCandidates.length > 0) return visionCandidates[0];
    if (requireVision) return null;

    // Fallback to text/AX-only provider (preferring local if cloud vision is disallowed)
    return ranked.find((p) => p.tier === 'local') ?? ranked[0] ?? null;
  }

  /**
   * Automatically resolves reasoning effort based on task type if not explicitly set.
   * - 'reasoning' tasks (deep analysis, investigative reports): 'high'
   * - 'coding' tasks (architecture, debugging): 'medium'
   * - 'quick' or simple 'tool_use': 'low' or default
   */
  private resolveEffectiveOptions(taskType: TaskType, options?: LLMOptions): LLMOptions {
    const opts: LLMOptions = { ...options };
    if (!opts.reasoningEffort) {
      if (taskType === 'reasoning') {
        opts.reasoningEffort = 'high';
      } else if (taskType === 'coding') {
        opts.reasoningEffort = 'medium';
      }
    }
    return opts;
  }

  async chat(messages: Message[], options?: LLMOptions): Promise<string> {
    return (await this.chatWithMetadata(messages, options)).text;
  }

  async chatWithMetadata(messages: Message[], options?: LLMOptions): Promise<{ text: string; providerId: string; modelId: string }> {
    const normalized = normalizeMessages(messages);
    const userMessage = this.extractUserMessage(normalized);
    const taskType = options?.taskHint ?? classifyTask(userMessage, normalized);
    const effectiveOptions = this.resolveEffectiveOptions(taskType, options);
    const ordered = this.rankProviders(taskType, effectiveOptions);

    let lastError: Error | null = null;

    const inputTokens = normalized.reduce((sum, message) => sum + estimateTokens(message.content), 0);
    const reservation = inputTokens + (effectiveOptions.maxTokens ?? 8192);
    for (const profile of ordered) {
      const day = this.gate.reserve(profile, reservation);
      if (day === null) continue;
      try {
        console.log(`[router] ${taskType} (effort: ${effectiveOptions.reasoningEffort ?? 'default'}) → trying ${profile.providerId}/${profile.modelId}`);
        const result = await profile.provider.chat(normalized, effectiveOptions);
        if (!result || !result.trim()) {
          throw new Error(`Provider ${profile.providerId}/${profile.modelId} returned an empty response`);
        }
        this.gate.reconcile(profile, day, reservation, inputTokens + estimateTokens(result));
        this.gate.complete(profile);
        this.lastUsedProvider = { providerId: profile.providerId, modelId: profile.modelId };
        console.log(`[router] ✓ ${profile.providerId}/${profile.modelId} responded (${taskType})`);
        return { text: result, providerId: profile.providerId, modelId: profile.modelId };
      } catch (err) {
        this.gate.reconcile(profile, day, reservation, 0);
        lastError = err instanceof Error ? err : new Error(String(err));
        if (isRateLimitError(err)) {
          this.gate.triggerCooldown(profile, parseRetryAfter(err));
          console.warn(`[router] ⏳ ${profile.providerId} rate-limited, cooling down`);
        } else {
          this.gate.fail(profile);
          console.warn(`[router] ✗ ${profile.providerId} failed: ${lastError.message}`);
        }
      }
    }

    throw new Error(
      `All ${this.registry.length} providers exhausted. Last error: ${lastError?.message ?? 'No eligible provider available (quota or cooldown)'}`
    );
  }

  async researchChat(messages: Message[], tracker: ResearchCallTracker, signal: AbortSignal, options?: ResearchCallOptions): Promise<string> {
    const normalized = normalizeMessages(messages);
    const inputTokens = normalized.reduce((sum, message) => sum + estimateTokens(message.content), 0);
    const phase = options?.phase;
    const priorFamily = options?.priorModelId && modelFamily(options.priorModelId);
    const sameFamily = (profile: ProviderProfile) => Number(priorFamily === modelFamily(profile.modelId));
    const outputCapacity = (profile: ProviderProfile) => {
      const model = profile.researchPool?.modelQuota.limits;
      return Math.min(phase ? researchOutputLimits[phase] : 4096, profile.limits.outputTokensPerMinute ?? Infinity,
        Math.min(profile.contextWindow, profile.limits.tokensPerDay, profile.limits.tokensPerMinute ?? Infinity,
          model?.tokensPerDay ?? Infinity, model?.tokensPerMinute ?? Infinity) - inputTokens);
    };
    const rank = (profile: ProviderProfile) => {
      const pool = profile.researchPool;
      const priority = pool && phase ? pool.ranks[phase] ?? 0 : profile.scores.reasoning;
      if (!priority) return 0;
      const largeInputPenalty = inputTokens > (pool?.preferredInputTokens ?? Infinity) ? 3 : 0;
      return priority - largeInputPenalty - 2 * sameFamily(profile);
    };
    const eligible = this.registry.filter(profile => profile.tier === 'free' && !profile.excludeFromResearch &&
      (!profile.researchPool || (phase && profile.researchPool.ranks[phase])));
    const free = eligible.filter(profile => {
      if (outputCapacity(profile) >= 256) return true;
      tracker.skip?.(profile.providerId, profile.modelId, 'Request exceeds context or configured token limits');
      return false;
    });
    if (!free.length) throw new Error('No configured free model provider can fit this research request');
    const publication = phase === 'deep_synthesize' || phase === 'deep_check_briefing';
    const headroom = (profile: ProviderProfile) => profile.researchPool && !publication ? Math.floor(profile.limits.tokensPerDay / 10) : 0;
    const candidates = free.sort((a, b) => rank(b) - rank(a) || sameFamily(a) - sameFamily(b));
    let attempted = false;
    let lastError: Error | undefined;
    const waiting = new Set<ProviderProfile>();

    for (const profile of candidates) {
      signal.throwIfAborted();
      const blocked = this.gate.blocked(profile);
      if (blocked) {
        tracker.skip?.(profile.providerId, profile.modelId, blocked);
        lastError ??= new Error(blocked);
        continue;
      }
      const maxTokens = outputCapacity(profile);
      const reservation = inputTokens + maxTokens;
      const reserved = this.gate.reserve(profile, reservation, maxTokens, headroom(profile), true);
      if (reserved === null) {
        const circuit = (profile.researchPool?.modelQuota.state.researchProbeAt ?? profile.state.researchProbeAt ?? 0) > Date.now();
        tracker.skip?.(profile.providerId, profile.modelId, circuit ? 'Model circuit open' : 'Local quota or provider cooldown');
        waiting.add(profile);
        continue;
      }
      const id = tracker.start(profile.providerId, profile.modelId, attempted, normalized);
      attempted = true;
      let usage: LLMTokenUsage | undefined;
      let raw: string | undefined;
      let finishReason: string | undefined;
      let result: string;
      const timeout = AbortSignal.timeout(profile.researchPool ? 45_000 : 120_000);
      try {
        raw = await profile.provider.chat(normalized, {
          temperature: 0.2,
          maxTokens,
          signal: AbortSignal.any([signal, timeout]),
          ...(phase && profile.researchPool?.nativeSchema ? { responseSchema: { name: phase, schema: researchSchemas[phase] } } : {}),
          onUsage: reported => {
            if (Object.values(reported).some(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) usage = reported;
          },
          onFinishReason: reason => { finishReason = reason; },
        });
        signal.throwIfAborted();
        result = validateResearchResponse(raw, finishReason, phase, options?.check);
      } catch (error) {
        const rateLimited = isRateLimitError(error);
        const status = httpStatus(error);
        const responseFailure = error instanceof ResearchResponseError ? error.outcome : undefined;
        const message = timeout.aborted && !signal.aborted ? 'Model request timed out' : error instanceof Error ? error.message : String(error);
        const missing = (status === 404 || /model .*not found/i.test(message)) && !rateLimited;
        const rejected = missing || (status !== undefined && status >= 400 && status < 500 && status !== 408);
        const estimated = raw === undefined ? undefined : { inputTokens, outputTokens: responseFailure === 'truncated' ? maxTokens : estimateTokens(raw) };
        tracker.finish(id, signal.aborted ? 'aborted' : rateLimited ? 'rate_limited' : responseFailure ?? 'failed',
          usage ?? estimated, !usage && estimated !== undefined, { error: message, response: raw });
        if (usage || estimated) {
          const total = usage?.totalTokens ?? (usage?.inputTokens ?? inputTokens) + (usage?.outputTokens ?? estimated?.outputTokens ?? maxTokens);
          this.gate.reconcile(profile, reserved, reservation, total, maxTokens, usage?.outputTokens ?? estimated?.outputTokens ?? maxTokens);
        } else if (rejected) {
          this.gate.reconcile(profile, reserved, reservation, 0, maxTokens, 0);
        }
        const unconfirmed = usage || estimated || rejected ? 0 : reservation;
        const failed = !signal.aborted && Boolean(timeout.aborted || responseFailure);
        if (unconfirmed || failed) this.gate.researchFailure(profile, reserved, unconfirmed, failed);
        if (profile.researchPool && (status === 401 || status === 402 || status === 403 || status === 404)) {
          const account = status === 401 || status === 402;
          const route = account ? profile.providerId : profile.modelId;
          this.gate.block(profile, `${route} suspended after HTTP ${status}`, account);
        } else if (missing) {
          this.gate.block(profile, `${profile.modelId} suspended because the model was not found`, false);
        } else if (rateLimited) {
          this.gate.triggerCooldown(profile, parseRetryAfter(error), false);
          waiting.add(profile);
        }
        signal.throwIfAborted();
        if (!rateLimited) lastError = error instanceof Error ? error : new Error(message);
        continue;
      }
      const outputTokens = estimateTokens(raw);
      tracker.finish(id, 'succeeded', usage ?? { inputTokens, outputTokens }, !usage, { response: raw });
      const total = usage?.totalTokens ?? (usage?.inputTokens ?? inputTokens) + (usage?.outputTokens ?? outputTokens);
      this.gate.reconcile(profile, reserved, reservation, total, maxTokens, usage?.outputTokens ?? outputTokens);
      this.gate.complete(profile, true);
      signal.throwIfAborted();
      return result;
    }

    const retryAt = [...waiting].filter(profile => !this.gate.blocked(profile)).map(profile =>
      this.gate.nextAvailability(profile, inputTokens + outputCapacity(profile), outputCapacity(profile), headroom(profile)));
    if (!retryAt.length) throw lastError ?? new Error('No free research model is available');
    throw new ResearchQuotaWait(Math.max(Date.now() + 3500, Math.min(...retryAt)));
  }

  async *stream(messages: Message[], options?: LLMOptions): AsyncGenerator<string> {
    const normalized = normalizeMessages(messages);
    const userMessage = this.extractUserMessage(normalized);
    const taskType = options?.taskHint ?? classifyTask(userMessage, normalized);
    const effectiveOptions = this.resolveEffectiveOptions(taskType, options);
    const ordered = this.rankProviders(taskType, effectiveOptions);

    let lastError: Error | null = null;

    const inputTokens = normalized.reduce((sum, message) => sum + estimateTokens(message.content), 0);
    const reservation = inputTokens + (effectiveOptions.maxTokens ?? 8192);
    for (const profile of ordered) {
      const day = this.gate.reserve(profile, reservation);
      if (day === null) continue;
      try {
        console.log(`[router] ${taskType} (effort: ${effectiveOptions.reasoningEffort ?? 'default'}) → streaming via ${profile.providerId}/${profile.modelId}`);
        const gen = profile.provider.stream(normalized, effectiveOptions);

        // Validate first chunk before committing to this provider
        const first = await gen.next();
        if (first.done || !first.value) {
          throw new Error(`Provider ${profile.providerId}/${profile.modelId} returned an empty stream`);
        }
        let outputLength = first.value.length;
        yield first.value;

        // First chunk worked — commit to this provider
        for await (const chunk of gen) {
          outputLength += chunk.length;
          yield chunk;
        }

        this.gate.reconcile(profile, day, reservation, inputTokens + Math.ceil(outputLength / 4));
        this.gate.complete(profile);
        this.lastUsedProvider = { providerId: profile.providerId, modelId: profile.modelId };
        console.log(`[router] ✓ ${profile.providerId} stream complete (${taskType})`);
        return;
      } catch (err) {
        this.gate.reconcile(profile, day, reservation, 0);
        lastError = err instanceof Error ? err : new Error(String(err));
        if (isRateLimitError(err)) {
          this.gate.triggerCooldown(profile, parseRetryAfter(err));
          console.warn(`[router] ⏳ ${profile.providerId} stream rate-limited`);
        } else {
          this.gate.fail(profile);
          console.warn(`[router] ✗ ${profile.providerId} stream failed: ${lastError.message}`);
        }
      }
    }

    throw new Error(
      `All providers failed to stream. Last error: ${lastError?.message ?? 'No eligible provider available (quota or cooldown)'}`
    );
  }

  async embed(text: string): Promise<number[]> {
    let lastError: Error | null = null;

    // Rank candidates by embedding score descending so native 768-dim providers are preferred
    const candidates = this.registry
      .filter((p) => Boolean(p.provider.embed) && this.gate.canUse(p))
      .sort((a, b) => (b.scores.embedding ?? 0) - (a.scores.embedding ?? 0));

    const embedTokens = estimateTokens(text);
    for (const profile of candidates) {
      const day = this.gate.reserve(profile, embedTokens);
      if (day === null) continue;
      try {
        console.log(`[router] embedding via ${profile.providerId}...`);
        const vector = await profile.provider.embed!(text);
        this.gate.complete(profile);
        return vector;
      } catch (err) {
        this.gate.reconcile(profile, day, embedTokens, 0);
        lastError = err instanceof Error ? err : new Error(String(err));
        if (isRateLimitError(err)) {
          this.gate.triggerCooldown(profile, parseRetryAfter(err));
        } else {
          this.gate.fail(profile);
        }
        console.warn(`[router] ✗ ${profile.providerId} embedding failed: ${lastError.message}`);
      }
    }

    throw new Error(
      `All providers failed to generate embeddings. Last error: ${lastError?.message ?? 'No eligible embedding provider available'}`
    );
  }

  getCapabilities(): LLMCapabilities {
    // Report capabilities of the last-used or primary provider
    if (this.lastUsedProvider) {
      const match = this.registry.find(
        p => p.providerId === this.lastUsedProvider!.providerId
          && p.modelId === this.lastUsedProvider!.modelId
      );
      if (match) return match.provider.getCapabilities();
    }
    return this.registry[0].provider.getCapabilities();
  }

  async isAvailable(): Promise<boolean> {
    for (const profile of this.registry) {
      if (!profile.researchPool && this.gate.canUse(profile) && await profile.provider.isAvailable()) {
        return true;
      }
    }
    return false;
  }

  /** Get info about the provider that handled the last request */
  getLastUsedProvider(): { providerId: string; modelId: string } | null {
    return this.lastUsedProvider;
  }

  /** Live health dashboard for all registered providers */
  healthDashboard(): Array<{
    id: string;
    tier: string;
    status: 'available' | 'cooling_down' | 'exhausted' | 'unavailable';
    requestsToday: number;
    limitRPD: number;
    tokensToday: number;
    unconfirmedTokensToday: number;
    limitTokensPerDay: number;
    cooldownUntil: string | null;
    lastUsed: string | null;
    consecutiveFailures: number;
  }> {
    return this.registry.map(p => {
      const blocked = this.gate.blocked(p);
      let status: 'available' | 'cooling_down' | 'exhausted' | 'unavailable';
      if (blocked) {
        status = 'unavailable';
      } else if ((p.state.researchProbeAt ?? 0) > Date.now() || (p.researchPool?.modelQuota.state.researchProbeAt ?? 0) > Date.now() || (p.state.cooldownUntil && new Date() < p.state.cooldownUntil)) {
        status = 'cooling_down';
      } else if (!this.gate.canUse(p)) {
        status = 'exhausted';
      } else if (p.state.consecutiveFailures >= 5) {
        status = 'unavailable';
      } else {
        status = 'available';
      }

      return {
        id: `${p.providerId}/${p.modelId}`,
        tier: p.tier,
        status,
        requestsToday: p.state.requestsToday,
        limitRPD: p.limits.rpd,
        tokensToday: p.state.tokensToday,
        unconfirmedTokensToday: p.state.unconfirmedTokensToday ?? 0,
        limitTokensPerDay: p.limits.tokensPerDay,
        cooldownUntil: p.state.cooldownUntil?.toISOString() ?? null,
        lastUsed: (p.researchPool ? p.researchPool.modelQuota.state.lastUsed : p.state.lastUsed)?.toISOString() ?? null,
        consecutiveFailures: p.state.consecutiveFailures,
      };
    });
  }

  /** Full health check for all providers (includes reachability) */
  async healthCheck(): Promise<Array<{ providerId: string; modelId: string; available: boolean }>> {
    return Promise.all(
      this.registry.map(async (p) => ({
        providerId: p.providerId,
        modelId: p.modelId,
        available: this.gate.canUse(p) && (p.researchPool ? Boolean(p.researchPool.modelQuota.state.lastUsed) : await p.provider.isAvailable()),
      }))
    );
  }

  // ─── Private Helpers ───────────────────────────────────────────────────────

  /** Extract the last user message from the messages array */
  private extractUserMessage(messages: Message[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content;
    }
    return '';
  }

  /**
   * Rank providers for a given task type:
   * 1. Filter out unavailable/rate-limited providers
   * 2. Sort by task-specific score (descending)
   * 3. Within same score, prefer free/local over paid
   * 4. For low non-research tasks ('quick', 'general') or when freeOnly is active,
   *    restrict strictly to free/local tiers (no paid fallback).
   */
  private rankProviders(taskType: TaskType, options?: LLMOptions): ProviderProfile[] {
    const available = this.registry.filter(p => !p.researchPool && this.gate.canUse(p));

    // Separate by tier
    const free = available.filter(p => p.tier === 'free' || p.tier === 'local');
    const paid = available.filter(p => p.tier === 'paid');

    // Sort each group by score for this task type
    const sortByScore = (a: ProviderProfile, b: ProviderProfile) =>
      b.scores[taskType] - a.scores[taskType];

    free.sort(sortByScore);
    paid.sort(sortByScore);

    // Enforce free-tier only for low non-research tasks (quick, general)
    // or when freeOnly is explicitly set in options or JARVIS_FREE_ONLY env.
    const isLowNonResearch = taskType === 'quick' || taskType === 'general';
    const forceFreeOnly = Boolean(options?.freeOnly) || process.env.JARVIS_FREE_ONLY === 'true';

    if (isLowNonResearch || forceFreeOnly) {
      return free;
    }

    // Free first, then paid fallbacks
    return [...free, ...paid];
  }
}
