# GBrain Self-Hosted Integration & Upgrade Plan for J.A.R.V.I.S

> **Status Update (23 December 2026 — commits `bb0198c`, `dc93b09`, `f840fae`, `e7b7459`):**
> **Phase 1 and Core Phase 2 are implemented and tested (`packages/api/test/gbrain.test.ts`).** Legacy OpenClaw environment references that previously conflicted with `gbrain` subprocess calls were removed in `e7b7459`. Remaining items are external DB/service ops (Postgres migration, `gbrain watch`, HTTP MCP server, and a Web UI Brain drawer).

Based on [`garrytan/gbrain#self-hosted`](https://github.com/garrytan/gbrain#self-hosted) (v0.60+ architecture: PGLite/Postgres + `pgvector`, MCP `gbrain serve`, `gbrain autopilot`, `MEMORY_VERBS v1`, and `gbrain watch`).

---

## Implementation Status Matrix

| Work Item | Status | Current Implementation |
| :--- | :--- | :--- |
| Pre-LLM `gbrain query --json` + banner strip | **Done** (`bb0198c`) | `gbrain-middleware.ts` + `formatGBrainToolResult()` (`GBrainService.ts`) + `distillColdContext()` + real-time query shielding (`f840fae`) |
| Non-blocking selective capture | **Done** (`bb0198c`) | `gbrainExtractionMiddleware` runs in `setImmediate()` gated by `shouldCaptureToGBrain()` |
| Real GBrain health checks | **Done** (`bb0198c`) | `doctor.ts` runs `gbrain engine status --json` |
| Persistent MCP client w/ warm-up & CLI fallback | **Done** (`bb0198c`, `dc93b09`) | `GBrainService.ts` warms up `gbrain serve` MCP stdio in background; falls back cleanly to CLI until ready |
| `MEMORY_VERBS v1` fact mirroring | **Done** (`bb0198c`) | `memory-middleware.ts` mirrors extracted facts via `GBrainService.remember()` |
| Research ↔ GBrain loop + `/brain` CLI | **Done** (`bb0198c`) | `ResearchEngine.ts` captures structured `research/<slug>` briefings; `jarvis-cli.ts` exposes `/brain` |
| Clean `.env` / remove OpenClaw env noise | **Done** (`e7b7459`) | OpenClaw references stripped from workspace & config |
| Host Postgres migration / `gbrain sync` Obsidian | **Pending (Ops)** | Optional host migration (`gbrain migrate --to postgres`, `gbrain autopilot --install`) |
| `gbrain watch --json`, Web UI drawer, `--http` MCP | **Pending (Phase 3)** | Planned future enhancements |

---

## Current Baseline (Observed)
- `GBRAIN_ENABLED=true` in `packages/api/.env`, `gbrain` running on `pglite` (`~/.gbrain/brain.pglite`).
- `gbrain stats` showed **42 pages / 81 chunks / only 3 embedded** (96% unembedded, `0` links, `0` timeline entries).
- [`gbrain-middleware.ts`](../packages/api/src/engine/gbrain-middleware.ts) spawns `gbrain think` per turn (`8000ms` timeout, raw stdout without `--json`).
- [`gbrain-extraction-middleware.ts`](../packages/api/src/engine/gbrain-extraction-middleware.ts) awaits `gbrain capture --stdin` synchronously (blocking `/api/chat` responses) and dumps every turn `>= 5` chars into `inbox/`.
- [`doctor.ts`](../packages/api/src/cli/doctor.ts#L189-L202) only checks `existsSync(dataDir)` rather than `gbrain` CLI/DB health.

---

## Immediate Action Items (Self-Hosted GBrain Setup)

1. **Upgrade & Diagnose GBrain**
   ```bash
   gbrain upgrade
   gbrain doctor --json
   ```
2. **Enable Embeddings & Backfill Existing Research Briefings**
   - Configure an embedding provider and embed the 78 unembedded chunks so hybrid search actually works:
   ```bash
   gbrain embeddings enable --embedding-model <provider:model>
   gbrain embed --all
   ```
3. **Graduate from PGLite to Self-Hosted Postgres + `pgvector` (Recommended)**
   - PGLite holds a single-writer lock (`pglite_lock`), which causes contention when JARVIS spawns `capture`/`query` concurrently or runs `autopilot`.
   - Migrating to local/Docker Postgres (`gbrain migrate --to postgres`) unlocks:
     - Concurrent reads/writes across JARVIS API, CLI, Deep Research, and IDE agents.
     - `gbrain serve --cli-socket` (sub-10ms local queries without Bun/DB cold-start).
     - `gbrain autopilot --install` (automatic lint, backlinks, sync, and embedding refresh).

---

## Phase 1: Fix Current JARVIS ↔ GBrain Integration Faults

1. **Switch Pre-LLM Retrieval from `gbrain think` → `gbrain query --json`**
   - **Where:** [`gbrain-middleware.ts`](../packages/api/src/engine/gbrain-middleware.ts)
   - **Change:** Run `gbrain query "<userMessage>" --limit 5 --detail low --token-budget 1500 --json` instead of `gbrain think`. Parse JSON safely (stripping any leading CLI notices like `JUST_UPGRADED ...`), then pass through `distillColdContext()`.
   - **Benefit:** Eliminates extra LLM round-trips and `ANTHROPIC_API_KEY` dependency on the hot chat path; prevents raw CLI banners from leaking into system prompts.

2. **Make `gbrainExtractionMiddleware` Non-Blocking & Selective**
   - **Where:** [`gbrain-extraction-middleware.ts`](../packages/api/src/engine/gbrain-extraction-middleware.ts)
   - **Change:** Wrap `runGBrainCapture()` in `setImmediate(...)` (matching `memoryExtractionMiddleware` and `taskExtractionMiddleware`) and skip trivial/non-substantive turns so `inbox/` isn't flooded with chat noise.
   - **Benefit:** Zero latency impact on `/api/chat`; cleaner signal-to-noise ratio in GBrain.

3. **Real Health Checks in `gbrainDoctor()`**
   - **Where:** [`doctor.ts`](../packages/api/src/cli/doctor.ts#L189-L202)
   - **Change:** Verify `gbrain` is on `PATH` and run `gbrain engine status --json` (reporting engine type, lock status, and unembedded chunk warnings).

---

## Phase 2: Deeper Utilization (Persistent Service + Structured Memory)

1. **Create `GBrainService` (`gbrain serve` MCP / `--cli-socket` Client)**
   - **Where:** New `packages/api/src/services/GBrainService.ts`
   - **Change:** Replace per-turn `spawn('gbrain', ...)` calls with a persistent MCP stdio/HTTP or Unix socket client (`gbrain serve --cli-socket` on Postgres).
   - **Benefit:** Eliminates subprocess cold-start latency (~300–800ms/turn) and PGLite lock collisions.

2. **Use `MEMORY_VERBS v1` (`remember` / `recall` / `forget`) for Atomic Facts**
   - **Where:** [`memory-middleware.ts`](../packages/api/src/engine/memory-middleware.ts), `GBrainService.ts`
   - **Change:** Mirror extracted facts (`memoryExtractionMiddleware`) into GBrain via `gbrain remember "<fact>" --entity <slug> --provenance jarvis-chat --content-origin inferred` (and `forget` when superseded), instead of dumping raw transcripts into `inbox/`.
   - **Benefit:** Builds a typed entity graph (`[[wikilinks]]`, facts, provenance) instead of flat chat logs.

3. **Optional Unified Obsidian Sync via `gbrain sync` + `autopilot`**
   - **Where:** [`ObsidianCrawler.ts`](../packages/api/src/services/ObsidianCrawler.ts), [`knowledge-middleware.ts`](../packages/api/src/engine/knowledge-middleware.ts)
   - **Change:** Allow delegating Obsidian vault indexing to `gbrain sync --repo <OBSIDIAN_VAULT_PATH>` + `gbrain autopilot`, so JARVIS queries one unified hybrid-search graph with backlinks and frontmatter filtering.

---

## Phase 3: New Features for JARVIS Using Latest GBrain

1. **Proactive Push-Based Context (`gbrain watch --json`)**
   - Stream conversation turns into a persistent `gbrain watch --json` session so GBrain automatically volunteers relevant pages/entities as the conversation shifts—complementing reactive `query` calls.

2. **Deep Research ↔ GBrain Memory Loop**
   - **Before `/research <topic>`:** Query GBrain (`query` + `recall`) for existing briefings, claims, and sources so new missions build on prior research instead of starting from scratch.
   - **After publishing ([`ResearchEngine.ts`](../packages/api/src/engine/ResearchEngine.ts#L658-L671)):** Capture briefings with structured slugs and types (`--slug research/<topic-slug> --type research`) and link key entities (`gbrain link`) instead of anonymous `inbox/` notes.

3. **CLI & Web UI Brain Explorer (`/brain <query|entity>`)**
   - Add `/brain <query>` and `/brain recall <entity>` to [`jarvis-cli.ts`](../packages/api/src/cli/jarvis-cli.ts) and a lightweight Brain panel/drawer in `packages/web` to inspect stored facts, entities, and research briefings.

4. **Shared Cross-Agent Brain (`gbrain serve --http`)**
   - Run GBrain's self-hosted HTTP MCP server (`gbrain serve --http --port 3131`) so JARVIS (Web/CLI/Telegram) and coding agents (Claude Code, Cursor, Codex, Antigravity) share one persistent memory graph—decisions made in your IDE are immediately available in JARVIS, and vice versa.
