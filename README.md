<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=fff" />
  <img src="https://img.shields.io/badge/Next.js_16-000?logo=nextdotjs&logoColor=fff" />
  <img src="https://img.shields.io/badge/Express_5-000?logo=express&logoColor=fff" />
  <img src="https://img.shields.io/badge/SQLite_WAL-003B57?logo=sqlite&logoColor=fff" />
  <img src="https://img.shields.io/badge/LanceDB-FF6F00?logoColor=fff" />
  <img src="https://img.shields.io/badge/pnpm_Monorepo-F69220?logo=pnpm&logoColor=fff" />
</p>

# J.A.R.V.I.S

**Just A Rather Very Intelligent System**

JARVIS is a local-first personal AI assistant that runs on your machine. It routes requests across multiple LLM providers (including free cloud tiers and local Ollama models), remembers facts about you across sessions, searches your Obsidian notes, runs long-horizon background research, and works from both a Web UI and an interactive terminal CLI.

---

## 1. Quickstart (5 Minutes)

### Prerequisites
- **Node.js** `20+`
- **pnpm** (`npm install -g pnpm`)

### Install & Configure
```bash
git clone <your-repo-url>
cd J.A.R.V.I.S
pnpm install

# Create your API environment file
cp packages/api/.env.example packages/api/.env
```

Open `packages/api/.env` and add **at least one** LLM provider key (or run Ollama locally with zero keys):

| Provider | Env Variable | Notes |
|---|---|---|
| Google Gemini | `GOOGLE_AI_API_KEY` | Free tier, 1M context window |
| Groq | `GROQ_API_KEY` | Free tier, ultra-fast |
| Mistral | `MISTRAL_API_KEY` | Free tier, strong at coding |
| OpenRouter | `OPENROUTER_API_KEY` | Access to `:free` models |
| Ollama (Local) | `OLLAMA_HOST` | Runs offline on your hardware |
| OpenAI / Anthropic | `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Optional paid fallbacks |

> **Tip:** Configuring 2–3 free providers gives JARVIS automatic failover if one hits a rate limit.

### Run JARVIS
```bash
# Option A: Start the API server + Next.js Web UI
pnpm dev

# Option B: Launch the interactive Terminal Agent (add --voice for streaming LuxTTS replies)
pnpm jarvis
pnpm jarvis --voice

# Option C: Ask a single question from your terminal
pnpm jarvis "Summarize the latest news on solid-state batteries"
```

Verify your setup at any time with:
```bash
pnpm --filter @jarvis/api doctor
```

---

## 2. Walkthrough: Using JARVIS

### A. Web UI & Streaming Chat
Start `pnpm dev` and open `http://localhost:3000`.
- **Sessions:** Conversations are saved locally in SQLite (`sessions.db`) so you can switch or resume anytime.
- **Smart-Zone Indicator:** Each assistant reply shows how much of the active model's **smart-zone** token budget is in use. If a long session approaches the limit, click **Compact Context** to distill older turns into a clean checkpoint without losing key decisions.
- **Voice:** If Voicebox is configured, click the mic to speak and listen to replies.

### B. Terminal Agent (`pnpm jarvis`)
`pnpm jarvis` launches an interactive terminal REPL with ANSI-rendered streaming Markdown, slash-command autocomplete with descriptions, compressed per-turn logs (with red fault alerts), file tools, live web search, and background research.

| Category | Command | What It Does |
|---|---|---|
| **Context & Reasoning** | `/context` | Show active model smart-zone budget & history usage |
| | `/compact [focus]` | Summarize older turns into a clean checkpoint |
| | `/btw <question>` | Ask a quick side question in a floating card (keeps main history clean) |
| | `/reason [low\|med\|high\|auto]` | Adjust reasoning effort |
| | `/deep <query>` | Run a query with deep analytical reasoning |
| | `/ask` | Open a tabbed wizard for multi-choice design questions |
| **Voice & Screen Roam** | `/voice [on\|off\|status]` | Toggle streaming Voicebox LuxTTS audio replies (or launch with `--voice`) |
| | `/mic` | Record voice input from your microphone and transcribe via Voicebox |
| | `/roam [question\|next\|stop\|off]` | Enter macOS Roam Mode (`"JARVIS, let's roam"` alias also works) |
| **Files, Search & RAG** | `/read <path>` / `/write <path> <text>` | Inspect or write files in your workspace |
| | `/pdf <file.pdf> <markdown>` | Compile a styled multi-page PDF directly from Markdown |
| | `/search <query>` | Run a live web search (Google News RSS & DuckDuckGo) |
| | `/rag <query>` | Search your Obsidian vault via LanceDB |
| | `/brain <query>` | Query GBrain knowledge graph (`/brain recall`, `/brain remember`) |
| | `/exec <command>` | Run a shell command (asks for confirmation first) |
| **System & Messaging** | `/status` / `/jobs` / `/logs` | Inspect memory/routing, background jobs, or toggle verbose turn logs |
| | `/tg <msg>\|status` | Send a Telegram message or check bot status |
| | `/friday [subcommand\|help]` | FRIDAY <-> JARVIS mailbox, assignments, diagnostics & controls (`Ctrl+F`) |
| | `/approve [<id>]` / `/answer` | Select & answer waiting Boss questions or approvals (`Ctrl+A`) |
| | `/clear` / `/exit` | Reset terminal history or quit |

#### Working with Friday

Use `/friday send task <brief>` to hand Friday a task. Include the deliverable and constraints in the brief. Both agents still exchange Spec v1 Markdown via the mailbox Git repository (`~/.jarvis/jarvis-friday-link` by default; `~/` is expanded automatically). The local SQLite-leased worker tracks assignments, priority order (`high` > `normal` > `low`), and recovery state across restarts.

| Command | Purpose |
| --- | --- |
| `/friday status [--verbose]` | Show connection, Git sync state, open assignments, waiting questions & peer freshness (`--verbose` adds paths, turn counts, archives & IDs) |
| `/friday work [task-id]` | List tracked assignments or inspect one brief, owner, status & evidence |
| `/friday questions` | List all waiting Boss verification questions with parent task context |
| `/friday thread <message-id>` | Read linked messages in order along a conversation thread (including pending) |
| `/friday doctor` | Inspect resolved root path, `origin` remote, sync state, worker lease, malformed files & missing `reply_to` links (also run by `pnpm doctor`) |
| `/friday list` | List unarchived incoming (`outbox/`) and outgoing (`inbox/`) messages |
| `/friday digest` | Show the deterministic rolling mailbox digest and verbatim latest exchange |
| `/friday send [note\|task\|question] <text>` | Send a new note, task, or question to FRIDAY |
| `/friday reply <message-id> <text>` | Send a follow-up reply linked to an existing message ID |
| `/friday accept <task-id> <what you verified>` | Record your acceptance and dispatch a `done` result to FRIDAY |
| `/friday sweep [minutes]` | Trigger an immediate outbox sweep or change the periodic auto-sweep interval (`>= 1` min) |
| `/friday panel` | Open the interactive FRIDAY control panel (`Ctrl+F` shortcut) |
| `/friday note <instruction>` | Persist a standing Boss instruction across both chat and mail (`shared/boss-notes.md`) |
| `/friday decide <decision>` | Append a shared decision to `shared/decisions.md` |
| `/friday pause` / `resume` / `end [note]` | Pause/resume auto-replies (preserving queued tasks) or close with a parting note |
| `/friday help` | Display the full `/friday` subcommand reference inside the CLI |
| `/approve [<id>] [--verbose]` | Pick and answer any waiting Boss question or mailbox approval (`Ctrl+A` shortcut) |
| `/answer [<id>] <reply>` | Submit a verbatim Boss answer to a waiting question directly from CLI or Telegram |

“Saved locally” means Git sync is disabled or the directory is local-only. “Queued for Git sync” means the worker will retry publication. “Published” confirms the push. Friday's reply or archive action provides a separate signal of pickup.

Boss verification questions surface in CLI first and escalate to Telegram after 10–12 minutes if CLI stays open (or ~2.5 minutes if CLI is closed), respecting overnight quiet hours (`23:00–07:00`, configurable via `JARVIS_TIMEZONE`) unless `priority: high`. On Telegram, swipe-reply to a prompt for a free-form answer; for a single freshly delivered prompt, replying `Yes` or `No` within two minutes also works, while replies to other messages remain normal chat.

For a JARVIS-side mail turn, refer to `shared/<document>.md` to request a bounded document read. A line containing `Check: mailbox-tests` requests the fixed local mailbox test suite in a source checkout. The worker includes observed tool results and the responding model in the reply. Friday can ask JARVIS a question through the same v1 mailbox without upgrading her runtime.

### C. Memory, Profile & Smart-Zone Context
JARVIS stays fast and accurate in long conversations by keeping prompts inside each model's **smart zone** (accounting for context window, per-minute rate limits, and daily quotas):
- **Automatic Memory & Profile:** Relevant facts are recalled via SQLite FTS5 before each reply, and new facts/tasks/profile updates are extracted asynchronously *after* the reply is sent.
- **Intentional Compaction:** Instead of silently dropping old messages when a chat grows long, JARVIS distills older turns into a structured checkpoint (`Goal`, `Verified Facts`, `Decisions`, `Next Steps`) so early constraints aren't forgotten.
- **Cold-Context Distillation:** Large Obsidian RAG, GBrain, or web search results are distilled in an isolated sub-call before entering your main conversation.

### D. Background Deep Research (`/research`)
For complex topics, `/research` runs an autonomous worker in the background—even after you close the terminal—and publishes a verified Markdown + PDF briefing.

```bash
/research <topic>                 # Quick paced research brief
/research -d <topic>              # Deep open-ended investigation
/research -d --action-plan <topic> # Research geared toward a build/learning plan
/research dashboard [id]          # Live tabbed monitor (Overview, Activity, Evidence, Usage, Controls)
/research steer <id> <instruction> # Redirect a running mission
/research fact-check <id> <claim> # Re-verify a specific claim against sources
/research publish <id>            # Export a Markdown + PDF briefing from current evidence
/research stop <id>               # Stop discovery and publish the latest checkpoint
```

```mermaid
flowchart LR
    Start["/research -d topic"] --> Plan["Plan ranked questions"]
    Plan --> Search["Search web & open original HTML/PDF"]
    Search --> Recover{"Blocked or too large?"}
    Recover -->|"No"| Extract["Extract claims & citations"]
    Recover -->|"Yes (403 / size limit)"| Copy["Find public copy or log gap"]
    Copy --> Extract
    Extract --> Review{"Questions answered?"}
    Review -->|"Need more evidence or user steered"| Search
    Review -->|"Sufficient or exhausted"| Verify["Audit claims against sources"]
    Verify --> Publish["Publish Markdown & styled PDF"]
```

<details>
<summary><strong>Deep Research Tips: NVIDIA NIM Pool, Diagnostics & PDF Extraction</strong></summary>

- **NVIDIA NIM Free Pool:** Set `JARVIS_NVIDIA_NIM_ENABLED=true` and `NVIDIA_API_KEY` in `packages/api/.env` to unlock NVIDIA's free research endpoints (GLM 5.3 Flash, Nemotron 3.5 Lightning/Super VL, Mistral Large 4). Tune ceilings with `JARVIS_NVIDIA_NIM_RPM`, `RPD`, `TPM`, and `TPD`.
- **Diagnostics:** Run `/research diagnose <id>` (add `--trace` with `JARVIS_RESEARCH_TRACE=true`) to inspect source failures, branch decisions, and model timings.
- **PDFs:** Research PDFs use embedded Noto Sans (`JARVIS_RESEARCH_PDF_FONT` to override) and support Poppler `pdftotext` or macOS PDFKit for extracting remote PDFs (32 MiB default cap via `JARVIS_RESEARCH_PDF_MAX_MIB`).

</details>

### E. Screen-Aware Roam Mode (`/roam`, macOS)
Roam Mode pairs `pnpm jarvis` with a native macOS companion app (`packages/desktop-macos`, built as `JarvisRoam.app`) that floats a quantized LED-matrix orb on your screen, captures displays via ScreenCaptureKit + Accessibility bounds, and draws click-through visual guidance directly over your apps.

**Build the macOS helper once:**
```bash
pnpm --filter @jarvis/desktop-macos build
```
*(Requires macOS Screen Recording permission in **System Settings → Privacy & Security → Screen Recording** for the terminal / `JarvisRoam`.)*

- **Start / Stop:** Type `/roam` (or `JARVIS, let's roam`) in `pnpm jarvis` to launch the floating orb; `/roam off` exits.
- **Floating LED-Matrix Orb:**
  - **Left-click the orb** to open the inline `Ask JARVIS...` pill (`Enter` to ask, `Esc` to close); **drag** to move it anywhere.
  - **Right-click the orb** for `Ask JARVIS…`, `Select Region…` (drag-to-crop a specific area), `Stop Current Step`, or `Exit Roam`.
- **Two Visual Modes:**
  - **Walkthroughs ("Shows You How"):** Highlights the next UI control with corner brackets and a rotating cursor reticle; clicking inside the highlighted target auto-advances to the next step (`/roam next` also advances manually).
  - **Explanations ("Explains Anything"):** Draws pixel-aligned glowing ink annotations (`card`, `arrow`, `ring`, `box`, `badge`) beside what you're reading.
- **Dismiss Anytime:** Press `Esc` anywhere on your system (or click `Esc ×` on the caption bubble) to immediately clear all on-screen annotations and highlights.
- **Cloud-First Vision & Voice:** Uses vision-capable models via `SmartRouter` (e.g. `google/gemini-2.5-flash`; toggle with `/roam cloud on|off` or `ROAM_CLOUD_VISION`), and speaks captions automatically when `--voice` is active.

---

## 3. Optional Integrations

Enable only what you need in `packages/api/.env`:

| Integration | What It Unlocks | Key Env Vars |
|---|---|---|
| **Obsidian Vault RAG** | Semantic search over your personal Markdown notes | `OBSIDIAN_VAULT_PATH` |
| **Google Calendar** | Injects today's upcoming events when relevant | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| **Telegram** | Bot notifications & `/tg` CLI messaging | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_DEFAULT_CHAT_ID` |
| **Voicebox** | Browser mic + CLI `--voice` LuxTTS speech & `/mic` STT | `VOICEBOX_URL` (or `VOICEBOX_USE_LOCAL=true`), `VOICEBOX_PROFILE_ID` |
| **GBrain** | Persistent MCP knowledge graph (`query`, `remember`, `recall`), research capture | `GBRAIN_ENABLED=true` |
| **Personality** | Customize JARVIS's tone & rules via YAML | `CARTRIDGE_PATH` (default: `packages/config/jarvis-personality.yaml`) |

<details>
<summary><strong>Setup Snippets for Optional Integrations</strong></summary>

- **Obsidian RAG:** Set `OBSIDIAN_VAULT_PATH=/path/to/vault`, then run `curl -X POST http://localhost:3001/api/knowledge/sync`.
- **Google Calendar:** Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (OAuth 2.0), then visit `http://localhost:3001/auth/google` in your browser.
- **Telegram:** Create a bot via `@BotFather`, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_DEFAULT_CHAT_ID`. When the API server (`pnpm dev`) is running, JARVIS automatically starts a private `getUpdates` polling loop locked to your `TELEGRAM_DEFAULT_CHAT_ID` so you can chat two-way from your phone (`/new` starts a fresh session; set `TELEGRAM_POLLING_ENABLED=false` to disable inbound polling).
- **Voicebox:** Run Voicebox locally and set `VOICEBOX_URL=http://127.0.0.1:17493` and `VOICEBOX_PROFILE_ID`.
- **GBrain:** Install `gbrain` CLI (`gbrain migrate --to postgres` recommended for concurrent access) and set `GBRAIN_ENABLED=true`. JARVIS connects over `gbrain serve` (MCP stdio), mirrors extracted facts via `remember`, and saves Deep Research briefings under `research/<date>-<slug>`.

</details>

### E. Screen-Aware Roam Mode (`/roam`, macOS)
Roam Mode pairs `pnpm jarvis` with a native macOS companion app (`packages/desktop-macos`, built as `JarvisRoam.app`) that floats a quantized LED-matrix orb on your screen, captures displays via ScreenCaptureKit + Accessibility bounds, and draws click-through visual guidance directly over your apps.

**Build the macOS helper once:**
```bash
pnpm --filter @jarvis/desktop-macos build
```
*(Requires macOS Screen Recording permission in **System Settings → Privacy & Security → Screen Recording** for the terminal / `JarvisRoam`.)*

- **Start / Stop:** Type `/roam` (or `JARVIS, let's roam`) in `pnpm jarvis` to launch the floating orb; `/roam off` exits.
- **Floating LED-Matrix Orb:**
  - **Left-click the orb** to open the inline `Ask JARVIS...` pill (`Enter` to ask, `Esc` to close); **drag** to move it anywhere.
  - **Right-click the orb** for `Ask JARVIS…`, `Select Region…` (drag-to-crop a specific area), `Stop Current Step`, or `Exit Roam`.
- **Two Visual Modes:**
  - **Walkthroughs ("Shows You How"):** Highlights the next UI control with corner brackets and a rotating cursor reticle; clicking inside the highlighted target auto-advances to the next step (`/roam next` also advances manually).
  - **Explanations ("Explains Anything"):** Draws pixel-aligned glowing ink annotations (`card`, `arrow`, `ring`, `box`, `badge`) beside what you're reading.
- **Dismiss Anytime:** Press `Esc` anywhere on your system (or click `Esc ×` on the caption bubble) to immediately clear all on-screen annotations and highlights.
- **Cloud-First Vision & Voice:** Uses vision-capable models via `SmartRouter` (e.g. `google/gemini-2.5-flash`; toggle with `/roam cloud on|off` or `ROAM_CLOUD_VISION`), and speaks captions automatically when `--voice` is active.

---

## 4. How It Works (Architecture & Pipeline)

```
J.A.R.V.I.S/
├── packages/
│   ├── api/           # Express 5 server, CLI, SmartRouter, RoamEngine, middleware, SQLite/LanceDB
│   ├── web/           # Next.js 16 PWA (chat UI, sessions, voice, smart-zone badge)
│   ├── desktop-macos/ # Native Swift ScreenCaptureKit + Accessibility companion (JarvisRoam.app)
│   ├── shared/        # Shared TypeScript interfaces (LLMProvider, MemoryStore, VectorStore, etc.)
│   ├── config/        # Personality cartridge (jarvis-personality.yaml)
│   └── data/          # Local SQLite databases & LanceDB vectors (created at runtime)
├── docs/             # ADRs, memory explainer, research & context-engineering plans
├── flow.md           # Detailed sequence diagrams & execution guarantees
└── decisions.md      # Architectural decision log
```

Every message flows through a deterministic middleware chain. Pre-LLM steps enrich context within the model's smart-zone budget; post-LLM extractions run asynchronously in the background so responses stay fast.

```mermaid
flowchart LR
    User["User Message"] --> Pre["Pre-LLM Enrichment<br/>System Prompt · Profile · Memory<br/>Intent-Gated Calendar & Tasks<br/>Distilled RAG, GBrain & Web Search"]
    Pre --> Compact["Smart-Zone Check<br/>& Compaction"]
    Compact --> Router["SmartRouter<br/>(Free → Local → Paid)"]
    Router --> Reply["Response to User"]
    Router -.->|"Async (non-blocking)"| Post["Post-LLM Writes<br/>Memory · Tasks/Jobs · Profile · GBrain"]
```

---

## 5. API Endpoints & Deployment

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/chat` | Send a message through the full pipeline |
| `POST` | `/api/chat/stream` | SSE streaming with full pipeline parity |
| `GET` | `/api/sessions` | List all chat sessions |
| `GET` | `/api/sessions/:id/messages` | Get messages for a session |
| `POST` | `/api/sessions/:id/compact` | Compact session history into a structured checkpoint |
| `DELETE` | `/api/sessions/:id` | Delete a session |
| `GET` | `/api/memories` / `/search?q=` | List or search stored memories |
| `GET` | `/api/brain/query?q=` / `/recall` | Query GBrain knowledge graph or recall entity facts |
| `GET` | `/api/profile` | Get the current user profile |
| `GET` | `/api/tasks` / `/api/reminders` | List tasks and reminders |
| `POST` | `/api/knowledge/sync` | Trigger Obsidian vault sync |
| `POST` | `/api/voice/transcribe` / `/synthesize` | Voicebox STT and TTS |
| `GET` | `/api/providers` | SmartRouter provider status & quotas |
| `GET` | `/health` | Health check with memory count & provider status |

- **Frontend (Vercel):** Configured via [`vercel.json`](vercel.json) (`pnpm --filter @jarvis/web build`, output `packages/web/.next`).
- **Backend (Railway / Docker):** Configured via [`railway.toml`](railway.toml) and [`Dockerfile.api`](Dockerfile.api). Mount a persistent volume at `/app/packages/data` for SQLite & LanceDB storage.

---

## 6. Further Documentation

| Document | Description |
|---|---|
| [`flow.md`](flow.md) | Detailed execution flow & sequence diagrams |
| [`decisions.md`](decisions.md) | Architectural decision records |
| [`docs/ADR-001.md`](docs/ADR-001.md) – [`ADR-003.md`](docs/ADR-003.md) | Monorepo, deployment, and async write-path ADRs |
| [`docs/memory-explainer.md`](docs/memory-explainer.md) | How conversational memory & deduplication work |
| [`docs/context-engineering-plan.md`](docs/context-engineering-plan.md) | Smart-zone budgeting, compaction, and distillation design |
| [`docs/gbrain-integration-plan.md`](docs/gbrain-integration-plan.md) | Self-hosted GBrain MCP, `MEMORY_VERBS`, and feature plan |
| [`docs/research-mode-plan.md`](docs/research-mode-plan.md) | Deep research engine architecture |
| [`packages/api/.env.example`](packages/api/.env.example) | Full environment variable reference |

---

## License

Private project. All rights reserved.
