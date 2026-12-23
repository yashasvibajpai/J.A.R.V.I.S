# Context Engineering Plan for J.A.R.V.I.S

> **Status: Implemented (Phases 1–3 complete — commits `fd49bff`, `46b3073`, `6a325b3`, `10d1a06`).**
> Verified by `packages/api/test/context-engineering.test.ts` and `packages/api/test/audit-fixes.test.ts`. In `10d1a06`, `systemPromptMiddleware` was further fixed so `session_compactions` checkpoint `system` messages never suppress the core `systemPrompt`, and the safety-trim fallback in `token-middleware.ts` was made `O(n)`.

Based on Dex Horthy’s AI Engineer talk: [**"No Vibes Allowed: Solving Hard Problems in Complex Codebases"**](https://ai.engineer/talks/rmvDxxNubIg-context-engineering-for-complex-codebases).

---

## Summary of Talk Learnings vs. Current JARVIS Gaps

| Talk Principle | Current JARVIS State | Target State |
| :--- | :--- | :--- |
| **Smart Zone (<40% context)** | Hardcoded `6000`-token cap in [`token-middleware.ts`](../packages/api/src/engine/token-middleware.ts#L14), unaware of model `contextWindow`, `tokensPerMinute` (TPM), or daily token caps. | Model-aware context budgeting (`min(40% window, TPM headroom, preferredInputTokens, per-turn TPD cap)`) across local, small cloud, and large cloud models. |
| **Frequent Intentional Compaction** | `tokenTruncationMiddleware` silently `.shift()`s (drops) oldest messages ([`token-middleware.ts`](../packages/api/src/engine/token-middleware.ts#L34-L42)), losing decisions and causing drift. | Structured compaction checkpoints stored in [`SQLiteSessionStore.ts`](../packages/api/src/stores/SQLiteSessionStore.ts), distilling verified state, decisions, and open threads into a clean handoff. |
| **Hierarchical Context (Hot vs. Cold)** | Every pre-LLM middleware (`calendar`, `profile`, `memory`, `knowledge`, `gbrain`, `webSearch`, `taskRecall`) injects into `system` on every turn ([`index.ts`](../packages/api/src/index.ts#L116-L128)). | Tiered injection: lean always-on core ("hot" personality/profile) + budgeted, intent-gated on-demand context ("cold" RAG/GBrain/tasks). |
| **Subagents as Context Control** | Raw chunks from [`knowledge-middleware.ts`](../packages/api/src/engine/knowledge-middleware.ts) and [`gbrain-middleware.ts`](../packages/api/src/engine/gbrain-middleware.ts) are appended directly to the main system prompt. | Isolated `quick` sub-calls distill noisy search/RAG/GBrain outputs into compact, cited facts before touching the main context. |
| **R.P.I. Workflow (Research → Plan → Implement)** | Already covered for deep investigations by [`DeepResearch.ts`](../packages/api/src/engine/DeepResearch.ts) (Plan → Discover → Evidence → Replan → Verify & Synthesize) with `preferredInputTokens` and selective retrieval. | **Intentionally omitted** as a separate phase; chat/CLI tasks benefit from Phases 1–3 (`/compact` + sub-call distillation) without duplicating Deep Research. |

---

## Supported Model Tiers & Effective Smart-Zone Budgets

From [`provider-registry.ts`](../packages/api/src/engine/provider-registry.ts) and [`NvidiaResearchModels.ts`](../packages/api/src/engine/NvidiaResearchModels.ts), JARVIS routes across models whose **effective** context ceiling is governed by either their context window, rate-limit TPM, or daily token quota:

| Tier | Configured Providers / Models in JARVIS | Raw `contextWindow` | Real Bottleneck | Target Smart-Zone Input Budget |
| :--- | :--- | :--- | :--- | :--- |
| **Local Small-Context** | `ollama-local` (`gemma4:e2B` default) | `8,192` | Small context window (`8k`) | **~3,200 tokens** (`40%` of 8k) |
| **Small / TPM-Constrained Cloud** | `groq` (`qwen/qwen3.8-27b`), `nvidia-nim` (`nemotron-3.5-bolt-e4b`, `nemotron-3.5-lightning-30b-a3b`), `gemma-4-31b-it` / `gemma-4-26b-a4b-it`, `openrouter` (`openrouter/free`), `freeai` (`auto/coding:free`), `ollama-cloud` (`qwen3:32b-cloud`), `cerebras` (`llama3.3-70b`) | `65,536` – `1,000,000` | `groq` `TPM = 8,000`; `gemma-4` `TPM = 15,000`; `bolt-e4b` `preferredInputTokens = 4,000`; `lightning-30b` `preferredInputTokens = 6,000`; `openrouter` `200 RPD` | **~4,000 – 8,000 tokens** (governed by `preferredInputTokens` / `TPM * 0.65`) |
| **Large-Window Free Cloud** | `google` (`gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-3.5-flash`, `gemini-3-flash-preview`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`), `mistral-code` (`codestral-latest`), `nvidia-nim` large models (`nemotron-3.5-super-vl-120b`, `glm-5.3-flash`, `kimi-k3.1-pro`) | `256,000` – `1,000,000` | `google` tiered RPD/TPD (`20 RPD` flagship vs `500 RPD` flash-lite); `nvidia-nim` `24k TPM / 300k TPD`; reasoning degradation past ~40% | **~16,000 – 24,000 tokens** soft cap (prevents burning daily quota while staying inside the smart zone) |
| **Paid Fallback** | `anthropic` (`claude-sonnet-4-20250514`), `openai` (`gpt-4o`) | `128,000` – `200,000` | Cost per token + ~40% reasoning degradation | **~24,000 – 48,000 tokens** soft cap (task-scaled for deep `coding` / `reasoning`) |

**Core Formula:**
```ts
effectiveSmartBudget = Math.min(
  Math.floor(profile.contextWindow * smartZoneRatio), // default 0.40
  profile.preferredInputTokens ?? Infinity,
  profile.limits.tokensPerMinute ? Math.floor(profile.limits.tokensPerMinute * 0.65) : Infinity,
  perTurnDailyCap(profile.limits.tokensPerDay) // e.g., ~5% of TPD for free-tier sustainability
);
```

---

## Phased Implementation Plan

### Phase 1: Context Telemetry & Model-Aware Budgeting (Foundation)

#### 1.1 Promote Smart-Zone & Input Budgets onto `ProviderProfile`
- **Where:** [`SmartRouter.ts`](../packages/api/src/engine/SmartRouter.ts#L145-L165), [`provider-registry.ts`](../packages/api/src/engine/provider-registry.ts), [`NvidiaResearchModels.ts`](../packages/api/src/engine/NvidiaResearchModels.ts).
- **Changes:**
  - Promote `preferredInputTokens` (currently only on `researchPool`) to a first-class optional field on `ProviderProfile`, and add `smartZoneRatio?: number` (default `0.40`).
  - Populate model-specific `preferredInputTokens` for small/TPM-limited cloud profiles (e.g., `groq`: `5000`, `ollama-local`: `3200`, `openrouter` `:free`: `6000`, `google`: `20000`, `mistral-code`: `24000`, `anthropic`/`openai`: `32000`), overridable via env vars.
  - Add a `SmartRouter.getEffectiveBudget(taskType)` helper so the pipeline knows the *exact* target budget of the candidate model **before** truncating or compacting.
- **Viable Benefits:**
  - Eliminates `429` / `413` TPM spikes on `groq` (`8,000` TPM) and `nvidia-nim` (`24,000` TPM) caused by oversized prompts.
  - Prevents `gemini-2.5-flash` (`1M` TPD) from exhausting its entire daily free allowance in a handful of bloated multi-turn chats.
  - Gives small cloud models (`nemotron-3.5-bolt-e4b`, `openrouter/free`, `qwen3:32b-cloud`) and local `gemma4:e2B` prompts sized to their actual reasoning sweet spot instead of a one-size-fits-all `6000`-token cap.

#### 1.2 Per-Section Context Accounting in `PipelineContext`
- **Where:** [`pipeline.ts`](../packages/api/src/engine/pipeline.ts#L9-L32), [`observability.ts`](../packages/api/src/engine/observability.ts), [`jarvis-cli.ts`](../packages/api/src/cli/jarvis-cli.ts), `packages/web`.
- **Changes:**
  - Extend `PipelineContext.metadata` with a `contextBudget` breakdown:
    - `systemCoreChars` (personality + base rules)
    - `injectedCharsByMiddleware` (`calendar`, `profile`, `memory`, `knowledge`, `gbrain`, `webSearch`, `tasks`)
    - `historyChars` & `historyTurns`
    - `totalEstimatedTokens`, `targetModelId`, `effectiveSmartBudget`, `utilizationPct`
  - Log a concise one-line breakdown in `observabilityMiddleware` when `utilizationPct > 25%`, and emit a warning when entering the >40% "dumb zone".
  - Add a `/context` command in [`jarvis-cli.ts`](../packages/api/src/cli/jarvis-cli.ts) (and a lightweight badge/tooltip in `packages/web`) displaying live utilization per section.
- **Viable Benefits:**
  - Makes invisible prompt bloat immediately observable (e.g., catching when `gbrain` or Obsidian RAG consumes 60% of `gemma4:e2B` or `groq` before user history even starts).
  - Enables data-driven tuning of each middleware's injection size without guesswork.

---

### Phase 2: Frequent Intentional Compaction (Replacing Naive Truncation)

#### 2.1 Compaction Checkpoints in `SQLiteSessionStore`
- **Where:** [`SQLiteSessionStore.ts`](../packages/api/src/stores/SQLiteSessionStore.ts).
- **Changes:**
  - Add a `session_compactions` table (`id`, `session_id`, `summary_markdown`, `covered_until_message_id`, `source_tokens_est`, `compacted_tokens_est`, `created_at`).
  - Add `getEffectiveHistory(sessionId)` returning `[latest_compaction_summary (as system/context note)] + messages_after(covered_until_message_id)`.
- **Viable Benefits:**
  - Preserves full raw history in SQLite for auditability while keeping active LLM payloads small and deterministic across restarts and session switches.

#### 2.2 Upgrade `tokenTruncationMiddleware` → `contextCompactionMiddleware`
- **Where:** [`token-middleware.ts`](../packages/api/src/engine/token-middleware.ts), [`index.ts`](../packages/api/src/index.ts#L128), [`jarvis-cli.ts`](../packages/api/src/cli/jarvis-cli.ts#L184).
- **Changes:**
  - Read `effectiveSmartBudget` from `SmartRouter` (falling back to `maxTokens` if router unavailable).
  - **Soft threshold (~35–40% of `effectiveSmartBudget`):** Trigger compaction of the oldest 60–70% of turns (preferring a fast `quick` model like `groq` or `gemini-2.5-flash`) into a structured markdown checkpoint:
    - *Goal / Current Intent*
    - *Verified Facts, File Paths & Symbols*
    - *Decisions & Constraints Agreed*
    - *Open Questions / Next Steps*
  - **Hard safety cap (90% of `contextWindow` / `TPM`):** Retain `.shift()` *only* as an emergency circuit breaker if compaction fails or a single turn is oversized.
- **Viable Benefits:**
  - Replaces silent amnesia (`.shift()` dropping early project constraints) with lossless-intent handoffs, keeping reasoning quality high past turn 20+.
  - Reduces per-turn input tokens by 50–80% in long sessions, directly multiplying effective free-tier RPD/TPD longevity.

#### 2.3 Manual `/compact [focus]` Command & Endpoint
- **Where:** [`jarvis-cli.ts`](../packages/api/src/cli/jarvis-cli.ts), [`index.ts`](../packages/api/src/index.ts), `packages/web`.
- **Changes:**
  - Add `/compact [optional focus]` in CLI and `POST /api/sessions/:id/compact` for the web UI so users can intentionally reset context after finishing a sub-task (e.g., `/compact keep only auth middleware decisions`).
- **Viable Benefits:**
  - Lets users proactively clear stale debugging traces before starting a new feature or bugfix, avoiding sycophantic/hallucinated "dumb zone" responses.

---

### Phase 3: Hierarchical Context & Subagent-Style Retrieval Isolation

#### 3.1 Tiered "Hot vs. Cold" Middleware Budgets & Intent Gating
- **Where:** [`index.ts`](../packages/api/src/index.ts#L116-L128), [`SmartRouter.ts`](../packages/api/src/engine/SmartRouter.ts#L55-L87), [`calendar-middleware.ts`](../packages/api/src/engine/calendar-middleware.ts), [`task-middleware.ts`](../packages/api/src/engine/task-middleware.ts).
- **Changes:**
  - Split pre-LLM context into **Hot** (always-on, compact: core personality + minimal user profile, capped at ~600 tokens) and **Cold** (on-demand: `knowledge`, `gbrain`, `webSearch`, `calendar`, `tasks`, sharing a dynamic cold budget proportional to `effectiveSmartBudget`, e.g., max `25%` of smart budget).
  - Use `classifyTask()` so pure `coding` / `quick` prompts skip `calendar` and unrelated `taskRecall` unless task/schedule keywords are present.
- **Viable Benefits:**
  - Prevents irrelevant personal calendar/task lists from diluting coding/reasoning attention on small local (`gemma4:e2B`) and small cloud (`groq`, `nemotron-3.5-bolt-e4b`) models.
  - Guarantees cold injections can never starve conversation history.

#### 3.2 Isolated Sub-Call Distillation for Noisy Retrieval
- **Where:** [`knowledge-middleware.ts`](../packages/api/src/engine/knowledge-middleware.ts), [`gbrain-middleware.ts`](../packages/api/src/engine/gbrain-middleware.ts), [`web-search-middleware.ts`](../packages/api/src/engine/web-search-middleware.ts).
- **Changes:**
  - When raw RAG chunks, GBrain `think` output, or web search snippets exceed a threshold (e.g., `> 2,000` chars or `> 30%` of the cold budget), run an isolated `quick` sub-call in a clean, single-turn context:
    > *"Extract only the facts, file paths, and verbatim quotes directly relevant to `<userMessage>`. Omit unrelated background. Cite source filenames/URLs."*
  - Inject only the distilled output into the parent `PipelineContext`.
- **Viable Benefits:**
  - Keeps raw HTML/markdown/chunk noise out of the main reasoning context—functioning as a lightweight subagent context barrier.
  - Improves answer precision and citation accuracy on both small and large models while cutting main-turn token usage.

---

## Verification Plan (Mocked Before-and-After Benchmarks & Tests)

All verification uses `tsx --test` (`packages/api/test/*.test.ts`) with deterministic **mocked `LLMProvider`, `MemoryStore`, `VectorStore`, and in-memory `SQLiteSessionStore(':memory:')`**—requiring **zero live LLM API calls**.

### 1. Before-and-After Comparison Harness (`test/context-engineering.test.ts`)
Simulate a realistic **20-turn coding + RAG session** containing:
- Early architectural decisions in turns 1–3 (e.g., *"Use SQLite WAL, never Redis; auth uses JWT RS256"*).
- Large noisy RAG/GBrain/web outputs (~3,500 chars each) in turns 5–12.
- Debugging back-and-forth in turns 13–18.
- A final turn 20 prompt testing whether the model still receives the turn 1–3 constraints.

Run the identical 20-turn trace against **Baseline (current `tokenTruncationMiddleware(6000)` + raw middleware)** vs. **After (Phases 1–3)** across three mocked `ProviderProfile` configurations (`ollama-local` 8k, `groq` 8k TPM, `google` 1M/1M TPD) and assert measurable improvements:

| Metric | Expected Baseline (Before) | Expected Target (After) | Assertion |
| :--- | :--- | :--- | :--- |
| **Turn 1–3 Decision Retention at Turn 20** | **0%** (dropped by `.shift()`) | **100%** (preserved in `session_compactions` summary) | Assert turn-20 `ctx.messages` contains key decision tokens from turns 1–3. |
| **Peak Smart-Zone Utilization (`utilizationPct`)** | **>85–100%** (or overflows 8k TPM) | **≤ 40%** of `effectiveSmartBudget` | Assert `ctx.metadata.contextBudget.utilizationPct <= 40` post-compaction. |
| **Cold-Context Injection Size** | Unbounded (~3,500+ chars raw) | **≤ 25%** of `effectiveSmartBudget` | Assert distilled RAG/GBrain/web block respects per-model cold budget. |
| **Simulated Free-Tier Turn Survival** | Hits `groq` 8k TPM limit early | **0 TPM violations** across 20 turns | Assert `estimatedInputTokens <= profile.limits.tokensPerMinute * 0.65` on every turn. |
| **Total Cumulative Input Tokens (20 turns)** | High (linearly growing until cap) | **≥ 35% reduction** | Assert `afterTotalTokens <= beforeTotalTokens * 0.65`. |

### 2. Phase-Specific Unit Tests
- **Phase 1:** `SmartRouter.getEffectiveBudget()` returns expected budgets for `ollama-local` (8k), `groq` (8k TPM), `nvidia-nim` (`bolt-e4b` `preferredInputTokens: 4000`), `google` (`gemini-2.5-flash`), and `anthropic` (`claude-sonnet-4`).
- **Phase 2:** `SQLiteSessionStore` compaction checkpoint persistence, `getEffectiveHistory()` reconstruction, and `.shift()` emergency fallback when mocked compaction LLM throws.
- **Phase 3:** Intent gating skips `calendar` / `taskRecall` on pure `coding` prompts; mocked `quick` sub-call distills oversized RAG/GBrain outputs.
