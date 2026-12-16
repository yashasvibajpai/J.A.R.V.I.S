import express from 'express';
import cors from 'cors';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { mkdirSync } from 'fs';
import { randomBytes } from 'crypto';
import type { Request, Response } from 'express';
import multer from 'multer';
import type { Message } from '@jarvis/shared';

import { SmartRouter } from './engine/SmartRouter.js';
import { buildProviderRegistry } from './engine/provider-registry.js';
import { TelegramService } from './services/TelegramService.js';
import {
  FridayMailboxService,
  createDefaultFridayHandler,
  relayCrucialMailboxEvent,
} from './services/FridayMailboxService.js';
import {
  fridayMailboxMiddleware,
  fridayActionMiddleware,
} from './engine/friday-middleware.js';
import { ApprovalGate } from './services/ApprovalGate.js';
import { ToolExecutor, resolveWorkspaceRoot } from './services/ToolExecutor.js';
import {
  toolPromptMiddleware,
  toolActionMiddleware,
} from './engine/tool-middleware.js';
import { groundTruthMiddleware } from './engine/context-builder.js';
import { loadCartridge, buildSystemPrompt } from './engine/personality.js';
import {
  Pipeline,
  systemPromptMiddleware,
  llmCallMiddleware,
} from './engine/pipeline.js';
import { memoryRecallMiddleware, memoryExtractionMiddleware } from './engine/memory-middleware.js';
import { profileInjectionMiddleware, profileExtractionMiddleware } from './engine/profile-middleware.js';
import { taskRecallMiddleware, taskExtractionMiddleware } from './engine/task-middleware.js';
import { calendarMiddleware } from './engine/calendar-middleware.js';
import { knowledgeMiddleware } from './engine/knowledge-middleware.js';
import { contextCompactionMiddleware, compactMessagesWithLLM } from './engine/token-middleware.js';
import { gbrainMiddleware } from './engine/gbrain-middleware.js';
import { gbrainExtractionMiddleware } from './engine/gbrain-extraction-middleware.js';
import { SQLiteMemoryStore } from './stores/SQLiteMemoryStore.js';
import { SQLiteProfileStore } from './stores/SQLiteProfileStore.js';
import { SQLiteTaskStore } from './stores/SQLiteTaskStore.js';
import { SQLiteReminderStore } from './stores/SQLiteReminderStore.js';
import { SQLiteCaptureStore } from './stores/SQLiteCaptureStore.js';
import { SQLiteSyncStore } from './stores/SQLiteSyncStore.js';
import { SQLiteSessionStore } from './stores/SQLiteSessionStore.js';
import { LanceVectorStore } from './stores/LanceVectorStore.js';
import { ObsidianCrawler } from './services/ObsidianCrawler.js';
import { observabilityMiddleware } from './engine/observability.js';
import { WebSearchService } from './services/WebSearchService.js';
import { webSearchMiddleware } from './engine/web-search-middleware.js';
import { FileService } from './services/FileService.js';
import { GBrainService } from './services/GBrainService.js';
import { filePromptMiddleware, fileActionMiddleware } from './engine/file-middleware.js';
import { questionPromptMiddleware } from './engine/question-middleware.js';

// ─── Config ──────────────────────────────────────────────────────────────────

import 'dotenv/config';

const PORT = parseInt(process.env.PORT || '3001', 10);
const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Data Directory ─────────────────────────────────────────────────────────

const DATA_DIR = resolve(__dirname, '../../data');
mkdirSync(DATA_DIR, { recursive: true });

// ─── Build the Smart LLM Router ─────────────────────────────────────────────

function buildSmartRouter(): SmartRouter {
  console.log('[init] Building SmartRouter — auto-discovering providers...');
  const registry = buildProviderRegistry();
  return new SmartRouter(registry);
}

// ─── Boot ────────────────────────────────────────────────────────────────────

const chain = buildSmartRouter();

// Load personality
const cartridgePath = process.env.CARTRIDGE_PATH || undefined;
const cartridge = loadCartridge(cartridgePath);
const systemPrompt = buildSystemPrompt(cartridge);
console.log(`[init] ✓ Personality loaded: ${cartridge.identity.name} (${cartridge.identity.fullName})`);

// Initialise stores
const memoryStore = new SQLiteMemoryStore(resolve(DATA_DIR, 'memories.db'));
console.log('[init] ✓ Memory store initialised (SQLite)');

const profileStore = new SQLiteProfileStore(resolve(DATA_DIR, 'profiles.db'));
// Ensure a default profile exists
await profileStore.initProfile('default', 'User');
console.log('[init] ✓ Profile store initialised (SQLite)');

const taskStore = new SQLiteTaskStore(resolve(DATA_DIR, 'tasks.db'));
const reminderStore = new SQLiteReminderStore(resolve(DATA_DIR, 'reminders.db'));
const captureStore = new SQLiteCaptureStore(resolve(DATA_DIR, 'captures.db'));
console.log('[init] ✓ Task, Reminder & Capture stores initialised (SQLite)');

const vectorStore = new LanceVectorStore(resolve(DATA_DIR, 'lancedb'));
await vectorStore.init();

const syncStore = new SQLiteSyncStore(resolve(DATA_DIR, 'obsidian_sync.db'));
const sessionStore = new SQLiteSessionStore(resolve(DATA_DIR, 'sessions.db'));

console.log('[init] ✓ Knowledge store initialised (LanceDB & SQLite Sync)');

const vaultPath = process.env.OBSIDIAN_VAULT_PATH || '';
// SmartRouter implements LLMProvider, so it works seamlessly with existing code
const obsidianCrawler = new ObsidianCrawler(vaultPath, chain, vectorStore, syncStore);

const telegram = new TelegramService();
if (telegram.isConfigured()) {
  console.log('[init] ✓ Telegram Bot Service active');
}

const fridayMailbox = new FridayMailboxService({
  onNotice: (text) => console.log(text),
  onCrucialEvent: (ev) => {
    relayCrucialMailboxEvent(telegram, fridayMailbox, ev);
  },
});

// Server mode uses a fail-closed ApprovalGate (read tools run; mutating/high-risk tools surface pendingAction)
const serverApprovalGate = new ApprovalGate({ autoAllowRead: true });
const serverToolExecutor = new ToolExecutor({
  workspaceRoot: resolveWorkspaceRoot(process.cwd()),
  extraAllowedRoots: [fridayMailbox.rootDir],
  approvalGate: serverApprovalGate,
});

const webSearch = new WebSearchService();
console.log('[init] ✓ WebSearchService active (Google News RSS + DDG)');

const fileService = new FileService();
console.log('[init] ✓ FileService active (Markdown & native PDF compilation)');

const gbrainService = process.env.GBRAIN_ENABLED === 'true' ? new GBrainService() : undefined;
if (gbrainService) {
  gbrainService.warmUp();
  console.log('[init] ✓ GBrainService active (warming persistent MCP stdio client)');
}

const getActiveServerModelId = () => {
  const last = chain.getLastUsedProvider();
  if (last) return `${last.providerId}/${last.modelId}`;
  const cap = chain.getCapabilities();
  return cap.providerId && cap.modelId ? `${cap.providerId}/${cap.modelId}` : undefined;
};

// Build the message pipeline
// Pre-LLM steps: observe → system prompt → ground truth → toolCatalogue → filePrompt → calendar → profile
//                → memory → knowledgeRAG → gbrain → webSearch → taskRecall → tokenTruncation
// [LLM BOUNDARY]
// Post-LLM steps (all async fire-and-forget): fileAction → fridayAction → memoryExtract
//                → taskExtract → profileExtract → gbrainExtract
const pipeline = new Pipeline()
  .use(observabilityMiddleware())
  .use(systemPromptMiddleware(systemPrompt))
  .use(
    groundTruthMiddleware({
      getModelId: () => chain.getPreferredModelId('general') ?? getActiveServerModelId(),
      surface: 'chat',
      repoRoot: resolveWorkspaceRoot(process.cwd()),
      mailbox: fridayMailbox,
    })
  )
  .use(filePromptMiddleware())
  .use(toolPromptMiddleware())
  .use(questionPromptMiddleware())
  .use(calendarMiddleware(profileStore))
  .use(profileInjectionMiddleware(profileStore))
  .use(memoryRecallMiddleware(memoryStore))
  .use(knowledgeMiddleware(vectorStore, chain))
  .use(gbrainMiddleware(chain, 2200, gbrainService))
  .use(webSearchMiddleware(webSearch, chain))
  .use(taskRecallMiddleware(taskStore, reminderStore))
  .use(fridayMailboxMiddleware(fridayMailbox))
  .use(contextCompactionMiddleware({ router: chain, llm: chain, sessionStore }))
  .markLlmBoundary()  // ← buildContext() stops here; streaming handles LLM itself
  .use(llmCallMiddleware(chain))
  // Post-LLM steps:
  .use(toolActionMiddleware(serverToolExecutor, { llm: chain }))
  .use(fridayActionMiddleware(fridayMailbox))
  .use(fileActionMiddleware(fileService))
  // Fire-and-forget steps:
  .use(memoryExtractionMiddleware(memoryStore, chain, gbrainService))
  .use(taskExtractionMiddleware(taskStore, reminderStore, captureStore, chain))
  .use(profileExtractionMiddleware(profileStore, chain))
  .use(gbrainExtractionMiddleware(gbrainService));

console.log('[init] ✓ Pipeline assembled: observe → systemPrompt → calendar → profile → memory → taskRecall → llmCall... etc');

// ─── Express Server ──────────────────────────────────────────────────────────

const app: express.Express = express();
const allowedOrigins = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  ...(process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()).filter(Boolean) ?? []),
]);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.has(origin)) cb(null, true);
    else cb(new Error(`Origin ${origin} not allowed by CORS`));
  },
}));
app.use(express.json({ limit: '2mb' }));

// Optional bearer token gate for /api routes (except health & OAuth callback) when JARVIS_API_TOKEN is set.
const apiToken = process.env.JARVIS_API_TOKEN?.trim();
if (apiToken) {
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || req.path === '/auth/google/callback') return next();
    const auth = req.headers.authorization;
    if (auth === `Bearer ${apiToken}`) return next();
    res.status(401).json({ error: 'Unauthorized' });
  });
}

// Health check
app.get('/health', async (_req: Request, res: Response) => {
  const memoryCount = await memoryStore.count();
  const profile = await profileStore.getProfile('default');
  res.json({
    status: 'ok',
    identity: cartridge.identity.name,
    providers: chain.getCapabilities(),
    memory: { count: memoryCount },
    profile: { version: profile?.version ?? 0 },
  });
});

// Provider health check (legacy)
app.get('/health/providers', async (_req: Request, res: Response) => {
  const health = await chain.healthCheck();
  res.json({ providers: health });
});

// SmartRouter live dashboard — shows all providers, their status, rate limits, and usage
app.get('/api/providers', async (_req: Request, res: Response) => {
  const dashboard = chain.healthDashboard();
  res.json({ providers: dashboard });
});

// Telegram endpoints
app.get('/api/telegram/status', async (_req: Request, res: Response) => {
  const configured = telegram.isConfigured();
  if (!configured) {
    return res.json({ configured: false });
  }
  const info = await telegram.getMe();
  res.json({ configured: true, bot: info.result, error: info.error });
});

app.post('/api/telegram/send', async (req: Request, res: Response) => {
  const { message, chatId } = req.body;
  if (!message) {
    return res.status(400).json({ error: 'Missing message parameter' });
  }
  const result = await telegram.sendMessage(message, { chatId });
  if (!result.ok) {
    return res.status(500).json({ error: result.error });
  }
  res.json({ success: true, messageId: result.messageId });
});

// Chat endpoint
app.post('/api/chat', async (req: Request, res: Response) => {
  try {
    const { message, history, sessionId: reqSessionId } = req.body as {
      message: string;
      history?: Message[];
      sessionId?: string;
    };

    if (!message || typeof message !== 'string') {
      res.status(400).json({ error: 'message is required and must be a string' });
      return;
    }

    // Determine Session 
    let sessionId = reqSessionId;
    let actualHistory = history ?? [];

    if (sessionId) {
      actualHistory = sessionStore.getEffectiveHistory(sessionId).messages;
    } else {
      // Create a new session on first chat, extracting a simple title
      const title = message.length > 30 ? message.substring(0, 30) + '...' : message;
      const s = sessionStore.createSession(title);
      sessionId = s.id;
    }

    // Persist User Message Immediately
    if (sessionId) {
      sessionStore.appendMessage(sessionId, { role: 'user', content: message });
    }

    console.log(`\n[chat] session: ${sessionId} | user: "${message.substring(0, 80)}${message.length > 80 ? '...' : ''}"`);

    const result = await pipeline.run(message, actualHistory, sessionId);

    // Persist Assistant Response Immediately
    if (sessionId && result.response) {
      sessionStore.appendMessage(sessionId, { role: 'assistant', content: result.response });
    }

    console.log(`[chat] jarvis: "${(result.response ?? '').substring(0, 80)}..."`);
    if (result.metadata.memoriesRecalled) {
      console.log(`[chat] recalled ${result.metadata.memoriesRecalled} memories`);
    }
    if (result.metadata.memoriesExtracted) {
      console.log(`[chat] extracted ${result.metadata.memoriesExtracted} new memories`);
    }
    if (result.metadata.profileUpdated) {
      console.log(`[chat] profile updated`);
    }

    // Get the actual provider that handled this request
    const lastUsed = chain.getLastUsedProvider();

    res.json({
      response: result.response,
      sessionId,
      metadata: {
        provider: lastUsed?.providerId ?? chain.getCapabilities().providerId,
        model: lastUsed?.modelId ?? chain.getCapabilities().modelId,
        memoriesRecalled: result.metadata.memoriesRecalled ?? 0,
        memoriesExtracted: result.metadata.memoriesExtractionScheduled ?? result.metadata.memoriesExtracted ?? 0,
        tasksExtracted: result.metadata.taskExtractionScheduled ?? result.metadata.tasksExtracted ?? 0,
        profileUpdated: result.metadata.profileUpdated ?? false,
        ragSources: result.metadata.ragSources || [],
        pendingAction: result.pendingAction,
        toolExecuted: result.metadata.toolExecuted,
      },
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[chat] error: ${errorMessage}`);
    res.status(500).json({ error: errorMessage });
  }
});

// Streaming chat endpoint
// ── Pipeline parity: pre-LLM steps (memory recall, profile injection, RAG,
//    task recall, token truncation) all run BEFORE streaming begins.
//    Post-LLM extraction (memory/task/profile) is kicked off async after
//    the stream completes — same fire-and-forget model as /api/chat. ──────────
app.post('/api/chat/stream', async (req: Request, res: Response) => {
  try {
    const { message, history, sessionId: reqSessionId } = req.body as {
      message: string;
      history?: Message[];
      sessionId?: string;
    };

    if (!message || typeof message !== 'string') {
      res.status(400).json({ error: 'message is required and must be a string' });
      return;
    }

    // ── Session handling (mirrors /api/chat) ─────────────────────────────────
    let sessionId = reqSessionId;
    let actualHistory = history ?? [];

    if (sessionId) {
      actualHistory = sessionStore.getEffectiveHistory(sessionId).messages;
    } else {
      const title = message.length > 30 ? message.substring(0, 30) + '...' : message;
      const s = sessionStore.createSession(title);
      sessionId = s.id;
    }

    if (sessionId) {
      sessionStore.appendMessage(sessionId, { role: 'user', content: message });
    }

    // ── Run pre-LLM pipeline steps (recall, inject, compact) ─────────────────
    // buildContext() stops just before llmCallMiddleware — ctx.messages is now
    // enriched with memories, profile, calendar, RAG chunks, task list.
    const ctx = await pipeline.buildContext(message, actualHistory, sessionId);

    console.log(`\n[stream] session: ${sessionId} | user: "${message.substring(0, 80)}${message.length > 80 ? '...' : ''}"`);
    if (ctx.metadata.memoriesRecalled) {
      console.log(`[stream] recalled ${ctx.metadata.memoriesRecalled} memories`);
    }

    // ── Set up SSE headers ───────────────────────────────────────────────────
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // ── Stream from the enriched context ─────────────────────────────────────
    let clientClosed = false;
    req.on('close', () => { clientClosed = true; });

    const stream = chain.stream(ctx.messages);
    let fullResponse = '';

    for await (const chunk of stream) {
      if (clientClosed) break;
      fullResponse += chunk;
      res.write(`data: ${JSON.stringify({ content: chunk })}\n\n`);
    }

    ctx.response = fullResponse;
    // Run post-LLM actions (mail, tools, files) before closing the stream so the client and session see receipts/results.
    const needsSyncPostLlm =
      fullResponse.includes('```friday_send') ||
      fullResponse.includes('```tool_call') ||
      fullResponse.includes('```file_write') ||
      fullResponse.includes('```pdf_create');
    if (needsSyncPostLlm && !clientClosed) {
      await pipeline.runPostLlm(ctx);
      const finalResponse = ctx.response || fullResponse;
      if (finalResponse.length > fullResponse.length) {
        res.write(`data: ${JSON.stringify({ content: finalResponse.slice(fullResponse.length) })}\n\n`);
      } else {
        const receipts = ctx.metadata.mailboxReceipts as string[] | undefined;
        if (receipts?.length) res.write(`data: ${JSON.stringify({ content: '\n\n' + receipts.join('\n') })}\n\n`);
      }
    }

    // ── Send done event with session metadata ────────────────────────────────
    if (!clientClosed) {
      res.write(`data: ${JSON.stringify({
        done: true,
        sessionId,
        metadata: {
          memoriesRecalled: ctx.metadata.memoriesRecalled ?? 0,
          ragSources: ctx.metadata.ragSources || [],
          contextBudget: ctx.metadata.contextBudget,
        },
      })}\n\n`);
      res.end();
    }

    // ── Persist assistant response ───────────────────────────────────────────
    if (sessionId && fullResponse) {
      sessionStore.appendMessage(sessionId, { role: 'assistant', content: ctx.response || fullResponse });
    }

    if (!needsSyncPostLlm) {
      pipeline.runPostLlm(ctx).catch(err => console.warn('[stream] post-processing failed:', err));
    }

  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[stream] error: ${errorMessage}`);
    // If headers already sent (mid-stream failure), write an error event
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
      res.end();
    } else {
      res.status(500).json({ error: errorMessage });
    }
  }
});

// ─── Session Inspection Endpoints ─────────────────────────────────────────────

app.get('/api/sessions', async (_req: Request, res: Response) => {
  const sessions = sessionStore.getAllSessions();
  res.json({ sessions, count: sessions.length });
});

app.get('/api/sessions/:id/messages', async (req: Request, res: Response) => {
  const messages = sessionStore.getMessages(req.params.id as string);
  res.json({ messages });
});

app.delete('/api/sessions/:id', async (req: Request, res: Response) => {
  sessionStore.deleteSession(req.params.id as string);
  res.json({ deleted: true });
});

app.post('/api/sessions/:id/compact', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const { focus } = (req.body || {}) as { focus?: string };
    const stored = sessionStore.getStoredMessages(id);
    if (stored.length === 0) {
      res.status(404).json({ error: 'Session has no messages to compact' });
      return;
    }

    const latest = sessionStore.getLatestCompaction(id);
    const startIdx = latest
      ? Math.max(0, stored.findIndex((m) => m.id === latest.coveredUntilMessageId) + 1)
      : 0;
    const toCompact = stored.slice(startIdx);
    if (toCompact.length === 0) {
      res.json({ compacted: false, compaction: latest, message: 'Already compacted up to latest message' });
      return;
    }

    const summary = await compactMessagesWithLLM(
      chain,
      toCompact.map((m) => ({ role: m.role, content: m.content })),
      latest?.summaryMarkdown,
      focus
    );
    const sourceTokensEst = Math.ceil(toCompact.reduce((a, m) => a + m.content.length, 0) / 4);
    const compactedTokensEst = Math.ceil(summary.length / 4);
    const compaction = sessionStore.saveCompaction(
      id,
      summary,
      toCompact[toCompact.length - 1].id,
      toCompact.length,
      sourceTokensEst,
      compactedTokensEst
    );
    res.json({ compacted: true, compaction });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── Memory & Profile Inspection Endpoints ──────────────────────────────────

app.get('/api/memories', async (_req: Request, res: Response) => {
  const memories = await memoryStore.getAll();
  res.json({ memories, count: memories.length });
});

app.get('/api/memories/search', async (req: Request, res: Response) => {
  const query = (req.query.q as string) ?? '';
  if (!query) {
    res.status(400).json({ error: 'q query parameter is required' });
    return;
  }
  const memories = await memoryStore.search(query);
  res.json({ memories, count: memories.length });
});

app.delete('/api/memories/:id', async (req: Request, res: Response) => {
  await memoryStore.delete(req.params.id as string);
  res.json({ deleted: true });
});

app.get('/api/brain/query', async (req: Request, res: Response) => {
  if (!gbrainService) {
    res.status(503).json({ error: 'GBrain is disabled (GBRAIN_ENABLED != true)' });
    return;
  }
  const query = (req.query.q as string) ?? '';
  if (!query) {
    res.status(400).json({ error: 'q query parameter is required' });
    return;
  }
  try {
    const result = await gbrainService.query(query, { limit: 6, detail: 'low', tokenBudget: 1800 });
    res.json({ query, result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/brain/recall', async (req: Request, res: Response) => {
  if (!gbrainService) {
    res.status(503).json({ error: 'GBrain is disabled (GBRAIN_ENABLED != true)' });
    return;
  }
  try {
    const entity = (req.query.entity as string) || undefined;
    const query = (req.query.q as string) || undefined;
    const result = await gbrainService.recall(entity, query);
    res.json({ entity, query, result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/profile', async (_req: Request, res: Response) => {
  const profile = await profileStore.getProfile('default');
  res.json({ profile });
});

app.patch('/api/profile', async (req: Request, res: Response) => {
  try {
    await profileStore.updateProfile('default', req.body);
    const profile = await profileStore.getProfile('default');
    res.json({ profile });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/profile/history', async (_req: Request, res: Response) => {
  const history = await profileStore.getProfileHistory('default');
  res.json({ history });
});

app.get('/api/tasks', async (_req: Request, res: Response) => {
  const tasks = await taskStore.queryTasks();
  res.json({ tasks, count: tasks.length });
});

app.patch('/api/tasks/:id', async (req: Request, res: Response) => {
  try {
    const updated = await taskStore.updateTask(req.params.id as string, req.body);
    res.json({ task: updated });
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id', async (req: Request, res: Response) => {
  const deleted = await taskStore.deleteTask(req.params.id as string);
  res.json({ deleted });
});

app.get('/api/reminders', async (_req: Request, res: Response) => {
  const reminders = await reminderStore.getPendingReminders();
  res.json({ reminders, count: reminders.length });
});

app.patch('/api/reminders/:id', async (req: Request, res: Response) => {
  try {
    const updated = await reminderStore.updateReminder(req.params.id as string, req.body);
    res.json({ reminder: updated });
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

app.delete('/api/reminders/:id', async (req: Request, res: Response) => {
  const deleted = await reminderStore.deleteReminder(req.params.id as string);
  res.json({ deleted });
});

app.get('/api/captures', async (_req: Request, res: Response) => {
  const captures = await captureStore.getUnprocessedCaptures();
  res.json({ captures, count: captures.length });
});

// ─── Knowledge Endpoints ────────────────────────────────────────────────────────

app.post('/api/knowledge/sync', async (_req: Request, res: Response) => {
  try {
    if (!process.env.OBSIDIAN_VAULT_PATH) {
      res.status(400).json({ error: 'OBSIDIAN_VAULT_PATH not set in .env' });
      return;
    }
    const result = await obsidianCrawler.syncVault();
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Voicebox Audio Endpoints ────────────────────────────────────────────────

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

app.post('/api/voice/transcribe', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const voiceUrl = process.env.VOICEBOX_USE_LOCAL === "true" ? "http://127.0.0.1:17493" : process.env.VOICEBOX_URL;
    if (!voiceUrl) throw new Error("Voicebox URL is not configured.");
    if (!req.file) throw new Error("No audio file blob provided.");

    const formData = new FormData();
    formData.append('file', new Blob([new Uint8Array(req.file.buffer)], { type: req.file.mimetype }), req.file.originalname || 'audio.webm');

    const vbRes = await fetch(`${voiceUrl}/transcribe`, {
      method: 'POST',
      body: formData,
      headers: {
        ...(process.env.VOICEBOX_HF_TOKEN ? { Authorization: `Bearer ${process.env.VOICEBOX_HF_TOKEN}` } : {})
      },
      signal: AbortSignal.timeout(15_000),
    });
    const data = await vbRes.json();
    if (!vbRes.ok) throw new Error(data.detail?.[0]?.msg || JSON.stringify(data));
    
    res.json({ text: data.text });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/voice/synthesize', async (req: Request, res: Response) => {
  try {
    const voiceUrl = process.env.VOICEBOX_USE_LOCAL === "true" ? "http://127.0.0.1:17493" : process.env.VOICEBOX_URL;
    if (!voiceUrl || !process.env.VOICEBOX_PROFILE_ID) {
      throw new Error("Voicebox parameters are not fully configured.");
    }
    const { text } = req.body;
    if (!text) throw new Error("Missing text payload.");

    // 1. Generate task
    const genRes = await fetch(`${voiceUrl}/generate`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        ...(process.env.VOICEBOX_HF_TOKEN ? { Authorization: `Bearer ${process.env.VOICEBOX_HF_TOKEN}` } : {})
      },
      body: JSON.stringify({ profile_id: process.env.VOICEBOX_PROFILE_ID, text, engine: "luxtts" }),
      signal: AbortSignal.timeout(15_000),
    });
    const genData = await genRes.json();
    if (!genRes.ok) throw new Error(genData.detail?.[0]?.msg || JSON.stringify(genData));

    let clientClosed = false;
    req.on('close', () => { clientClosed = true; });

    // 2. Fetch resulting Audio Buffer (Voicebox generates async, returning 500 until complete)
    const generationId = genData.id;
    let audioRes;
    for (let attempts = 0; attempts < 60; attempts++) {
      if (clientClosed) return;
      audioRes = await fetch(`${voiceUrl}/audio/${generationId}`, {
        headers: {
          ...(process.env.VOICEBOX_HF_TOKEN ? { Authorization: `Bearer ${process.env.VOICEBOX_HF_TOKEN}` } : {})
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (audioRes.ok) break;
      await new Promise(r => setTimeout(r, 2000)); // Wait 2s between polls
    }

    if (!audioRes || !audioRes.ok) {
      throw new Error("Failed to fetch audio buffer from Voicebox after timeout.");
    }

    const arrayBuffer = await audioRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    res.set({
      'Content-Type': 'audio/wav',
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── OAuth Endpoints ─────────────────────────────────────────────────────────

const pendingOAuthStates = new Map<string, number>();
const googleRedirectUri =
  process.env.GOOGLE_REDIRECT_URI ||
  `${process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`}/api/auth/google/callback`;

app.get('/api/auth/google', async (_req: Request, res: Response) => {
  try {
    const { google } = await import('googleapis');
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      res.status(500).json({ error: 'OAuth credentials not set in .env' });
      return;
    }
    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      googleRedirectUri
    );
    const now = Date.now();
    for (const [k, exp] of pendingOAuthStates) {
      if (exp < now) pendingOAuthStates.delete(k);
    }
    const state = randomBytes(24).toString('hex');
    pendingOAuthStates.set(state, now + 10 * 60_000);

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: ['https://www.googleapis.com/auth/calendar.readonly'],
      prompt: 'consent', // Forces refresh token generation
      state,
    });
    // Send user to Google Auth screen
    res.redirect(authUrl);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/auth/google/callback', async (req: Request, res: Response) => {
  try {
    const { google } = await import('googleapis');
    const code = req.query.code as string;
    const error = req.query.error as string;
    const state = req.query.state as string;

    if (error) {
      res.status(400).json({ error: `Google OAuth error: ${error}`, details: req.query });
      return;
    }

    const expiresAt = state ? pendingOAuthStates.get(state) : undefined;
    if (!state || !expiresAt || expiresAt < Date.now()) {
      res.status(403).json({ error: 'Invalid or expired OAuth state.' });
      return;
    }
    pendingOAuthStates.delete(state);

    if (!code) {
      res.status(400).json({ error: 'No code found in request.', queryReceived: req.query });
      return;
    }

    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      googleRedirectUri
    );

    const { tokens } = await oauth2Client.getToken(code);

    if (tokens.refresh_token) {
      // Save to profile 
      await profileStore.updateProfile('default', {
        preferences: { google_refresh_token: tokens.refresh_token }
      });
      res.send('<h2>Authentication Successful!</h2><p>JARVIS now has Calendar access. You may close this tab.</p>');
    } else {
      res.send('<h2>Authentication Failed</h2><p>No refresh token granted. Please ensure "prompt: consent" was applied and try again.</p>');
    }
  } catch (err: any) {
    res.status(500).send(`Error: ${err.message}`);
  }
});

// ─── Start ───────────────────────────────────────────────────────────────────

const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`\n─────────────────────────────────────────────────`);
  console.log(`  ${cartridge.identity.name} API is online`);
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`─────────────────────────────────────────────────`);
  console.log(`  POST /api/chat           — conversation`);
  console.log(`  POST /api/chat/stream    — SSE streaming`);
  console.log(`  GET  /api/providers      — SmartRouter dashboard`);
  console.log(`  GET  /api/memories       — all memories`);
  console.log(`  GET  /api/memories/search — search memories`);
  console.log(`  GET  /api/profile        — user profile`);
  console.log(`  GET  /api/profile/history — profile versions`);
  console.log(`  GET  /health             — health check`);
  console.log(`─────────────────────────────────────────────────\n`);

  if (telegram.isConfigured() && telegram.hasDefaultChat() && process.env.TELEGRAM_POLLING_ENABLED !== 'false') {
    let telegramSessionId: string | null =
      sessionStore.getAllSessions().find((s) => s.title === 'Telegram Chat')?.id ?? null;

    const getOrCreateTelegramSession = () => {
      if (telegramSessionId && sessionStore.getSession(telegramSessionId)) {
        return telegramSessionId;
      }
      const created = sessionStore.createSession('Telegram Chat');
      telegramSessionId = created.id;
      return created.id;
    };

    telegram.startPolling(async ({ chatId, text, replyToMessageId, sentAt }) => {
      if (text === '/start' || text === '/help') {
        await telegram.sendMessage(
          'JARVIS online. Send any message to chat, reply to a verification prompt, or use /new to start a fresh session.',
          { chatId }
        );
        return;
      }
      if (text === '/new' || text === '/reset') {
        const created = sessionStore.createSession('Telegram Chat');
        telegramSessionId = created.id;
        await telegram.sendMessage('Fresh Telegram session started.', { chatId });
        return;
      }

      const bossAnswer = await fridayMailbox.submitBossAnswer(text, replyToMessageId, sentAt);
      if (bossAnswer) {
        await telegram.sendMessage(bossAnswer.receipt, { chatId });
        return;
      }

      if (/^\/answer(?:\s|$)/i.test(text)) {
        await telegram.sendMessage('No matching pending question. Use /answer <question-id> <reply>.', { chatId });
        return;
      }
      const sid = getOrCreateTelegramSession();
      await telegram.sendChatAction(chatId, 'typing');
      const history = sessionStore.getEffectiveHistory(sid).messages;
      sessionStore.appendMessage(sid, { role: 'user', content: text });

      try {
        const result = await pipeline.run(text, history, sid);
        const reply = result.response?.trim() || 'No response generated.';
        sessionStore.appendMessage(sid, { role: 'assistant', content: reply });
        await telegram.sendMessage(reply, { chatId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await telegram.sendMessage(`Error: ${msg}`, { chatId });
      }
    });
    console.log(`[init] ✓ Telegram two-way polling active (chatId: ${telegram.getDefaultChatId()})`);
  }

  fridayMailbox.startAutoSweep(
    createDefaultFridayHandler(chain, {
      mailbox: fridayMailbox,
      getModelId: () => chain.getPreferredModelId('quick') ?? getActiveServerModelId(),
      repoRoot: resolveWorkspaceRoot(process.cwd()),
      systemPrompt,
    })
  );
  console.log(`[init] ✓ FRIDAY Mailbox auto-sweep active every ${fridayMailbox.getSweepIntervalMinutes()}m (${fridayMailbox.rootDir})`);
});

export default app;
