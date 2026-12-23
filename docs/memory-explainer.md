# J.A.R.V.I.S. Memory Architecture

The JARVIS project implements a multi-tiered memory architecture combining bounded session history, persistent fact extraction, vector RAG over local Markdown notes, and an optional external GBrain entity graph.

## 1. Short-Term Memory & Compaction Checkpoints
**Implementation**: Pipeline Context & Token Compaction (`packages/api/src/engine/pipeline.ts`, `packages/api/src/engine/token-middleware.ts`, `packages/api/src/stores/SQLiteSessionStore.ts`)

Short-term memory manages the active conversation while keeping token usage inside each model's **Smart-Zone (<40% effective context budget)**:
- `PipelineContext` carries the active `userMessage`, session history, and per-section `contextBudget` accounting (`observability.ts`).
- When conversations grow beyond the target budget (or on manual `/compact` / `POST /api/sessions/:id/compact`), `contextCompactionMiddleware` summarizes older turns into a durable `session_compactions` checkpoint in `SQLiteSessionStore` (`getEffectiveHistory()`), preserving key decisions while keeping raw history intact in SQLite.
- `systemPromptMiddleware` ensures the core persona prompt stays pinned alongside compaction checkpoints, and a linear safety-trim fallback protects against oversized turns.

## 2. Long-Term Memory (Personalization, Facts & Entity Graph)
**Implementation**: Memory Middleware, SQLite FTS5 & GBrain (`packages/api/src/engine/memory-middleware.ts`, `packages/api/src/stores/SQLiteMemoryStore.ts`, `packages/api/src/services/GBrainService.ts`)

Long-term memory persists user facts and preferences across sessions:
- **Extraction (`memoryExtractionMiddleware`)**: Runs asynchronously via `setImmediate()` after each turn, using validated parsing (`llm-output.ts`) to extract `fact`, `preference`, `event`, `goal`, `relationship`, or `context` entries.
- **Storage & Deduplication**: Facts are deduplicated (Jaccard similarity) and saved in `SQLiteMemoryStore` (backed by SQLite + FTS5 full-text search). When `GBRAIN_ENABLED=true`, extracted facts are also mirrored into GBrain via `MEMORY_VERBS v1` (`remember`).
- **Recall (`memoryRecallMiddleware`)**: Searches `SQLiteMemoryStore` before each LLM call and injects relevant past facts into context.

## 3. External / Knowledge Memory (Obsidian RAG & GBrain)
**Implementation**: `ObsidianCrawler` + `LanceVectorStore` + `GBrainService` (`packages/api/src/services/ObsidianCrawler.ts`, `packages/api/src/stores/LanceVectorStore.ts`, `packages/api/src/engine/knowledge-middleware.ts`, `packages/api/src/engine/gbrain-middleware.ts`, `packages/api/src/engine/context-distill.ts`)

Knowledge memory connects JARVIS to your local notes and past research:
- **Obsidian Crawler & `LanceVectorStore`**: Walks `OBSIDIAN_VAULT_PATH`, hashes changed files via `SQLiteSyncStore`, chunks Markdown, generates embeddings via `SmartRouter`, and stores vectors in LanceDB (`LanceVectorStore`, with serialized `init()` and escaped filter predicates).
- **Relevance Gating & Distillation**: `knowledgeMiddleware` filters vector hits by distance threshold (`<= 0.6`) and shields real-time external queries from stale vault matches. When `GBRAIN_ENABLED=true`, `gbrainMiddleware` queries `GBrainService` (warmed persistent MCP stdio client with CLI fallback) and distills large outputs through `distillColdContext()` so raw chunks do not bloat the main prompt.
- **Scoped File & PDF Access**: `FileService` (`~/Downloads` + `OBSIDIAN_VAULT_PATH`) and `ResearchSourceReader` / `MailboxChecks` read Markdown and extract text from PDFs (`pdftotext` with PDFKit fallback) under strict path containment.
