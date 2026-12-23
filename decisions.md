# J.A.R.V.I.S — Architectural Decisions Record (decisions.md)

This document tracks all key technical and architectural decisions for the J.A.R.V.I.S platform, capturing context, tradeoffs, implementation details, and forward-looking constraints.

---

## Index of Decisions

- [ADR-001: Monorepo Structure and Adapter Pattern](#adr-001-monorepo-structure-and-adapter-pattern)
- [ADR-002: Deployment Architecture (Vercel + Railway)](#adr-002-deployment-architecture-vercel--railway)
- [ADR-003: Asynchronous Write Path for Memory & Context Extractions](#adr-003-asynchronous-write-path-for-memory--context-extractions)
- [ADR-004: Resilient Schema Validation for LLM JSON/Structured Outputs](#adr-004-resilient-schema-validation-for-llm-jsonstructured-outputs)
- [ADR-005: Streaming Pipeline Parity & Middleware Context Boundaries](#adr-005-streaming-pipeline-parity--middleware-context-boundaries)
- [ADR-006: Free/Local Research Pool & Detached Worker Architecture (Supersedes Remote 940MX Plan)](#adr-006-freelocal-research-pool--detached-worker-architecture-supersedes-remote-940mx-plan)
- [ADR-007: Context Engineering, Smart-Zone Budgeting & Compaction Checkpoints](#adr-007-context-engineering-smart-zone-budgeting--compaction-checkpoints)
- [ADR-008: Persistent GBrain Integration & OpenClaw Removal](#adr-008-persistent-gbrain-integration--openclaw-removal)
- [ADR-009: Approval-Gated Host Tools, Local-First Security & File Containment](#adr-009-approval-gated-host-tools-local-first-security--file-containment)
- [ADR-010: Voice Streaming, macOS Roam Mode & Spec v1 FRIDAY Mailbox](#adr-010-voice-streaming-macos-roam-mode--spec-v1-friday-mailbox)

*(See also topic-specific docs and ADRs in [`docs/`](docs/).)*

---

## ADR-001: Monorepo Structure and Adapter Pattern

- **Status**: Accepted *(Updated 2026-12-23)*
- **Date**: 2026-04-12
- **Context**: The system integrates multiple components: Next.js frontend, Express backend & CLI, native macOS Swift HUD companion, and shared TypeScript contracts. Integrations with LLMs, memory stores, and vector databases must remain swappable without vendor lock-in.
- **Decision**:
  1. Monorepo managed via `pnpm` workspaces (`packages/api`, `packages/web`, `packages/shared`, `packages/config`, `packages/desktop-macos`, `packages/data`). *(Legacy `packages/ai` Python package was removed in `10d1a06`.)*
  2. Adapter pattern: interfaces declared in `@jarvis/shared` (`LLMProvider`, `MemoryStore`, `VectorStore`, `ProfileStore`, `TaskStore`, `ReminderStore`, `CaptureStore`).
- **Consequences**:
  - Enforces decoupled components.
  - Swapping LLM providers or database backends does not alter pipeline code.

---

## ADR-002: Deployment Architecture (Vercel + Railway)

- **Status**: Accepted *(Updated 2026-12-23)*
- **Date**: 2026-04-12
- **Context**: The application runs primarily as a local-first workstation assistant (macOS CLI + web UI + native HUD) while supporting low-cost containerized hosting with persistent SQLite/LanceDB volumes.
- **Decision**:
  1. Frontend deployed to **Vercel** (`packages/web`).
  2. Backend containerized with Docker (`Dockerfile.api`) and deployed to **Railway** with persistent volume mounts for SQLite/LanceDB data (`packages/data/` / `packages/api/data/`).
  3. Local-first security defaults (`10d1a06`): API binds `127.0.0.1` by default (`HOST` env), enforces a strict CORS allowlist (`localhost:3000`, `127.0.0.1:3000`, `ALLOWED_ORIGINS`), validates OAuth `state` nonces, caps JSON (`2mb`) and uploads (`25 MB`), and supports optional `JARVIS_API_TOKEN` bearer auth on `/api/*`.
  4. CI/CD via **GitHub Actions** checking types and builds on push.
- **Consequences**:
  - Zero-CORS via Next.js API route proxies/rewrites.
  - Persistent volume ensures SQLite WAL stores survive container restarts.

---

## ADR-003: Asynchronous Write Path for Memory & Context Extractions

- **Status**: Accepted
- **Date**: 2026-11-17
- **Context**:
  In earlier versions, extraction middlewares (`memoryExtractionMiddleware`, `taskExtractionMiddleware`, `profileExtractionMiddleware`, and `gbrainExtractionMiddleware`) executed synchronously during `pipeline.run()` after the LLM generated its reply. Each extraction entailed secondary LLM prompts (`temperature: 0.1`) and database roundtrips, adding 200–800ms of user-perceived HTTP latency. In long-horizon interactions, memory construction energy and latency dominate the query lifecycle.
- **Decision**:
  Decouple the "Read Path" (synchronous query & context enrichment) from the "Write Path" (background memory extraction and storage).
  1. All extraction middlewares execute asynchronously via Node.js `setImmediate()`.
  2. The primary HTTP response (`POST /api/chat`) and SSE stream (`POST /api/chat/stream`) flush immediately after the assistant response is finalized.
  3. Background extraction logs use the `[*:bg]` namespace (e.g., `[memory:bg]`, `[profile:bg]`, `[task:bg]`).
  4. Any extraction failure is logged as a non-fatal warning and never interrupts the user conversation.
- **Consequences**:
  - **Latency Improvement**: Chat roundtrip latency reduced by 40–70% on extraction turns.
  - **Eventual Consistency**: Stored facts and profile updates are reflected in the subsequent turn rather than the immediate response metadata.
  - **Metadata Semantics**: `ctx.metadata` reports scheduling flags (`memoriesExtractionScheduled: true`) rather than synchronous mutation counts.

---

## ADR-004: Resilient Schema Validation for LLM JSON/Structured Outputs

- **Status**: Accepted
- **Date**: 2026-11-17
- **Context**:
  Small, local, or quantised LLMs (e.g., DeepSeek R1 7B, Gemma 2B, Llama 3 8B) frequently output imperfect structured formats—including markdown fences, conversational prefix/suffix prose, trailing commas, or unexpected types. Relying on raw `JSON.parse` or naive regexes leads to silent parser failures or store corruption. Furthermore, in restricted or air-gapped sandboxes, external npm packages like Zod may encounter registry/auth blocks.
- **Decision**:
  Implement a lightweight, zero-dependency schema validation utility in `packages/api/src/engine/llm-output.ts`.
  1. **Markdown & Prose Stripping**: Removes ` ```json ` fences and uses balanced brace counting to isolate valid `{...}` blocks.
  2. **Lenient Trailing-Comma Repair**: Strips trailing commas preceding closing `}` or `]`.
  3. **Runtime Schema Guards**:
     - `parseProfileOutput(raw)`: Validates `preferredName`, typed `context` records (role, location, timezone, interests, goals), and string-coerced `preferences`.
     - `parseTaskOutput(raw)`: Validates line syntax `[action_type] content`, checking against valid types (`task_create`, `task_complete`, `reminder_create`, `capture`) with 3–500 char sanity bounds.
     - `parseMemoryOutput(raw)`: Validates line syntax `[category] content`, checking against 6 canonical categories (`fact`, `preference`, `event`, `goal`, `relationship`, `context`) with 5–1000 char bounds.
  4. **Fail-Safe Fallbacks**: Any malformed payload is silently ignored or logged without crashing or throwing errors.
- **Consequences**:
  - Complete immunity against database corruption when switching to low-parameter or aggressive-quantization models.
  - Zero external npm dependency footprint.

---

## ADR-005: Streaming Pipeline Parity & Middleware Context Boundaries

- **Status**: Accepted
- **Date**: 2026-11-17
- **Context**:
  The streaming endpoint (`POST /api/chat/stream`) previously bypassed the entire middleware pipeline, performing raw string concatenation with only the system prompt and history. As a result, streamed responses lacked memory recall, profile preferences, Google Calendar schedules, Obsidian RAG context, and task awareness. Furthermore, streamed turns never extracted memories.
- **Decision**:
  Introduce a deterministic boundary into `Pipeline` (`packages/api/src/engine/pipeline.ts`) that splits pre-inference enrichment from post-inference actions:
  1. **Boundary Marker**: `pipeline.markLlmBoundary()` marks the split point immediately before `llmCallMiddleware`.
  2. **`pipeline.buildContext(userMessage, history)`**: Executes pre-LLM middleware (Observability → SystemPrompt → GroundTruth → ToolCatalogue → FilePrompt → Calendar → Profile → MemoryRecall → KnowledgeRAG → GBrain → WebSearch → TaskRecall → ContextCompaction), returning an enriched `PipelineContext`.
  3. **Streaming Execution**: `chain.stream(ctx.messages)` streams tokens via SSE chunks to the client with disconnect detection (`req.on('close')`).
  4. **`pipeline.runPostLlm(ctx)`**: Synchronous interactive actions (`friday_send`, `tool_call`, `file_write`, `pdf_create`) execute before the SSE `done` event and session persistence so receipts/results reach the UI; passive extractors (`memory`, `profile`, `task`, `gbrain`) remain fire-and-forget via `setImmediate()`.
  5. **Compaction Safety (`10d1a06`)**: `systemPromptMiddleware` keeps the core persona system prompt pinned alongside `session_compactions` checkpoint `system` messages.
- **Consequences**:
  - Full feature parity between `/api/chat` and `/api/chat/stream`.
  - SSE clients now receive memories, user profile adaptation, and Obsidian knowledge in real-time.
  - Background extraction runs for streaming sessions without blocking the network connection.

---

## ADR-006: Free/Local Research Pool & Detached Worker Architecture (Supersedes Remote 940MX Plan)

- **Status**: Accepted (Implemented `8197546`, `3c2d46c`, `e7b7459`; live rubric eval ongoing)
- **Date**: 2026-11-23 *(Updated 2026-12-23)*
- **Context**:
  An earlier design (`2026-11-17`) proposed routing deep research over Tailscale to a Lenovo Ubuntu 940MX node (`RemoteResearchNodeAdapter.ts` / `BriefingCompiler`). Instead, JARVIS standardized on a zero-cost multi-provider free cloud pool combined with local detached background execution.
- **Decision**:
  1. **Typed Free Research Pool**: `NvidiaResearchModels.ts` + tiered Google AI Studio / Groq / Cerebras / Mistral / OpenRouter / FreeAI routes under strict `SmartRouter.ts` quota reservations (`SQLiteProviderQuota`, reconciling reservations cleanly on failure in `10d1a06`).
  2. **Detached Worker (`--research-worker`)**: `ResearchEngine.ts` + `DeepResearch.ts` run in a separate local worker process coordinated via a SQLite lease (`SQLiteResearchStore.ts`), surviving REPL exit.
  3. **Original-Document Grounding & Exports**: `ResearchSourceReader.ts` enforces public-IP SSRF checks, streams HTML/PDFs (with `pdftotext` + PDFKit fallback and GitHub blob→raw PDF URL normalization), and `ResearchWorkspace.ts` maintains revisioned documents exportable to Markdown, PDF (`PdfService`), and research bundles.

---

## ADR-007: Context Engineering, Smart-Zone Budgeting & Compaction Checkpoints

- **Status**: Accepted & Implemented (`fd49bff`, `10d1a06`)
- **Date**: 2026-12-02 *(Updated 2026-12-23)*
- **Decision**:
  1. **Smart-Zone Budgeting**: `SmartRouter.getEffectiveBudget()` bounds input size per model using `min(40% contextWindow, preferredInputTokens, 65% TPM, daily quota share)`.
  2. **Intentional Compaction**: Replaced blind history `.shift()` drops with `session_compactions` checkpoints in `SQLiteSessionStore.ts` + `contextCompactionMiddleware` (`/compact` CLI & API) and an `O(n)` emergency safety trim.
  3. **Cold-Context Distillation**: `distillColdContext()` (`context-distill.ts`) summarizes oversized RAG/GBrain/web search outputs via isolated `quick` sub-calls, while `calendar`/`taskRecall`/`webSearch` are intent-gated. *(See [`docs/context-engineering-plan.md`](docs/context-engineering-plan.md).)*

---

## ADR-008: Persistent GBrain Integration & OpenClaw Removal

- **Status**: Accepted & Implemented (`2aa8760`, `bb0198c`, `dc93b09`, `e7b7459`, `10d1a06`)
- **Date**: 2026-12-16
- **Decision**:
  1. **Persistent GBrain Service**: Replaced per-turn `gbrain think` blocking calls with `gbrain query --json` + `GBrainService.ts` persistent MCP stdio warm-up (CLI fallback), `setImmediate()` selective capture, `MEMORY_VERBS v1` (`remember`) mirroring, and `/brain` CLI commands. *(See [`docs/gbrain-integration-plan.md`](docs/gbrain-integration-plan.md).)*
  2. **OpenClaw & Dead Code Removal**: Removed OpenClaw gateway integrations, legacy `failover.ts`, and unused Python `packages/ai/` to eliminate silent background calls and env variable conflicts with GBrain.

---

## ADR-009: Approval-Gated Host Tools, Local-First Security & File Containment

- **Status**: Accepted & Implemented (`29c642f`, `10d1a06`)
- **Date**: 2026-12-16
- **Decision**:
  1. **Executable Host Tools**: Added `ToolExecutor.ts` (`fs_read`, `fs_list`, `git_action`, `shell_exec`) guarded by `ApprovalGate.ts` (read auto-allow vs single-use action-bound grants, flag-level escalation for `git branch -D`, `find -fprint`, `node -e`, and grant TTL pruning).
  2. **Path & Symlink Safety**: `FileService.ts` restricts read/write/list/Obsidian operations to allowed roots and delegates `.pdf` writes; `ToolExecutor.ts` resolves workspace symlinks via `realpathSync`, caps non-PDF reads at 10 MB, and slices output by UTF-8 bytes.
  3. **Store & Queue Reliability**: `SQLiteJobQueue.ts` + `JobRunner.ts` use `busy_timeout`, `.immediate()` write transactions, tick re-entrancy guards, and `recoverStaleRunning()`; `SQLiteSessionStore.ts` enables `PRAGMA foreign_keys = ON`.

---

## ADR-010: Voice Streaming, macOS Roam Mode & Spec v1 FRIDAY Mailbox

- **Status**: Accepted & Implemented (`bf2d4ca`, `70c5247`, `a8ada8a`, `ba193fb`, `6a325b3`, `e7b7459`)
- **Date**: 2026-12-16
- **Decision**:
  1. **CLI Voice Mode**: `VoiceboxClient.ts` + `SpeechTextProcessor.ts` + `CliAudioPlayer.ts` + `CliVoiceSession.ts` provide low-latency LuxTTS chunked playback (`afplay`), barge-in skip, and `/mic` 16 kHz recording.
  2. **macOS Roam Mode**: `RoamEngine.ts` + `RoamDesktopClient.ts` + `packages/desktop-macos` (`JarvisRoam`) overlay screen-aware annotations with `cloud vision: OFF` privacy by default.
  3. **FRIDAY Mailbox Spec v1**: Git-backed async peer channel (`FridayMailboxService.ts`) with cross-process SQLite leases (`MailboxState.ts`), threaded assignment tracking (`MailboxAssignments.ts`), bounded Markdown/PDF/test checks (`MailboxChecks.ts`), and CLI + Telegram `BossQuestionQueue.ts`. *(See [`docs/mailbox-audit.md`](docs/mailbox-audit.md).)*
