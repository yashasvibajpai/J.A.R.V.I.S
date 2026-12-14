#!/usr/bin/env npx tsx
/**
 * J.A.R.V.I.S — Autonomous Terminal Agent (Claude Code-style CLI)
 *
 * An interactive, agentic terminal interface powered by JARVIS:
 * - Real-time token streaming to stdout
 * - Autonomous document generation (Markdown & PDF)
 * - Safe OS command execution with user confirmation prompts
 * - Real-time web search & Obsidian LanceDB semantic search
 * - Signature Claude Code features:
 *   1. Interactive Tabbed Question Forms (AskUserQuestion)
 *   2. Ephemeral Side Questions with /btw (isolated context overlay)
 *   3. Whimsical Marvel J.A.R.V.I.S. & Vision Spinner Verbs & Context Tips
 */

import readline from 'readline/promises';
import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { closeSync, existsSync, mkdirSync, openSync } from 'fs';
import { exec, spawn } from 'child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'util';

import 'dotenv/config';

import { SmartRouter } from '../engine/SmartRouter.js';
import { buildProviderRegistry } from '../engine/provider-registry.js';
import { loadCartridge, buildSystemPrompt } from '../engine/personality.js';
import {
  Pipeline,
  systemPromptMiddleware,
  llmCallMiddleware,
} from '../engine/pipeline.js';
import { memoryRecallMiddleware, memoryExtractionMiddleware } from '../engine/memory-middleware.js';
import { profileInjectionMiddleware, profileExtractionMiddleware } from '../engine/profile-middleware.js';
import { taskRecallMiddleware, taskExtractionMiddleware } from '../engine/task-middleware.js';
import { knowledgeMiddleware } from '../engine/knowledge-middleware.js';
import { contextCompactionMiddleware, compactMessagesWithLLM, COMPACTION_HEADER } from '../engine/token-middleware.js';
import { gbrainMiddleware } from '../engine/gbrain-middleware.js';
import { gbrainExtractionMiddleware } from '../engine/gbrain-extraction-middleware.js';
import { GBrainService } from '../services/GBrainService.js';
import { filePromptMiddleware, fileActionMiddleware } from '../engine/file-middleware.js';
import { questionPromptMiddleware } from '../engine/question-middleware.js';
import { calendarMiddleware } from '../engine/calendar-middleware.js';
import { webSearchMiddleware } from '../engine/web-search-middleware.js';
import { CliVoiceSession } from '../voice/CliVoiceSession.js';
import { WebSearchService } from '../services/WebSearchService.js';
import { FileService } from '../services/FileService.js';
import { SQLiteMemoryStore } from '../stores/SQLiteMemoryStore.js';
import { SQLiteProfileStore } from '../stores/SQLiteProfileStore.js';
import { SQLiteTaskStore } from '../stores/SQLiteTaskStore.js';
import { SQLiteReminderStore } from '../stores/SQLiteReminderStore.js';
import { SQLiteCaptureStore } from '../stores/SQLiteCaptureStore.js';
import { SQLiteSessionStore } from '../stores/SQLiteSessionStore.js';
import { LanceVectorStore } from '../stores/LanceVectorStore.js';
import { SQLiteResearchStore } from '../stores/SQLiteResearchStore.js';
import { SQLiteProviderQuota } from '../stores/SQLiteProviderQuota.js';
import { SQLiteJobQueue } from '../stores/SQLiteJobQueue.js';
import { TelegramService } from '../services/TelegramService.js';
import {
  FridayMailboxService,
  createDefaultFridayHandler,
  deliveryReceipt,
  relayCrucialMailboxEvent,
  type MailboxMessageType,
} from '../services/FridayMailboxService.js';
import { formatRelativeAge } from '../services/BossQuestionQueue.js';
import {
  fridayMailboxMiddleware,
  fridayActionMiddleware,
} from '../engine/friday-middleware.js';
import { ApprovalGate } from '../services/ApprovalGate.js';
import { ToolExecutor, resolveWorkspaceRoot } from '../services/ToolExecutor.js';
import {
  toolPromptMiddleware,
  toolActionMiddleware,
} from '../engine/tool-middleware.js';
import {
  buildMailboxDigest,
  formatMailboxThread,
  getGitGroundTruth,
  getRecentMailboxThread,
  groundTruthMiddleware,
} from '../engine/context-builder.js';
import { ResearchEngine } from '../engine/ResearchEngine.js';
import { JobRunner, reminderHandler } from '../engine/JobRunner.js';
import { RoamController, parseRoamInput } from '../engine/RoamEngine.js';
import { RoamDesktopClient } from '../services/RoamDesktopClient.js';
import type { Message } from '@jarvis/shared';
import { researchState, researchUsageSummary, showResearchDashboard } from './research-dashboard.js';
import { isResearchDocumentHelp, showResearchDocumentHelp } from './research-document-help.js';
import { handleResearchWorkspaceCommand, printResearchText } from './research-workspace-cli.js';
import { promptWithAutocomplete, TerminalTaskbar } from './slash-autocomplete.js';

import {
  c,
  canUseTerminalView,
  JarvisSpinner,
  renderEphemeralAside,
  askUserQuestion,
  promptBossQuestionCard,
  JARVIS_TIPS,
  MarkdownStreamRenderer,
  renderMarkdownToAnsi,
  CliLogManager,
  type QuestionTab,
} from './terminal-ui.js';

const execAsync = promisify(exec);
const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── CLI Core Setup ───────────────────────────────────────────────────────────

function jarvisDataDirectory() {
  const DATA_DIR = resolve(__dirname, '../../../data');
  const ALT_DATA_DIR = resolve(__dirname, '../../data');
  return process.env.JARVIS_DATA_DIR ? resolve(process.env.JARVIS_DATA_DIR)
    : existsSync(DATA_DIR) ? DATA_DIR : ALT_DATA_DIR;
}

function wakeResearchWorker(store: SQLiteResearchStore, dataDir: string): void {
  if (!store.hasUnfinishedWork()) return;
  const pid = store.workerPid();
  if (pid) {
    try {
      process.kill(pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
    }
  }
  const log = openSync(resolve(dataDir, 'research.log'), 'a');
  try {
    const worker = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--research-worker', dataDir], {
      detached: true, stdio: ['ignore', log, log],
    });
    worker.on('error', error => console.error(`Could not start research worker: ${error.message}`));
    worker.unref();
  } finally {
    closeSync(log);
  }
}

async function runResearchWorker(dataDir: string): Promise<void> {
  const store = new SQLiteResearchStore(resolve(dataDir, 'research.db'));
  const owner = randomUUID();
  if (!store.acquireWorker(owner, process.pid)) return;
  const quota = new SQLiteProviderQuota(resolve(dataDir, 'provider-quota.sqlite'));
  const router = new SmartRouter(buildProviderRegistry(), quota);
  const engine = new ResearchEngine(store, router, new WebSearchService(quota), new FileService(process.env.JARVIS_RESEARCH_OUTPUT_DIR), {
    logFile: resolve(dataDir, 'research.log'),
  });
  engine.start();
  const heartbeat = setInterval(() => {
    if (!store.renewWorker(owner) || store.releaseWorkerWhenIdle(owner)) {
      clearInterval(heartbeat);
      engine.stop();
    }
  }, 3000);
}

export async function initJarvisSystem(backgroundMailbox = true) {
  const dataDir = jarvisDataDirectory();
  mkdirSync(dataDir, { recursive: true });

  const quota = new SQLiteProviderQuota(resolve(dataDir, 'provider-quota.sqlite'));
  const router = new SmartRouter(buildProviderRegistry(), quota);
  const cartridge = loadCartridge();
  const baseSystemPrompt = buildSystemPrompt(cartridge);

  const memoryStore = new SQLiteMemoryStore(resolve(dataDir, 'memories.db'));
  const profileStore = new SQLiteProfileStore(resolve(dataDir, 'profiles.db'));
  await profileStore.initProfile('default', 'User');

  const taskStore = new SQLiteTaskStore(resolve(dataDir, 'tasks.db'));
  const reminderStore = new SQLiteReminderStore(resolve(dataDir, 'reminders.db'));
  const captureStore = new SQLiteCaptureStore(resolve(dataDir, 'captures.db'));
  const sessionStore = new SQLiteSessionStore(resolve(dataDir, 'sessions.db'));

  // ── Job Queue & Runner + FRIDAY Mailbox ───────────────────────────────────
  const telegram = new TelegramService();
  const pendingApprovals: Array<{
    id: string;
    queueId?: string;
    kind: string;
    summary: string;
    detail?: string;
    askedAt?: string;
    createdAt: number;
  }> = [];

  const syncBossQueueToApprovals = async () => {
    const items = await fridayMailbox.bossQueue.list('pending').catch(() => []);
    const pendingTaskIds = new Set(items.map((i) => i.mailboxTaskId));
    for (let i = pendingApprovals.length - 1; i >= 0; i--) {
      if (pendingApprovals[i].kind === 'awaiting_boss' && !pendingTaskIds.has(pendingApprovals[i].id)) {
        pendingApprovals.splice(i, 1);
      }
    }
    for (const item of items) {
      const existing = pendingApprovals.find((p) => p.id === item.mailboxTaskId);
      if (!existing) {
        pendingApprovals.push({
          id: item.mailboxTaskId,
          queueId: item.id,
          kind: 'awaiting_boss',
          summary: item.questionVerbatim,
          askedAt: item.askedAt,
          createdAt: Date.parse(item.askedAt) || Date.now(),
        });
      } else {
        existing.kind = 'awaiting_boss';
        existing.queueId = item.id;
        existing.summary = item.questionVerbatim;
        existing.askedAt = item.askedAt;
      }
    }
  };

  const fridayMailbox = new FridayMailboxService({
    // Keep the [friday-link] prefix at column 0 so CliLogManager routes background notices to /logs bg
    // without corrupting the raw-mode terminal prompt while the user is typing.
    onNotice: (text) => console.log(text),
    onCrucialEvent: (ev) => {
      if (ev.kind === 'awaiting_boss' || ev.kind === 'blocked' || ev.kind === 'decision_needed') {
        const existing = pendingApprovals.find((p) => p.id === ev.id);
        if (!existing) {
          pendingApprovals.push({
            id: ev.id,
            queueId: ev.queueId,
            kind: ev.queueId ? 'awaiting_boss' : ev.kind,
            summary: ev.summary,
            detail: ev.detail,
            askedAt: ev.askedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            createdAt: Date.now(),
          });
        } else {
          existing.queueId = ev.queueId ?? existing.queueId;
          existing.summary = ev.summary;
          if (ev.askedAt) existing.askedAt = ev.askedAt;
        }
        if (ev.kind === 'awaiting_boss' && ev.targetChannel !== 'telegram') {
          console.log(`[friday-link] FRIDAY has a question waiting on you: "${ev.summary.slice(0, 120)}" (Ctrl+A to answer)`);
        }
      }
      relayCrucialMailboxEvent(telegram, fridayMailbox, ev);
    },
  });
  void syncBossQueueToApprovals();
  const getActiveModelId = () => {
    const last = router.getLastUsedProvider();
    if (last) return `${last.providerId}/${last.modelId}`;
    const cap = router.getCapabilities();
    return cap.providerId && cap.modelId ? `${cap.providerId}/${cap.modelId}` : undefined;
  };
  const handleFridayMessage = createDefaultFridayHandler(router, {
    mailbox: fridayMailbox,
    getModelId: () => router.getPreferredModelId('quick') ?? getActiveModelId(),
    repoRoot: resolveWorkspaceRoot(process.cwd()),
    systemPrompt: baseSystemPrompt,
  });

  const jobQueue = new SQLiteJobQueue(resolve(dataDir, 'jobs.db'));
  const jobRunner = new JobRunner(
    jobQueue,
    [reminderHandler(reminderStore, telegram)],
    { pollIntervalMs: 60_000 }
  );
  jobRunner.start();
  if (backgroundMailbox) fridayMailbox.startAutoSweep(handleFridayMessage);

  const lancedbDir = resolve(dataDir, 'lancedb');
  const vectorStore = new LanceVectorStore(lancedbDir);
  await vectorStore.init();

  const webSearch = new WebSearchService(quota);
  const fileService = new FileService();

  const researchStore = new SQLiteResearchStore(resolve(dataDir, 'research.db'));
  const gbrainService = process.env.GBRAIN_ENABLED === 'true' ? new GBrainService() : undefined;
  gbrainService?.warmUp();

  const researchEngine = new ResearchEngine(
    researchStore,
    router,
    webSearch,
    process.env.JARVIS_RESEARCH_OUTPUT_DIR ? new FileService(process.env.JARVIS_RESEARCH_OUTPUT_DIR) : fileService,
    { logFile: resolve(dataDir, 'research.log'), wakeWorker: () => wakeResearchWorker(researchStore, dataDir), gbrainService }
  );
  // Resume unfinished research independently of the REPL.
  researchEngine.start();

  const approvalGate = new ApprovalGate({
    onRequestApproval: async (req) => {
      const tierBadge = req.tier === 'high_risk' ? 'HIGH RISK' : 'MUTATE';
      const answers = await askUserQuestion([
        {
          id: 'approve',
          title: `Tool Approval (${tierBadge})`,
          question: `Allow JARVIS to run once?\n  ${req.summary}`,
          options: ['Allow once', 'Deny'],
        },
      ]);
      return answers.approve === 'Allow once';
    },
  });
  const toolExecutor = new ToolExecutor({
    workspaceRoot: resolveWorkspaceRoot(process.cwd()),
    extraAllowedRoots: [fridayMailbox.rootDir],
    approvalGate,
  });

  // Assemble CLI Message Pipeline
  const pipeline = new Pipeline()
    .use(systemPromptMiddleware(baseSystemPrompt))
    .use(
      groundTruthMiddleware({
        getModelId: () => router.getPreferredModelId('general') ?? getActiveModelId(),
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
    .use(knowledgeMiddleware(vectorStore, router))
    .use(gbrainMiddleware(router, 2200, gbrainService))
    .use(webSearchMiddleware(webSearch, router))
    .use(taskRecallMiddleware(taskStore, reminderStore))
    .use(fridayMailboxMiddleware(fridayMailbox))
    .use(contextCompactionMiddleware({ router, llm: router, sessionStore }))
    .markLlmBoundary()
    .use(llmCallMiddleware(router))
    // Post-LLM:
    .use(
      (() => {
        let toolSpinner: JarvisSpinner | null = null;
        return toolActionMiddleware(toolExecutor, {
          llm: router,
          maxIterations: 2,
          onToolStart: (call) => {
            toolSpinner?.stop(true);
            toolSpinner = null;
            process.stdout.write(`${c.dim}▶ ${call.tool}...${c.reset}\n`);
          },
          onToolEvent: (res) => {
            toolSpinner?.stop(true);
            toolSpinner = null;
            const icon = res.denied ? `${c.yellow}⛔` : res.ok ? `${c.green}✓` : `${c.red}✖`;
            const lbl = res.denied ? `denied (${res.tier})` : res.ok ? 'ok' : `exit ${res.exitCode ?? 1}`;
            const reason = !res.ok ? ` ${c.dim}— ${res.output.split('\n')[0].slice(0, 90)}${c.reset}` : '';
            process.stdout.write(`${icon} ${res.tool}${c.reset} ${c.dim}(${lbl})${c.reset}${reason}\n`);
          },
          onFollowupStart: () => {
            toolSpinner?.stop(true);
            toolSpinner = new JarvisSpinner('Summarizing tool output...');
            toolSpinner.start();
          },
          onFollowupEnd: () => {
            toolSpinner?.stop(true);
            toolSpinner = null;
          },
        });
      })()
    )
    .use(fridayActionMiddleware(fridayMailbox))
    .use(fileActionMiddleware(fileService))
    .use(memoryExtractionMiddleware(memoryStore, router, gbrainService))
    .use(taskExtractionMiddleware(taskStore, reminderStore, captureStore, router, jobQueue))
    .use(profileExtractionMiddleware(profileStore, router))
    .use(gbrainExtractionMiddleware(gbrainService));

  return {
    router,
    pipeline,
    memoryStore,
    profileStore,
    taskStore,
    fileService,
    webSearch,
    vectorStore,
    sessionStore,
    researchStore,
    researchEngine,
    gbrainService,
    jobQueue,
    jobRunner,
    telegram,
    fridayMailbox,
    handleFridayMessage,
    pendingApprovals,
    syncBossQueueToApprovals,
  };
}

// ─── Welcome Banner ───────────────────────────────────────────────────────────

const JARVIS_WORDMARK_RAW = [
  '  ███║  ███║  ████║  ██║██║ █████║  ████║',
  '  ═██║ ██╝██║ ██╝██║ ██║██║ ══█╝═╝ ██╝══╝',
  '   ██║ █████║ ████╝╝ ██║██║   █║   ═███║ ',
  '██║██║ ██╝██║ ██╝██║ ═███╝╝   █║    ══██║',
  '═███╝╝ ██║██║ ██║██║  ═█╝╝  █████║ ████╝╝',
  ' ═══╝  ══╝══╝ ══╝══╝   ═╝   ═════╝ ════╝ ',
];

const FRIDAY_WORDMARK_RAW = [
  '████║ ███║  ███║ ███║   ██║  █║ █║',
  '█╝══╝ █╝═█║ ═█╝╝ █╝═█║ █╝═█║ ═██╝╝',
  '███║  ███╝╝  █║  █║ █║ ████║  █╝╝ ',
  '█╝═╝  █╝═█║ ███║ ███╝╝ █╝═█║  █║  ',
  '═╝    ═╝ ═╝ ═══╝ ═══╝  ═╝ ═╝  ═╝  ',
];

function colorizeWordmarkLine(line: string, fill: string, shadow: string): string {
  let out = '';
  for (const ch of line) {
    if (ch === '█') out += `${fill}${ch}`;
    else if (ch === ' ') out += ch;
    else out += `${shadow}${ch}`;
  }
  return `${out}${c.reset}`;
}

function printCenteredWordmark(lines: string[], fill: string, shadow: string, subtitle: string) {
  const cols = process.stdout.columns || 80;
  const wordWidth = lines[0].length;
  const padWord = ' '.repeat(Math.max(0, Math.floor((cols - wordWidth) / 2)));
  const padSub = ' '.repeat(Math.max(0, Math.floor((cols - subtitle.length) / 2)));

  console.log();
  for (const line of lines) {
    console.log(`${padWord}${colorizeWordmarkLine(line, fill, shadow)}`);
  }
  console.log(`\n${padSub}${c.dim}${subtitle}${c.reset}\n`);
}

function printBanner() {
  printCenteredWordmark(
    JARVIS_WORDMARK_RAW,
    '\x1b[38;2;217;119;87m', // warm copper/amber
    '\x1b[38;2;122;74;52m',  // muted bronze shadow
    'Just A Rather Very Intelligent System'
  );
}

function printFridayBanner() {
  printCenteredWordmark(
    FRIDAY_WORDMARK_RAW,
    '\x1b[38;2;56;189;248m', // sky blue
    '\x1b[38;2;30;64;110m',  // deep slate-blue shadow
    'Female Replacement Intelligent Digital Assistant Youth'
  );
}

/**
 * Streams LLM output to terminal with rich support for reasoning/thoughts (<think> tags).
 * When reasoning tokens arrive, dims the output and indicates active reasoning matrix.
 * When actual response arrives, switches to bold cyan JARVIS banner.
 */
async function streamResponseWithReasoning(
  stream: AsyncGenerator<string>,
  spinner: JarvisSpinner,
  onToken?: (chunk: string) => void
): Promise<string> {
  let streamStarted = false;
  let inThink = false;
  let jarvisHeaderPrinted = false;
  let fullResponse = '';
  const md = new MarkdownStreamRenderer();

  const printHeader = () => {
    if (!jarvisHeaderPrinted) {
      process.stdout.write(`\n${c.cyan}${c.bold}JARVIS${c.reset}\n${c.dim}${'─'.repeat(40)}${c.reset}\n`);
      jarvisHeaderPrinted = true;
    }
  };

  for await (const rawChunk of stream) {
    if (!streamStarted) {
      spinner.stop(true);
      streamStarted = true;
    }
    fullResponse += rawChunk;
    onToken?.(rawChunk);

    let remaining = rawChunk;
    while (remaining.length > 0) {
      if (!inThink) {
        const thinkIndex = remaining.indexOf('<think>');
        if (thinkIndex !== -1) {
          const before = remaining.slice(0, thinkIndex);
          if (before) {
            printHeader();
            const rendered = md.push(before);
            if (rendered) process.stdout.write(rendered);
          }
          const flushed = md.flush();
          if (flushed) process.stdout.write(flushed);
          inThink = true;
          process.stdout.write(`\n${c.magenta}🧠 Deliberative Reasoning Matrix:${c.reset}\n${c.dim}`);
          remaining = remaining.slice(thinkIndex + 7);
        } else {
          printHeader();
          const rendered = md.push(remaining);
          if (rendered) process.stdout.write(rendered);
          remaining = '';
        }
      } else {
        const closeIndex = remaining.indexOf('</think>');
        if (closeIndex !== -1) {
          const thinkText = remaining.slice(0, closeIndex);
          process.stdout.write(thinkText);
          inThink = false;
          process.stdout.write(`${c.reset}\n`);
          printHeader();
          remaining = remaining.slice(closeIndex + 8);
        } else {
          process.stdout.write(remaining);
          remaining = '';
        }
      }
    }
  }

  const tail = md.flush();
  if (tail) process.stdout.write(tail);

  if (inThink) {
    process.stdout.write(`${c.reset}\n`);
  }

  if (!streamStarted) {
    spinner.stop(true);
    console.log(`\n${c.yellow}⚠️  No response received from model. Please verify provider status or try rephrasing.${c.reset}`);
  }
  process.stdout.write('\n\n');
  return fullResponse;
}

// ─── Interactive REPL Loop ────────────────────────────────────────────────────

async function runInteractiveRepl(initialVoiceMode = false) {
  printBanner();
  const cliLogs = new CliLogManager();
  cliLogs.install();
  const sys = await initJarvisSystem();
  void sys.fridayMailbox.touchCliHeartbeat();
  const cliHeartbeatTimer = setInterval(() => {
    void sys.fridayMailbox.touchCliHeartbeat(Date.now(), false);
  }, 60_000);
  cliHeartbeatTimer.unref?.();

  const bossSyncTimer = setInterval(() => {
    void sys.syncBossQueueToApprovals();
  }, 5000);
  bossSyncTimer.unref?.();

  let stopTelegramPolling: (() => void) | undefined;
  if (
    sys.telegram.isConfigured() &&
    sys.telegram.hasDefaultChat() &&
    process.env.TELEGRAM_POLLING_ENABLED !== 'false'
  ) {
    let telegramSessionId: string | null =
      sys.sessionStore.getAllSessions().find((s) => s.title === 'Telegram Chat')?.id ?? null;
    stopTelegramPolling = sys.telegram.startPolling(async ({ chatId, text, replyToMessageId, sentAt }) => {
      const bossAnswer = await sys.fridayMailbox.submitBossAnswer(text, replyToMessageId, sentAt);
      if (bossAnswer) {
        await sys.syncBossQueueToApprovals();
        await sys.telegram.sendMessage(bossAnswer.receipt, { chatId });
        console.log('[friday-link] Boss answered FRIDAY question via Telegram.');
        return;
      }

      if (/^\/answer(?:\s|$)/i.test(text)) {
        await sys.telegram.sendMessage('No matching pending question. Use /answer <question-id> <reply>.', { chatId });
        return;
      }
      if (text === '/start' || text === '/help') {
        await sys.telegram.sendMessage('JARVIS online. Reply directly to any question, or send a message to chat.', { chatId });
        return;
      }
      if (!telegramSessionId || !sys.sessionStore.getSession(telegramSessionId)) {
        telegramSessionId = sys.sessionStore.createSession('Telegram Chat').id;
      }
      const history = sys.sessionStore.getEffectiveHistory(telegramSessionId).messages;
      sys.sessionStore.appendMessage(telegramSessionId, { role: 'user', content: text });
      try {
        const result = await sys.pipeline.run(text, history, telegramSessionId);
        const reply = result.response?.trim() || 'No response generated.';
        sys.sessionStore.appendMessage(telegramSessionId, { role: 'assistant', content: reply });
        await sys.telegram.sendMessage(reply, { chatId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await sys.telegram.sendMessage(`Error: ${msg}`, { chatId });
      }
    });
  }
  const voice = new CliVoiceSession();
  const roam = new RoamController({ router: sys.router });
  const roamDesktop = new RoamDesktopClient();
  let targetClickTimer: ReturnType<typeof setTimeout> | null = null;
  let roamTurnInFlight = false;

  const runRoamTurn = async (mode: 'ask' | 'next', question?: string) => {
    if (roamTurnInFlight) return;
    roamTurnInFlight = true;
    if (targetClickTimer) {
      clearTimeout(targetClickTimer);
      targetClickTimer = null;
    }
    if (voice.isEnabled()) voice.stop();
    const spinner = new JarvisSpinner('Grounding Roam step...');
    spinner.start();
    try {
      let snapshot = null;
      if (roamDesktop.isAvailable()) {
        snapshot = await roamDesktop.capture();
        await roamDesktop.setState('thinking', 'Analyzing screen...').catch(() => {});
      }

      const step = mode === 'next'
        ? await roam.next(snapshot)
        : await roam.ask(question || 'Describe what is on screen', snapshot);
      spinner.stop(true);

      if (roamDesktop.isAvailable()) {
        await roamDesktop.showOverlay(step).catch(() => {});
      }
      if (voice.isEnabled() && step.caption) {
        voice.speakNotice(step.caption);
      }

      console.log(`\n${c.cyan}${c.bold}JARVIS (Roam):${c.reset} ${step.caption}`);
      if (step.highlight) {
        const r = step.highlight.screenRect;
        console.log(`  ${c.dim}Target: [${step.highlight.label}] @ (${r.x}, ${r.y}, ${r.width}×${r.height})${c.reset}`);
      }
      if (step.annotations && step.annotations.length > 0) {
        console.log(`  ${c.dim}Annotations: ${step.annotations.length} ink mark(s)${c.reset}`);
      }
      console.log(`  ${c.dim}State: ${step.state}${step.abstainedReason ? ` (${step.abstainedReason})` : ''}${c.reset}\n`);
    } catch (err: any) {
      spinner.stop(true);
      if (roamDesktop.isAvailable()) {
        await roamDesktop.setState('idle', 'Ready. Ask about anything on your screen.').catch(() => {});
      }
      console.log(`${c.red}✖ Roam error:${c.reset} ${err.message}\n`);
    } finally {
      roamTurnInFlight = false;
    }
  };

  roamDesktop.on('ask', ({ question }) => {
    if (!roam.isActive()) roam.enter();
    if (question?.trim()) void runRoamTurn('ask', question.trim());
  });
  roamDesktop.on('next', () => {
    if (roam.isActive()) void runRoamTurn('next');
  });
  roamDesktop.on('target_clicked', () => {
    if (!roam.isActive() || roamTurnInFlight) return;
    if (targetClickTimer) clearTimeout(targetClickTimer);
    targetClickTimer = setTimeout(() => {
      targetClickTimer = null;
      if (roam.isActive()) void runRoamTurn('next');
    }, 350);
  });
  roamDesktop.on('stop', () => {
    if (targetClickTimer) {
      clearTimeout(targetClickTimer);
      targetClickTimer = null;
    }
    if (voice.isEnabled()) voice.stop();
    roam.stopCurrentTurn();
    void roamDesktop.clearOverlay().catch(() => {});
  });
  roamDesktop.on('exit', () => {
    if (targetClickTimer) {
      clearTimeout(targetClickTimer);
      targetClickTimer = null;
    }
    if (voice.isEnabled()) voice.stop();
    roam.exit();
    void roamDesktop.exit().catch(() => {});
  });
  roamDesktop.on('window_invalidated', () => {
    roam.stopCurrentTurn();
    console.log(`\n${c.yellow}⚠ Selected window changed or closed — highlight cleared.${c.reset}`);
  });
  const createInput = () => readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  let rl = createInput();
  let terminalViewOpen = false;

  if (initialVoiceMode) {
    try {
      const caps = await voice.setEnabled(true);
      if (caps?.reachable) {
        console.log(`${c.green}🔊 Voice Mode active${c.reset} ${c.dim}(LuxTTS via ${caps.baseUrl}, ${caps.strategy})${c.reset}\n`);
      } else {
        console.log(`${c.yellow}🔊 Voice Mode enabled, but Voicebox is unreachable:${c.reset} ${c.dim}${caps?.error || 'Check VOICEBOX_URL'}${c.reset}\n`);
      }
    } catch (err) {
      console.log(`${c.yellow}⚠ Could not enable Voice Mode:${c.reset} ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  const session = sys.sessionStore.createSession('CLI Session');
  let history: Message[] = [];
  const inputHistory: string[] = [];
  let activeReasoningEffort: 'low' | 'medium' | 'high' | undefined = undefined;
  let lastChatModelLabel = 'ready';
  let lastSmartZonePct: number | null = null;
  let activeResearchCount = 0;
  let gitBranchText = '';
  let gitDirty = false;

  const refreshGitForTaskbar = () => {
    void getGitGroundTruth(resolveWorkspaceRoot(process.cwd()))
      .then((g) => {
        if (g.branch && g.branch !== 'unknown') {
          gitBranchText = g.branch;
          gitDirty = g.dirtyCount > 0;
        }
      })
      .catch(() => {});
  };
  refreshGitForTaskbar();
  const gitRefreshTimer = setInterval(refreshGitForTaskbar, 15_000);
  gitRefreshTimer.unref?.();

  const notified = new Map((await sys.researchEngine.listMissions(100))
    .map(mission => [mission.id, mission.status]));
  const researchNotifications = setInterval(() => {
    if (terminalViewOpen) return;
    void sys.researchEngine.listMissions(100).then(missions => {
      if (terminalViewOpen) return;
      activeResearchCount = missions.filter(
        (m) => m.status === 'pending' || m.status === 'in_progress' || m.status === 'stopping'
      ).length;
      for (const mission of missions) {
        const previous = notified.get(mission.id);
        notified.set(mission.id, mission.status);
        if (previous === mission.status) continue;
        if (mission.status === 'completed') printResearchText(`\nResearch completed · ${mission.id} · ${mission.reportPath ?? mission.topic}`);
        if (mission.status === 'failed') printResearchText(`\nResearch failed · ${mission.id} · ${mission.error ?? mission.topic}`);
      }
    }).catch(error => console.error(String(error)));
  }, 2500);
  researchNotifications.unref();

  const taskbar = new TerminalTaskbar(() => {
    const bg = '\x1b[48;2;15;30;52m';
    const sep = `\x1b[38;2;71;85;105m│`;
    const n = sys.pendingApprovals.length;
    const branchPill = gitBranchText
      ? gitDirty
        ? `\x1b[38;2;251;191;36m ⎇ ${gitBranchText}* `
        : `\x1b[38;2;148;163;184m ⎇ ${gitBranchText} `
      : '';
    const bossQuestionCount = sys.pendingApprovals.filter((p) => p.kind === 'awaiting_boss').length;
    const approvalPill =
      n > 0
        ? bossQuestionCount === n
          ? `\x1b[48;2;14;116;144m\x1b[97m\x1b[1m ✉ ${n} Q (Ctrl+A) \x1b[22m${bg}`
          : `\x1b[48;2;180;115;16m\x1b[30m\x1b[1m ⚡ ${n} (Ctrl+A) \x1b[22m${bg}`
        : '';
    const pausedMailPill = sys.fridayMailbox.isPaused()
      ? `\x1b[38;2;251;191;36m ⏸ ✉ `
      : '';
    const roamPill = roam.isActive() ? `\x1b[96m ● ROAM ` : '';
    const reasonLabel =
      activeReasoningEffort === 'high'
        ? 'HI'
        : activeReasoningEffort === 'medium'
          ? 'MED'
          : activeReasoningEffort === 'low'
            ? 'LOW'
            : '';
    const reasonPill = reasonLabel
      ? `\x1b[48;2;88;28;135m\x1b[97m\x1b[1m ${reasonLabel} \x1b[22m${bg}`
      : '';

    const left = [
      `\x1b[48;2;14;116;144m\x1b[97m\x1b[1m ● JARVIS \x1b[22m${bg}`,
      branchPill,
      `${sep}\x1b[96m ${lastChatModelLabel} `,
      reasonPill,
      approvalPill,
      pausedMailPill,
      roamPill,
      `${sep} \x1b[38;2;94;234;212m✉\x1b[38;2;148;163;184m Ctrl+F ${sep} \x1b[38;2;186;230;253m/roam `,
    ]
      .filter(Boolean)
      .join('');

    const rightParts: string[] = [];
    if (activeResearchCount > 0) {
      rightParts.push(`\x1b[38;2;56;189;248m◎ ${activeResearchCount}`);
    }
    if (lastSmartZonePct !== null) {
      const szColor =
        lastSmartZonePct > 80
          ? '\x1b[38;2;248;113;113m'
          : lastSmartZonePct >= 60
            ? '\x1b[38;2;251;191;36m'
            : '\x1b[38;2;74;222;128m';
      rightParts.push(`${szColor}SZ ${lastSmartZonePct}%`);
    }
    if (voice.isEnabled()) {
      rightParts.push(`\x1b[92m♪ VOICE`);
    }
    const now = new Date();
    const h24 = now.getHours();
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 || 12;
    const mm = String(now.getMinutes()).padStart(2, '0');
    rightParts.push(`\x1b[38;2;203;213;225m◷ ${h12}:${mm} ${ampm}`);

    return { left, right: `${rightParts.join('  ')} \x1b[0m`, bgAnsi: bg };
  });
  taskbar.start();

  while (true) {
    const voiceBadge = voice.isEnabled() ? `${c.green}🔊 ${c.reset}` : '';
    const promptLabel = `${voiceBadge}${c.cyan}${c.bold}jarvis${c.reset} ${c.gray}❯${c.reset} `;
    rl.close();
    const rawInput = await promptWithAutocomplete(promptLabel, inputHistory, {
      onEmptyCtrlHotkey: (keyName) => {
        if (keyName === 'a' && sys.pendingApprovals.length > 0) return '/approve';
        if (keyName === 'f') return '/friday panel';
        return null;
      },
    });
    rl = createInput();
    void sys.fridayMailbox.touchCliHeartbeat();
    if (rawInput === null) {
      break; // Ctrl+C / EOF
    }

    const trimmed = rawInput.trim();
    if (!trimmed) continue;
    if (inputHistory[inputHistory.length - 1] !== trimmed) {
      inputHistory.push(trimmed);
      if (inputHistory.length > 200) inputHistory.shift();
    }

    // ── Roam Mode Dispatch (/roam, "JARVIS, let's roam", or active Roam turns) ─
    const roamCmd = parseRoamInput(trimmed, roam.isActive());
    if (roamCmd) {
      if (roamCmd.kind === 'enter') {
        roam.enter();
        const st = roam.getStatus();
        if (roamDesktop.isAvailable()) {
          await roamDesktop.setState('idle', 'All displays ready. Ask about anything on your screen.').catch(() => {});
          console.log(`\n${c.cyan}${c.bold}Roam Mode Active${c.reset} ${c.dim}(all screens · HUD orb online · model: ${st.targetModel})${c.reset}`);
        } else {
          console.log(`\n${c.cyan}${c.bold}Roam Mode Active${c.reset} ${c.dim}(read-only · in-memory · model: ${st.targetModel})${c.reset}`);
        }
        console.log(`  ${c.dim}Ask a question, or type${c.reset} ${c.yellow}/roam status${c.reset}${c.dim},${c.reset} ${c.yellow}/roam pick${c.reset}${c.dim},${c.reset} ${c.yellow}/roam next${c.reset}${c.dim},${c.reset} ${c.yellow}/roam stop${c.reset}${c.dim},${c.reset} ${c.yellow}/roam off${c.reset}\n`);
        continue;
      }
      if (roamCmd.kind === 'pick') {
        if (!roamDesktop.isAvailable()) {
          console.log(`${c.yellow}Desktop companion not available — using text mode.${c.reset}\n`);
          continue;
        }
        const picked = await roamDesktop.pickWindow().catch(() => ({ cancelled: true }));
        if (!picked.cancelled && 'windowTitle' in picked && picked.windowTitle) {
          console.log(`${c.cyan}✓ Roam scope:${c.reset} ${picked.windowTitle}\n`);
        } else {
          console.log(`${c.dim}Scope unchanged.${c.reset}\n`);
        }
        continue;
      }
      if (roamCmd.kind === 'status') {
        const st = roam.getStatus();
        const desktopSt = roamDesktop.isAvailable() ? await roamDesktop.status().catch(() => null) : null;
        console.log(`\n${c.bold}Roam Status:${c.reset}`);
        console.log(`  • Active:       ${c.cyan}${st.active ? 'yes' : 'no'}${c.reset}`);
        console.log(`  • Companion:    ${c.cyan}${roamDesktop.isAvailable() ? 'macOS JarvisRoam.app' : 'unavailable (text mode)'}${c.reset}`);
        if (desktopSt) {
          console.log(`  • Permissions:  Screen=${desktopSt.screenRecordingGranted ? 'ok' : 'needed'} · AX=${desktopSt.accessibilityGranted ? 'ok' : 'optional'}`);
        }
        console.log(`  • Window:       ${c.cyan}${desktopSt?.selectedWindow?.windowTitle ?? st.selectedWindow?.windowTitle ?? 'none (text fallback)'}${c.reset}`);
        console.log(`  • Model Route:  ${c.cyan}${st.targetModel}${c.reset} (cloud vision: ${st.allowCloudVision ? 'approved' : 'off'})`);
        console.log(`  • Steps:        ${c.cyan}${st.stepCount}${c.reset} (in-flight: ${st.inFlight})\n`);
        continue;
      }
      if (roamCmd.kind === 'stop') {
        roam.stopCurrentTurn();
        await roamDesktop.clearOverlay().catch(() => {});
        console.log(`${c.yellow}⏹ Roam turn cancelled and marks cleared.${c.reset}\n`);
        continue;
      }
      if (roamCmd.kind === 'cloud') {
        roam.setAllowCloudVision(roamCmd.enabled);
        console.log(`${c.cyan}Roam cloud vision:${c.reset} ${roamCmd.enabled ? `${c.green}ON${c.reset}` : `${c.yellow}OFF (AX/text only)${c.reset}`}\n`);
        continue;
      }
      if (roamCmd.kind === 'off') {
        roam.exit();
        await roamDesktop.exit().catch(() => {});
        console.log(`${c.dim}✓ Exited Roam mode. Transient state cleared.${c.reset}\n`);
        continue;
      }

      await runRoamTurn(roamCmd.kind === 'next' ? 'next' : 'ask', roamCmd.kind === 'question' ? roamCmd.question : undefined);
      continue;
    }

    if (roam.isActive() && !trimmed.startsWith('/')) {
      await runRoamTurn('ask', trimmed);
      continue;
    }

    let activeQuery = trimmed;
    let queryEffort: 'low' | 'medium' | 'high' | undefined = activeReasoningEffort;

    // ── Deep Investigation Prefix /deep <query> ──────────────────────────────
    if (trimmed.startsWith('/deep ')) {
      activeQuery = trimmed.slice(6).trim();
      queryEffort = 'high';
      console.log(`\n${c.magenta}🧠 Deep Reasoning Matrix Engaged${c.reset} ${c.dim}(reasoning_effort: high)${c.reset}\n`);
    } else if (trimmed === '/ask' || trimmed.startsWith('/ask ')) {
      let askTopic = trimmed.slice(4).trim();
      if (!askTopic) {
        askTopic = (await rl.question(`${c.brightCyan}What should JARVIS clarify & plan?${c.reset} ${c.dim}(or type "demo"):${c.reset} `)).trim();
      }
      if (!askTopic) continue;

      if (askTopic.toLowerCase() === 'demo') {
        rl.close();
        const demoRl = createInput();
        try {
          await handleSlashCommand('/ask', sys, demoRl, history, undefined, cliLogs, voice);
        } finally {
          demoRl.close();
          rl = createInput();
        }
        continue;
      }

      activeQuery = `Before answering or implementing, ask me 1 to 3 concise clarifying questions using an \`\`\`ask_question block so I can choose my preferences first.\n\nRequest: ${askTopic}`;
    } else if (trimmed === '/mic') {
      try {
        const transcribed = await voice.recordAndTranscribe(rl);
        if (!transcribed) {
          console.log(`${c.yellow}No speech detected.${c.reset}\n`);
          continue;
        }
        console.log(`${c.dim}You:${c.reset} ${transcribed}`);
        activeQuery = transcribed;
      } catch (err) {
        console.log(`${c.red}Mic error:${c.reset} ${err instanceof Error ? err.message : String(err)}\n`);
        continue;
      }
    } else if (trimmed.startsWith('/')) {
      const dashboard = researchDashboardCommand(trimmed);
      const view = isResearchDocumentHelp(trimmed) ? showResearchDocumentHelp
        : dashboard ? () => showResearchDashboard(sys.researchEngine, dashboard.id) : undefined;
      if (view && canUseTerminalView()) {
        terminalViewOpen = true;
        rl.close();
        try {
          await view();
        } catch (error) {
          console.error(String(error));
        } finally {
          terminalViewOpen = false;
          rl = createInput();
        }
        continue;
      }
      const handled = await handleSlashCommand(trimmed, sys, rl, history, {
        getReasoning: () => activeReasoningEffort,
        setReasoning: val => { activeReasoningEffort = val; },
      }, cliLogs, voice);
      if (handled === 'EXIT') break;
      if (handled === 'CLEARED') history = [];
      continue;
    }

    // ── Run Query Through Pipeline with Marvel Spinner ───────────────────────
    cliLogs.beginTurn();
    const spinner = new JarvisSpinner(
      queryEffort === 'high' ? 'Engaging deep deliberative reasoning matrix...' : undefined
    );
    spinner.start();

    try {
      const ctx = await sys.pipeline.buildContext(activeQuery, history);

      // Stream response to terminal with designated reasoning effort
      const stream = sys.router.stream(
        ctx.messages,
        queryEffort ? { reasoningEffort: queryEffort, taskHint: queryEffort === 'high' ? 'reasoning' : undefined } : undefined
      );

      if (voice.isEnabled()) voice.beginTurn();
      const fullResponse = await streamResponseWithReasoning(
        stream,
        spinner,
        voice.isEnabled() ? (chunk) => voice.pushToken(chunk) : undefined
      );
      if (voice.isEnabled()) voice.endStream();
      const usedMain = sys.router.getLastUsedProvider();
      if (usedMain) lastChatModelLabel = `${usedMain.providerId}/${usedMain.modelId}`;
      if (ctx.metadata.contextBudget?.utilizationPct !== undefined) {
        lastSmartZonePct = ctx.metadata.contextBudget.utilizationPct;
      }
      cliLogs.endTurn();

      if (!cliLogs.isLiveMode()) {
        const { summaryLine, faultLines } = cliLogs.formatTurnSummary();
        const budget = ctx.metadata.contextBudget;
        const budgetTag = budget
          ? ` ${c.dim}·${c.reset} ${budget.inDumbZone ? c.red : c.dim}Smart-Zone ${budget.utilizationPct}%${c.reset}`
          : '';
        const ttfaMs = voice.getLastTtfaMs();
        const voiceTag = voice.isEnabled() && ttfaMs !== null
          ? ` ${c.dim}·${c.reset} ${c.green}🔊 ${(ttfaMs / 1000).toFixed(2)}s TTFA${c.reset}`
          : '';
        console.log(`${summaryLine}${budgetTag}${voiceTag} ${c.dim}(/logs for trace)${c.reset}`);
        for (const f of faultLines) {
          console.log(f);
        }
        console.log();
      }

      // ── Interactive Tabbed Question Form (AskUserQuestion) ──────────────────
      const questionRegex = /```ask_question\s*\n([\s\S]*?)\n```/;
      const questionMatch = fullResponse.match(questionRegex);

      if (questionMatch) {
        try {
          const payload = JSON.parse(questionMatch[1]);
          if (payload.questions && Array.isArray(payload.questions) && payload.questions.length > 0) {
            if (voice.hasPendingAudio()) {
              await voice.waitForPlayback(rl, `${c.dim}🔊 Speaking... press Enter to open form${c.reset}`);
            }
            rl.close();
            let decisions: Record<string, string | string[]> = {};
            try {
              decisions = await askUserQuestion(payload.questions);
            } finally {
              rl = createInput();
            }

            if (Object.keys(decisions).length > 0) {
              let decisionMsg = 'I have submitted the following design decisions:\n';
              for (const [k, v] of Object.entries(decisions)) {
                decisionMsg += `- ${k}: ${Array.isArray(v) ? v.join(', ') : v}\n`;
              }
              decisionMsg += '\nContinue within the scope of my original request.';

              // Send decisions back to the LLM turn
              history.push({ role: 'user', content: activeQuery });
              history.push({ role: 'assistant', content: fullResponse });
              history.push({ role: 'user', content: decisionMsg });

              const followUpSpinner = new JarvisSpinner('Synthesizing implementation with chosen specifications...');
              followUpSpinner.start();

              const followUpCtx = await sys.pipeline.buildContext(decisionMsg, history);
              const followUpStream = sys.router.stream(
                followUpCtx.messages,
                queryEffort ? { reasoningEffort: queryEffort, taskHint: queryEffort === 'high' ? 'reasoning' : undefined } : undefined
              );

              if (voice.isEnabled()) voice.beginTurn();
              const followUpResponse = await streamResponseWithReasoning(
                followUpStream,
                followUpSpinner,
                voice.isEnabled() ? (chunk) => voice.pushToken(chunk) : undefined
              );
              if (voice.isEnabled()) voice.endStream();

              history.push({ role: 'assistant', content: followUpResponse });
              sys.sessionStore.appendMessage(session.id, { role: 'user', content: decisionMsg });
              sys.sessionStore.appendMessage(session.id, { role: 'assistant', content: followUpResponse });

              followUpCtx.response = followUpResponse;
              await sys.pipeline.runPostLlm(followUpCtx);
              if (followUpCtx.metadata.mailboxReceipts?.length) console.log(followUpCtx.metadata.mailboxReceipts.join('\n'));

              if (followUpCtx.metadata.fileCreated) {
                const f = followUpCtx.metadata.fileCreated as any;
                console.log(`${c.green}✓ ${f.type === 'pdf' ? 'PDF compiled' : 'File saved'}:${c.reset} ${c.cyan}${f.path}${c.reset} (${(f.size / 1024).toFixed(1)} KB)\n`);
                voice.speakNotice(`Saved ${basename(f.path)}.`);
              }
              await voice.waitForPlayback(rl, `${c.dim}🔊 Speaking... press Enter to skip${c.reset}`);
              continue;
            }
          }
        } catch (e: any) {
          console.warn(`[question-form] Error processing question payload: ${e.message}`);
        }
      }

      // Update Session & History
      history.push({ role: 'user', content: activeQuery });
      history.push({ role: 'assistant', content: fullResponse });
      sys.sessionStore.appendMessage(session.id, { role: 'user', content: activeQuery });

      // Run post-LLM extraction, tool execution & file/PDF creation
      ctx.response = fullResponse;
      rl.pause();
      try {
        await sys.pipeline.runPostLlm(ctx);
        if (ctx.metadata.mailboxReceipts?.length) {
          console.log(ctx.metadata.mailboxReceipts.join('\n'));
          history[history.length - 1].content = ctx.response ?? fullResponse;
        }
      } finally {
        rl.resume();
        sys.sessionStore.appendMessage(session.id, { role: 'assistant', content: ctx.response ?? fullResponse });
      }

      if (Array.isArray(ctx.metadata.toolResults) && ctx.metadata.toolResults.length > 0) {
        const results = ctx.metadata.toolResults as Array<{ tool: string; ok: boolean; denied?: boolean; tier: string; exitCode?: number }>;
        const summary = results
          .map((r) => {
            const icon = r.denied ? `${c.yellow}⛔` : r.ok ? `${c.green}✓` : `${c.red}✖`;
            const lbl = r.denied ? `denied (${r.tier})` : r.ok ? 'ok' : `exit ${r.exitCode ?? 1}`;
            return `${icon} ${r.tool}${c.reset} ${c.dim}(${lbl})${c.reset}`;
          })
          .join(` ${c.dim}·${c.reset} `);
        console.log(`\n${summary}`);
        const finalText = typeof ctx.metadata.toolFinalResponse === 'string' ? ctx.metadata.toolFinalResponse.trim() : '';
        if (finalText) {
          console.log(`\n${c.cyan}${c.bold}JARVIS${c.reset}\n${renderMarkdownToAnsi(finalText)}\n`);
          history[history.length - 1] = { role: 'assistant', content: finalText };
          sys.sessionStore.appendMessage(session.id, { role: 'assistant', content: finalText });
          if (voice.isEnabled()) voice.speakNotice(finalText);
        }
      }

      if (ctx.metadata.fileCreated) {
        const f = ctx.metadata.fileCreated as any;
        console.log(`${c.green}✓ ${f.type === 'pdf' ? 'PDF compiled' : 'File saved'}:${c.reset} ${c.cyan}${f.path}${c.reset} (${(f.size / 1024).toFixed(1)} KB)\n`);
        voice.speakNotice(`Saved ${basename(f.path)}.`);
      }

      await voice.waitForPlayback(rl, `${c.dim}🔊 Speaking... press Enter to skip${c.reset}`);

    } catch (err: any) {
      voice.stop();
      cliLogs.endTurn();
      spinner.stop(true);
      console.log(`\n${c.red}✖ Error:${c.reset} ${err.message}\n`);
    }
  }

  stopTelegramPolling?.();
  clearInterval(cliHeartbeatTimer);
  clearInterval(bossSyncTimer);
  taskbar.stop();
  voice.stop();
  roam.exit();
  await roamDesktop.exit().catch(() => {});
  cliLogs.uninstall();
  clearInterval(gitRefreshTimer);
  clearInterval(researchNotifications);
  rl.close();
  console.log(`\n${c.gray}Good day, sir.${c.reset}`);
  process.exit(0);
}

// ─── Slash Commands Handler ───────────────────────────────────────────────────

async function handleSlashCommand(
  cmdLine: string,
  sys: Awaited<ReturnType<typeof initJarvisSystem>>,
  rl: readline.Interface,
  _history: Message[],
  reasoningControls?: {
    getReasoning: () => 'low' | 'medium' | 'high' | undefined;
    setReasoning: (val: 'low' | 'medium' | 'high' | undefined) => void;
  },
  cliLogs?: CliLogManager,
  voice?: CliVoiceSession
): Promise<string | void> {
  const [cmd, ...args] = cmdLine.split(' ');
  const rest = args.join(' ').trim();

  switch (cmd.toLowerCase()) {
    case '/exit':
    case '/quit':
      return 'EXIT';

    case '/clear':
      console.clear();
      printBanner();
      console.log(`${c.green}✓ Session history cleared.${c.reset}\n`);
      return 'CLEARED';

    case '/context': {
      const budget = sys.router.getEffectiveBudget('general');
      const codingBudget = sys.router.getEffectiveBudget('coding');
      const historyTokens = Math.ceil(_history.reduce((a, m) => a + m.content.length, 0) / 4);
      const pct = Math.round((historyTokens / budget.effectiveSmartBudget) * 100);
      console.log(`\n${c.bold}Context Smart-Zone Telemetry:${c.reset}`);
      console.log(`  • Active Model (general): ${c.cyan}${budget.providerId}/${budget.modelId}${c.reset} (smart budget: ${budget.effectiveSmartBudget} tok / window: ${budget.contextWindow} tok)`);
      console.log(`  • Active Model (coding):  ${c.cyan}${codingBudget.providerId}/${codingBudget.modelId}${c.reset} (smart budget: ${codingBudget.effectiveSmartBudget} tok)`);
      console.log(`  • History Size:           ${c.cyan}${_history.length} turns (~${historyTokens} tok, ${pct}% of smart budget)${c.reset}${pct > 100 ? ` ${c.red}⚠ DUMB-ZONE${c.reset}` : ''}\n`);
      break;
    }

    case '/compact': {
      if (_history.length < 2) {
        console.log(`${c.yellow}Nothing to compact yet (${_history.length} turns in history).${c.reset}\n`);
        break;
      }
      const existingIdx = _history.findIndex((m) => m.role === 'system' && m.content.startsWith(COMPACTION_HEADER));
      const existingSummary = existingIdx >= 0
        ? _history[existingIdx].content.replace(COMPACTION_HEADER, '').trim()
        : undefined;
      const toCompact = _history.filter((_, idx) => idx !== existingIdx);
      const beforeTok = Math.ceil(toCompact.reduce((a, m) => a + m.content.length, 0) / 4);
      console.log(`${c.dim}Compacting ${toCompact.length} turns (~${beforeTok} tokens)...${c.reset}`);
      try {
        const summary = await compactMessagesWithLLM(sys.router, toCompact, existingSummary, rest || undefined);
        const afterTok = Math.ceil(summary.length / 4);
        _history.length = 0;
        _history.push({ role: 'system', content: `${COMPACTION_HEADER}\n${summary}` });
        console.log(`${c.green}✓ Compacted ~${beforeTok} → ~${afterTok} tokens.${c.reset}\n`);
      } catch (err) {
        console.log(`${c.red}Compaction failed:${c.reset} ${err instanceof Error ? err.message : String(err)}\n`);
      }
      break;
    }

    // ── Long-Running Autonomous Background Research Engine ─────────────────
    case '/research':
    case '/bg': {
      await handleResearchCommand(rest, sys.researchEngine);
      break;
    }

    // ── Reasoning Engine Effort Control ──────────────────────────────────────
    case '/reason': {
      const mode = rest.toLowerCase();
      if (!mode) {
        const current = reasoningControls?.getReasoning() ?? 'auto (SmartRouter adaptive)';
        console.log(`\n${c.bold}Reasoning Engine Configuration:${c.reset}`);
        console.log(`  • Active Level: ${c.cyan}${current}${c.reset}`);
        console.log(`  • Usage:        ${c.yellow}/reason high${c.reset} | ${c.yellow}/reason medium${c.reset} | ${c.yellow}/reason low${c.reset} | ${c.yellow}/reason auto${c.reset}\n`);
        break;
      }
      if (mode === 'high' || mode === 'medium' || mode === 'low') {
        reasoningControls?.setReasoning(mode);
        console.log(`${c.green}✓ Reasoning effort set to:${c.reset} ${c.bold}${mode.toUpperCase()}${c.reset} (Allocating extended deliberation tokens)\n`);
      } else if (mode === 'auto') {
        reasoningControls?.setReasoning(undefined);
        console.log(`${c.green}✓ Reasoning effort reset to:${c.reset} ${c.bold}AUTO${c.reset} (SmartRouter will select dynamically per task)\n`);
      } else {
        console.log(`${c.yellow}Invalid option. Use:${c.reset} /reason [high | medium | low | auto]\n`);
      }
      break;
    }

    // ── Signature Feature 2: Ephemeral Side Questions with /btw ──────────────
    case '/btw': {
      let sideQuestion = rest;
      if (!sideQuestion) {
        sideQuestion = (await rl.question(`${c.magenta}${c.bold}Side question (/btw):${c.reset} `)).trim();
      }
      if (!sideQuestion) break;

      const spinner = new JarvisSpinner('Inquiring with Friday on subterranean backup channels...');
      spinner.start();

      try {
        const sidePrompt = `You are J.A.R.V.I.S., a witty, highly intelligent British AI assistant. Answer this brief side question concisely, directly, and with dry British wit. Keep it under 3 sentences:\n\nQuestion: "${sideQuestion}"`;
        const answer = await sys.router.chat([
          { role: 'system', content: 'You are J.A.R.V.I.S., a witty, highly intelligent British AI assistant.' },
          { role: 'user', content: sidePrompt },
        ], { taskHint: 'quick', maxTokens: 256 });

        spinner.stop(true);
        renderEphemeralAside(sideQuestion, answer);
      } catch (e: any) {
        spinner.stop(true);
        console.log(`${c.red}Ephemeral query failed:${c.reset} ${e.message}\n`);
      }
      break;
    }

    // ── Signature Feature 1 Demo: Interactive Tabbed Form Wizard ─────────────
    case '/ask': {
      rl.pause();
      const sampleQuestions: QuestionTab[] = [
        {
          id: 'architecture',
          title: 'Architecture',
          question: 'Which architecture pattern do you prefer for this feature?',
          options: [
            'Modular Service Architecture (Recommended for JARVIS)',
            'Single-file micro-module',
            'Event-driven reactive pipeline',
            'Layered Clean Architecture',
          ],
          is_multi_select: false,
        },
        {
          id: 'storage',
          title: 'Storage Engine',
          question: 'Where should persistent records be stored?',
          options: [
            'SQLite with WAL mode (Recommended)',
            'LanceDB Vector Store',
            'JSON flat file',
          ],
          is_multi_select: false,
        },
        {
          id: 'capabilities',
          title: 'Capabilities',
          question: 'Select additional capabilities to enable for this task:',
          options: [
            'Real-time Web Search citations',
            'Obsidian Vault Knowledge RAG',
            'Automated PDF Compilation',
            'Voice Synthesis telemetry',
          ],
          is_multi_select: true,
        },
      ];

      await askUserQuestion(sampleQuestions);
      rl.resume();
      break;
    }

    case '/brain': {
      if (!sys.gbrainService) {
        console.log(`${c.yellow}GBrain is disabled.${c.reset} Set ${c.cyan}GBRAIN_ENABLED=true${c.reset} in packages/api/.env.\n`);
        break;
      }
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /brain <query> | /brain recall [entity] | /brain remember <fact>\n`);
        break;
      }
      try {
        if (rest.startsWith('recall')) {
          const entity = rest.slice('recall'.length).trim() || undefined;
          const out = await sys.gbrainService.recall(entity);
          console.log(out ? `\n${out}\n` : `\n${c.dim}No matching facts in GBrain.${c.reset}\n`);
        } else if (rest.startsWith('remember ')) {
          const fact = rest.slice('remember '.length).trim();
          await sys.gbrainService.remember(fact, { entity: 'user', provenance: 'jarvis-cli', contentOrigin: 'user_said' });
          console.log(`${c.green}✓ Remembered in GBrain:${c.reset} ${fact}\n`);
        } else {
          const out = await sys.gbrainService.query(rest, { limit: 6, detail: 'low', tokenBudget: 1800 });
          console.log(out ? `\n${out}\n` : `\n${c.dim}No matching pages or facts in GBrain.${c.reset}\n`);
        }
      } catch (err) {
        console.log(`${c.red}GBrain error:${c.reset} ${err instanceof Error ? err.message : String(err)}\n`);
      }
      break;
    }

    case '/logs': {
      if (!cliLogs) {
        console.log(`${c.dim}Log manager unavailable in non-interactive mode.${c.reset}\n`);
        break;
      }
      const sub = rest.toLowerCase();
      if (sub === 'live') {
        cliLogs.setLiveMode(!cliLogs.isLiveMode());
        console.log(`${c.cyan}Live logs:${c.reset} ${cliLogs.isLiveMode() ? `${c.green}ON (verbose)${c.reset}` : `${c.dim}OFF (compressed)${c.reset}`}\n`);
        break;
      }
      const entries = sub === 'bg' ? cliLogs.getBackgroundLogs() : cliLogs.getLastTurnLogs();
      const label = sub === 'bg' ? 'Background Extraction Logs' : 'Last Turn Trace';
      console.log(`\n${c.bold}${label}:${c.reset}`);
      if (entries.length === 0) {
        console.log(`  ${c.dim}(no logs recorded yet)${c.reset}\n`);
        break;
      }
      for (const e of entries) {
        const time = new Date(e.timestamp).toLocaleTimeString();
        const color = e.level === 'error' ? c.red : e.level === 'warn' ? c.yellow : c.dim;
        console.log(`  ${c.dim}${time}${c.reset} ${color}[${e.tag}] ${e.message}${c.reset}`);
      }
      console.log();
      break;
    }

    case '/voice': {
      const session = voice ?? new CliVoiceSession();
      const parts = rest.split(/\s+/).filter(Boolean);
      const sub = (parts[0] || '').toLowerCase();

      if (sub === 'status') {
        const caps = await session.refreshStatus();
        console.log(`\n${c.bold}Voice Mode Telemetry:${c.reset}`);
        console.log(`  • Voice Mode:   ${session.isEnabled() ? `${c.green}ON${c.reset}` : `${c.dim}OFF${c.reset}`}`);
        console.log(`  • Voicebox URL: ${c.cyan}${caps.baseUrl || '(not configured)'}${c.reset}`);
        console.log(`  • Reachable:    ${caps.reachable ? `${c.green}Yes${c.reset}` : `${c.red}No${c.reset} ${c.dim}(${caps.error || 'offline'})${c.reset}`}`);
        console.log(`  • Profile ID:   ${c.cyan}${session.voicebox.getProfileId() || '(missing)'}${c.reset}`);
        console.log(`  • Engine:       ${c.cyan}${session.voicebox.getEngine()}${c.reset} (${caps.strategy})`);
        const ttfa = session.getLastTtfaMs();
        if (ttfa !== null) {
          console.log(`  • Last TTFA:    ${c.cyan}${(ttfa / 1000).toFixed(2)}s${c.reset}`);
        }
        console.log();
        break;
      }

      if (sub === 'test') {
        const sample = parts.slice(1).join(' ').trim() || 'Voice calibration complete. All systems are online, sir.';
        if (!session.voicebox.isConfigured()) {
          console.log(`${c.red}✖ Voicebox is not configured.${c.reset} Set VOICEBOX_USE_LOCAL=true and VOICEBOX_PROFILE_ID in .env.\n`);
          break;
        }
        const wasEnabled = session.isEnabled();
        if (!wasEnabled) await session.setEnabled(true);
        console.log(`${c.dim}Synthesizing test phrase via LuxTTS...${c.reset}`);
        session.speakNotice(sample);
        await session.waitForPlayback(rl, `${c.dim}🔊 Speaking test... press Enter to skip${c.reset}`);
        if (!wasEnabled) await session.setEnabled(false);
        break;
      }

      const targetState = sub === 'on' ? true : sub === 'off' ? false : !session.isEnabled();
      try {
        const caps = await session.setEnabled(targetState);
        if (targetState) {
          if (caps?.reachable) {
            console.log(`${c.green}🔊 Voice Mode ON${c.reset} ${c.dim}(LuxTTS via ${caps.baseUrl}, ${caps.strategy})${c.reset}\n`);
          } else {
            console.log(`${c.yellow}🔊 Voice Mode ON (Voicebox unreachable):${c.reset} ${c.dim}${caps?.error || 'Check local server'}${c.reset}\n`);
          }
        } else {
          console.log(`${c.dim}🔇 Voice Mode OFF.${c.reset}\n`);
        }
      } catch (err) {
        console.log(`${c.red}Voice Mode error:${c.reset} ${err instanceof Error ? err.message : String(err)}\n`);
      }
      break;
    }

    case '/help':
      console.log(`
${c.bold}Signature Agent Capabilities:${c.reset}
  ${c.brightGreen}/research <topic>${c.reset}          Start a background research mission
  ${c.brightGreen}/research -d <topic>${c.reset}       Investigate until the evidence is sufficient or leads are exhausted
  ${c.brightGreen}/research -d --action-plan <topic>${c.reset}  Research a practical plan with projects and milestones
  ${c.brightGreen}/research rebuild <id>${c.reset}     Rebuild a final briefing using saved evidence
  ${c.brightGreen}/research dashboard [id]${c.reset}   Open the interactive research monitor
  ${c.brightGreen}/research status [id]${c.reset}      Inspect progress, steps, findings, and model usage
  ${c.brightGreen}/research list${c.reset}             List all recent background research sessions
  ${c.brightGreen}/research pause|resume <id>${c.reset}  Pause or resume a research mission
  ${c.brightGreen}/research stop <id>${c.reset}        Stop and publish the latest checkpoint
  ${c.brightGreen}/research report <id>${c.reset}      Read the report or current findings
  ${c.brightGreen}/research publish <id>${c.reset}     Export a paused, stopped, or completed briefing
  ${c.brightGreen}/research diagnose <id> [--trace]${c.reset} Inspect source failures, branch decisions, and model calls
  ${c.brightGreen}/research steer <id> <instruction>${c.reset}  Redirect a deep mission
  ${c.brightGreen}/research fact-check <id> <claim>${c.reset}    Recheck a finding with original sources
  ${c.brightGreen}/research sources <id> [source]${c.reset}      Inspect retrieved sources
  ${c.brightGreen}/research reopen <id> [instruction]${c.reset}  Continue a finished deep mission
  ${c.brightGreen}/research doc <operation> <id>${c.reset}      List, create, edit, merge, trim, or export research documents
  ${c.brightGreen}/research doc help${c.reset}        Open the tabbed guide to research document commands
  ${c.magenta}/reason [low|med|high|auto]${c.reset} Adjust reasoning effort & thinking token depth
  ${c.magenta}/deep <query>${c.reset}              Run query with deep analytical investigation and maximum reasoning
  ${c.brightCyan}/roam [question|status|off]${c.reset} Enter read-only screen-guide mode ("JARVIS, let's roam")
  ${c.magenta}/btw <question>${c.reset}           Ephemeral side question in a floating card (leaves main context clean)
  ${c.brightCyan}/ask${c.reset}                      Launch interactive tabbed design decision form wizard
  ${c.brightCyan}/voice [on|off|status|test]${c.reset} Toggle streaming LuxTTS voice playback (or --voice on startup)
  ${c.brightCyan}/mic${c.reset}                      Record voice prompt via mic and transcribe via Voicebox
  ${c.yellow}/help${c.reset}                     Show this command guide
  ${c.yellow}/status${c.reset}                   Check system telemetry, LLM routing & memory stores
  ${c.yellow}/context${c.reset}                  Show smart-zone token budget & history utilization
  ${c.yellow}/compact [focus]${c.reset}          Intentionally compact history into a clean checkpoint
  ${c.yellow}/logs [bg|live]${c.reset}           Inspect compressed turn trace, background logs, or toggle live mode
  ${c.yellow}/jobs${c.reset}                     Inspect background job queue & pending tasks
  ${c.yellow}/tg <msg>|status${c.reset}            Send a message or check Telegram bot status
  ${c.yellow}/friday [subcommand]${c.reset}     FRIDAY <-> JARVIS mailbox (${c.dim}/friday help${c.reset} for all commands)
  ${c.yellow}/friday work [id]${c.reset}        List assignments or inspect brief, owner, status & evidence
  ${c.yellow}/friday questions${c.reset}        List waiting Boss verification questions & parent context
  ${c.yellow}/friday thread <id>${c.reset}      Inspect full message chain along a conversation thread
  ${c.yellow}/friday doctor${c.reset}           Check mailbox root, Git sync, worker lease & malformed mail
  ${c.yellow}/friday accept <id> <why>${c.reset} Record your acceptance and send final result to FRIDAY
  ${c.yellow}/answer [<id>] <reply>${c.reset}   Send verbatim Boss answer to a waiting FRIDAY question
  ${c.yellow}/approve [<id>]${c.reset}          Pick & answer waiting Boss questions or approvals (Ctrl+A)
  ${c.yellow}/clear${c.reset}                    Clear terminal screen and conversation history
  ${c.yellow}/read <path>${c.reset}              Inspect local files in the workspace
  ${c.yellow}/write <path> <text>${c.reset}      Create or overwrite local files
  ${c.yellow}/pdf <filename> <text>${c.reset}    Compile a professional PDF document from markdown
  ${c.yellow}/search <query>${c.reset}           Run live web searches (Google News & DuckDuckGo)
  ${c.yellow}/rag <query>${c.reset}              Search your Obsidian Vault (LanceDB 768-dim vectors)
  ${c.yellow}/brain <query>${c.reset}            Query GBrain knowledge graph (/brain recall, /brain remember)
  ${c.yellow}/exec <command>${c.reset}           Execute a shell command with interactive confirmation
  ${c.yellow}/exit${c.reset}                     Exit JARVIS CLI

${c.bold}Natural Language Agent Commands:${c.reset}
  • Ask for autonomous background research:
    ${c.cyan}"/research Comprehensive analysis of solid-state battery commercialization"${c.reset}
  • Ask for deep investigations:
    ${c.cyan}"/deep Create a comprehensive outage report with root causes and blast radiuses"${c.reset}
  • Ask for architectural decisions:
    ${c.cyan}"I want to build a new telemetry microservice. Ask me for my preferences first."${c.reset}
  • Ask for document/PDF generation:
    ${c.cyan}"Generate an executive briefing on quantum computing and save as quantum.pdf"${c.reset}
  • Ask for live news or code inspections:
    ${c.cyan}"What's the latest on Ukraine?"${c.reset}
`);
      break;

    case '/status': {
      console.log(`\n${c.bold}J.A.R.V.I.S System Telemetry:${c.reset}`);
      const memoryCount = await sys.memoryStore.count();
      const profile = await sys.profileStore.getProfile('default');
      const vectorCount = await sys.vectorStore.count();
      const activeResearch = await sys.researchStore.getActiveSession();
      const currentReasoning = reasoningControls?.getReasoning()?.toUpperCase() ?? 'Adaptive (SmartRouter)';
      console.log(`  • Memories in SQLite:  ${c.cyan}${memoryCount}${c.reset}`);
      console.log(`  • Obsidian LanceDB:    ${c.cyan}${vectorCount} chunks${c.reset}`);
      const roleStr = typeof profile?.context?.role === 'string' ? profile.context.role : 'User';
      console.log(`  • User Profile:        ${c.cyan}${profile?.name || 'User'}${c.reset} (${roleStr})`);
      console.log(`  • Workspace Root:      ${c.cyan}${process.cwd()}${c.reset}`);
      console.log(`  • Reasoning Effort:    ${c.cyan}${currentReasoning}${c.reset}`);
      const researchStr = activeResearch
        ? `${c.green}Active${c.reset} (${activeResearch.progress}% - ${activeResearch.currentStepTitle || 'Running'})`
        : `${c.dim}Idle (Ready for /research)${c.reset}`;
      console.log(`  • Background Research: ${researchStr}`);
      console.log(`  • Background Job Queue: ${c.cyan}${sys.jobQueue.pendingCount()} pending${c.reset}`);
      const tgStatus = sys.telegram.isConfigured() ? `${c.green}Active${c.reset}` : `${c.dim}Unconfigured${c.reset}`;
      console.log(`  • Telegram Bot:        ${tgStatus}`);
      const voiceStatus = voice?.isEnabled()
        ? `${c.green}ON${c.reset} (${voice.voicebox.getEngine()}, ${voice.voicebox.getStrategy()})`
        : `${c.dim}OFF (/voice to enable)${c.reset}`;
      console.log(`  • Voice Mode:          ${voiceStatus}`);
      console.log(`  • Core Architecture:  ${c.cyan}Autonomous Agentic Pipeline v2.5.0${c.reset}\n`);
      break;
    }

    case '/jobs': {
      const pending = sys.jobQueue.listByStatus('pending');
      const running = sys.jobQueue.listByStatus('running');
      const failed = sys.jobQueue.listByStatus('failed', 5);
      console.log(`\n${c.bold}Background Job Queue:${c.reset}`);
      console.log(`  • Pending: ${c.cyan}${pending.length}${c.reset} | Running: ${c.yellow}${running.length}${c.reset}`);
      if (pending.length > 0) {
        console.log(`\n  ${c.underline}Upcoming Jobs:${c.reset}`);
        for (const j of pending.slice(0, 5)) {
          const due = new Date(j.runAt).toLocaleTimeString();
          console.log(`  [${j.type}] ${j.id.slice(0, 8)} (due: ${due}, attempts: ${j.attempts}/${j.maxAttempts})`);
        }
      }
      if (failed.length > 0) {
        console.log(`\n  ${c.red}Recent Failed Jobs:${c.reset}`);
        for (const j of failed) {
          console.log(`  [${j.type}] ${j.id.slice(0, 8)}: ${j.lastError || 'Unknown error'}`);
        }
      }
      console.log();
      break;
    }

    case '/answer': {
      const answerArg = rest.trim();
      if (!answerArg) {
        console.log(`${c.yellow}Usage:${c.reset} /answer [<id>] <your reply>\n`);
        break;
      }
      const pending = await sys.fridayMailbox.bossQueue.list('pending');
      const first = answerArg.split(/\s+/)[0];
      const namesQuestion = pending.some(q => first === q.id || first === q.mailboxTaskId) || /^(?:bq-|\d{8}-)/i.test(first);
      const target = !namesQuestion && pending.length === 1 ? pending[0].id + ' ' : '';
      const matched = await sys.fridayMailbox.submitBossAnswer('/answer ' + target + answerArg);
      if (!matched) {
        console.log(`${c.dim}No matching waiting question found.${c.reset}\n`);
        break;
      }
      await sys.syncBossQueueToApprovals();
      console.log(`\n${c.green}${matched.receipt}${c.reset}\n`);
      break;
    }

    case '/approve': {
      rl.close();
      await sys.syncBossQueueToApprovals();
      const verbose = rest.includes('--verbose') || /\s-v\b/.test(` ${rest}`);
      const targetArg = rest
        .replace(/--verbose\b|-v\b/g, '')
        .trim();
      if (sys.pendingApprovals.length === 0) {
        console.log(`\n${c.dim}Nothing waiting on you right now.${c.reset}\n`);
        break;
      }

      let item = targetArg
        ? sys.pendingApprovals.find((p) => p.queueId === targetArg || p.id === targetArg)
        : sys.pendingApprovals[0];

      if (targetArg && !item) {
        console.log(`\n${c.dim}No waiting item matching "${targetArg}".${c.reset}\n`);
        break;
      }

      if (!targetArg && sys.pendingApprovals.length > 1) {
        const optionMap = new Map<string, (typeof sys.pendingApprovals)[number]>();
        const choices: string[] = [];
        for (const entry of sys.pendingApprovals.slice(0, 6)) {
          const age = formatRelativeAge(entry.askedAt ?? new Date(entry.createdAt).toISOString());
          const snippet = entry.summary.replace(/\s+/g, ' ').slice(0, 56);
          const label = `[${age}] ${snippet}${entry.summary.length > 56 ? '…' : ''}`;
          choices.push(label);
          optionMap.set(label, entry);
        }
        const picked = await askUserQuestion([
          {
            id: 'target',
            title: 'Waiting on You',
            question: `${sys.pendingApprovals.length} items waiting — pick one to handle:`,
            options: [...choices, 'Cancel'],
          },
        ]);
        const chosen = String(picked.target ?? '');
        const resolved = optionMap.get(chosen);
        if (!resolved) {
          console.log(`  ${c.dim}Skipped for now — items remain queued.${c.reset}\n`);
          break;
        }
        item = resolved;
      }

      if (!item) break;

      if (item.kind === 'awaiting_boss') {
        if (verbose) {
          const parentMsg = (await sys.fridayMailbox.threads().catch(() => null))?.byId.get(item.id);
          if (parentMsg) {
            console.log(`  ${c.dim}Parent (${parentMsg.frontmatter.type}): ${parentMsg.body.replace(/\s+/g, ' ').slice(0, 140)}${c.reset}`);
          }
        }
        const replyText = await promptBossQuestionCard({
          id: item.queueId ?? item.id,
          mailboxTaskId: item.id,
          questionVerbatim: item.summary,
          ageLabel: formatRelativeAge(item.askedAt ?? new Date(item.createdAt).toISOString()),
          pendingCount: sys.pendingApprovals.length,
          verbose,
        });
        if (!replyText) {
          console.log(`  ${c.dim}Skipped for now — still waiting (Ctrl+A anytime to answer).${c.reset}\n`);
          break;
        }
        const target = item.queueId ?? item.id;
        const submitted = await sys.fridayMailbox.submitBossAnswer(`/answer ${target} ${replyText}`);
        if (submitted) {
          await sys.syncBossQueueToApprovals();
          console.log(`${c.green}${submitted.receipt}${c.reset}\n`);
        } else {
          console.log(`${c.red}✖ Could not deliver reply — question may have already been answered.${c.reset}\n`);
        }
        break;
      }

      console.log(`\n${c.yellow}${c.bold}Approval Needed (${sys.pendingApprovals.length} waiting)${c.reset}`);
      if (verbose) {
        console.log(`  ${c.dim}[${item.id} · ${item.kind}]${c.reset}`);
      }
      console.log(`  ${item.summary}\n`);

      const answers = await askUserQuestion([
        {
          id: 'decision',
          title: 'Mailbox Confirmation',
          question: 'How would you like to proceed?',
          options: [
            'Approve (record & notify Friday)',
            'Deny (keep blocked & record)',
            'Skip for now',
          ],
        },
      ]);
      const decision = String(answers.decision ?? '').trim();
      if (!decision || decision === 'Skip for now') {
        console.log(`  ${c.dim}Skipped for now — still waiting (Ctrl+A anytime to review).${c.reset}\n`);
      } else {
        const verdict = decision.startsWith('Approve') ? 'Approved' : decision.startsWith('Deny') ? 'Denied' : decision;
        const sent = await sys.fridayMailbox.sendToFriday({
          type: 'note', slug: 'decision-' + item.id.slice(-16), replyTo: item.id,
          body: 'Decision from Yashasvi on ' + item.id + ': ' + verdict,
        });
        const idx = sys.pendingApprovals.indexOf(item);
        if (idx >= 0) sys.pendingApprovals.splice(idx, 1);
        console.log(deliveryReceipt(sent));
      }
      break;
    }

    case '/friday': {
      const sub = rest.trim();
      const parts = sub.split(/\s+/);
      const action = (parts[0] || 'status').toLowerCase();

      if (action === 'help' || action === '?') {
        printFridayBanner();
        console.log(`${c.cyan}${c.bold}Mailbox Commands:${c.reset}
  ${c.yellow}/friday status [--verbose]${c.reset}    Connection, sync state, open assignments & peer freshness
  ${c.yellow}/friday work [task-id]${c.reset}        List assignments or inspect brief, owner, status & evidence
  ${c.yellow}/friday questions${c.reset}             List waiting Boss questions with parent assignment context
  ${c.yellow}/friday thread <message-id>${c.reset}   Read linked messages in order along a thread
  ${c.yellow}/friday doctor${c.reset}                Diagnose resolved root, remote, sync, lease & bad mail
  ${c.yellow}/friday list${c.reset}                  List unarchived outbox (incoming) & inbox (outgoing) mail
  ${c.yellow}/friday digest${c.reset}                Show rolling mailbox summary and verbatim last exchange
  ${c.yellow}/friday sweep [minutes]${c.reset}       Process outbox now or set auto-sweep interval (>= 1m)
  ${c.yellow}/friday send [type] <text>${c.reset}    Send note, task, or question to FRIDAY
  ${c.yellow}/friday reply <id> <text>${c.reset}     Send follow-up linked to an existing message ID
  ${c.yellow}/friday accept <id> <reason>${c.reset}  Record Boss verification & dispatch done result to FRIDAY
  ${c.yellow}/friday note <instruction>${c.reset}    Save standing instruction across chat & mail (boss-notes.md)
  ${c.yellow}/friday decide <decision>${c.reset}     Record standing decision in shared/decisions.md
  ${c.yellow}/friday panel${c.reset}                 Interactive control panel (Ctrl+F)
  ${c.yellow}/friday pause | resume${c.reset}        Pause or resume auto-replies (preserves queued mail)
  ${c.yellow}/friday end [note]${c.reset}            Send closing note to FRIDAY and pause auto-replies
  ${c.yellow}/approve [<id>] [--verbose]${c.reset}   Select & answer any waiting question/approval (Ctrl+A)
  ${c.yellow}/answer [<id>] <reply>${c.reset}        Submit verbatim answer to a waiting question
`);
        break;
      }

      if (action === 'panel') {
        rl.close();
        const st = await sys.fridayMailbox.getStatus();
        const paused = sys.fridayMailbox.isPaused();
        const recent = await sys.fridayMailbox.getRecentArchivedOutbox(2);
        printFridayBanner();
        console.log(`  • Auto-Reply: ${paused ? `${c.yellow}PAUSED${c.reset}` : `${c.green}ACTIVE${c.reset}`}  ${c.dim}(turns: ${sys.fridayMailbox.getAutoReplyCount()}/${sys.fridayMailbox.getMaxAutoReplies()} · sweep: every ${sys.fridayMailbox.getSweepIntervalMinutes()}m)${c.reset}`);
        console.log(`  • Pending: outbox=${c.yellow}${st.outboxPending.length}${c.reset} · inbox=${c.cyan}${st.inboxPending.length}${c.reset}`);
        if (recent.length > 0) {
          const last = recent[recent.length - 1];
          console.log(`  • Latest from Friday: ${c.dim}${last.frontmatter.id} (${last.frontmatter.type})${c.reset}`);
        }
        console.log();

        const answers = await askUserQuestion([
          {
            id: 'action',
            title: 'FRIDAY Mailbox',
            question: 'Choose an action:',
            options: [
              'Force end conversation (send closing reply & pause)',
              paused ? 'Resume auto-replies' : 'Pause auto-replies',
              'Sweep outbox now',
              'View latest archived messages',
              'Close panel',
            ],
          },
        ]);
        const choice = String(answers.action ?? '');

        if (choice.startsWith('Force end')) {
          const closed = await sys.fridayMailbox.forceEndConversation();
          console.log(`\n${c.green}✓ Conversation ended:${c.reset} ${deliveryReceipt(closed)} and paused auto-replies.\n`);
        } else if (choice === 'Pause auto-replies') {
          sys.fridayMailbox.setPaused(true);
          console.log(`\n${c.yellow}⏸ FRIDAY auto-replies paused.${c.reset} Use ${c.cyan}/friday resume${c.reset} to re-enable.\n`);
        } else if (choice === 'Resume auto-replies') {
          sys.fridayMailbox.setPaused(false);
          console.log(`\n${c.green}▶ FRIDAY auto-replies resumed.${c.reset}\n`);
        } else if (choice === 'Sweep outbox now') {
          const spinner = new JarvisSpinner('Sweeping jarvis-friday-link outbox...');
          spinner.start();
          const res = await sys.fridayMailbox.sweepOutbox(sys.handleFridayMessage);
          spinner.stop(true);
          if (res.busy) { console.log('Mailbox worker already active.'); break; }
          console.log(`\n${c.green}✓ Sweep complete:${c.reset} ${res.processed.length} message(s) processed.\n`);
        } else if (choice === 'View latest archived messages') {
          const latest = await sys.fridayMailbox.getRecentArchivedOutbox(3);
          console.log(`\n${c.cyan}${c.bold}Latest from FRIDAY${c.reset}`);
          if (latest.length === 0) {
            console.log(`  ${c.dim}No archived messages yet.${c.reset}\n`);
          } else {
            for (const m of latest) {
              console.log(`  ${c.yellow}${m.fileName}${c.reset} (${m.frontmatter.type}): ${m.body.slice(0, 180).replace(/\s+/g, ' ')}`);
            }
            console.log();
          }
        }
        break;
      }

      if (action === 'digest') {
        const digest = await buildMailboxDigest(sys.fridayMailbox);
        const last = await getRecentMailboxThread(sys.fridayMailbox, 1);
        console.log(`\n${c.cyan}${c.bold}FRIDAY ↔ JARVIS Digest${c.reset}`);
        console.log(digest || `  ${c.dim}No mailbox activity yet.${c.reset}`);
        if (last.length > 0) {
          console.log(`\n${c.cyan}${c.bold}Latest Exchange (verbatim)${c.reset}`);
          console.log(formatMailboxThread(last, 2000));
        }
        console.log();
        break;
      }

      if (action === 'note') {
        const noteText = parts.slice(1).join(' ').trim();
        if (!noteText) {
          console.log(`${c.yellow}Usage:${c.reset} /friday note <standing instruction for chat & mail>\n`);
          break;
        }
        await sys.fridayMailbox.appendBossNote(noteText);
        console.log(`\n${c.green}✓ Saved standing boss instruction to shared/boss-notes.md.${c.reset}\n`);
        break;
      }

      if (action === 'decide') {
        const decisionText = parts.slice(1).join(' ').trim();
        if (!decisionText) {
          console.log(`${c.yellow}Usage:${c.reset} /friday decide <agreed decision across chat & mail>\n`);
          break;
        }
        await sys.fridayMailbox.appendDecision(decisionText);
        console.log(`\n${c.green}✓ Recorded standing decision to shared/decisions.md.${c.reset}\n`);
        break;
      }

      if (action === 'pause') {
        sys.fridayMailbox.setPaused(true);
        await sys.fridayMailbox.appendBossNote('Auto-replies paused by Yashasvi.').catch(() => {});
        console.log(`\n${c.yellow}⏸ FRIDAY auto-replies paused.${c.reset} Incoming messages will still be archived.\n`);
        break;
      }

      if (action === 'resume') {
        sys.fridayMailbox.setPaused(false);
        await sys.fridayMailbox.appendBossNote('Auto-replies resumed by Yashasvi.').catch(() => {});
        console.log(`\n${c.green}▶ FRIDAY auto-replies resumed.${c.reset}\n`);
        break;
      }

      if (action === 'end' || action === 'close') {
        const closingMsg = parts.slice(1).join(' ').trim() || undefined;
        const closed = await sys.fridayMailbox.forceEndConversation(closingMsg);
        await sys.fridayMailbox.appendBossNote('Conversation ended with closing note; auto-replies paused.').catch(() => {});
        console.log(`\n${c.green}✓ ${deliveryReceipt(closed)} and paused auto-replies.${c.reset}\n`);
        break;
      }

      if (action === 'status' || action === '--verbose' || action === '-v' || !sub) {
        const verbose = parts.includes('--verbose') || parts.includes('-v');
        const [st, pendingQuestions, health] = await Promise.all([
          sys.fridayMailbox.getStatus(),
          sys.fridayMailbox.bossQueue.list('pending'),
          sys.fridayMailbox.inspectHealth(),
        ]);
        const paused = sys.fridayMailbox.isPaused();
        const sync = health.sync;
        const stateLabel = [paused ? 'Paused' : 'Active', 'Git ' + sync.delivery, sync.at, sync.error].filter(Boolean).join(' · ');
        const peerFreshness = health.latestFromFridayAt ? formatRelativeAge(health.latestFromFridayAt) : 'no mail yet';
        const invalidTotal = st.invalidInbox.length + st.invalidOutbox.length;

        printFridayBanner();
        console.log(`  • Status:         ${stateLabel} ${c.dim}· sweep every ${sys.fridayMailbox.getSweepIntervalMinutes()}m${c.reset}`);
        console.log(
          `  • Waiting on you: ${pendingQuestions.length > 0 ? `${c.yellow}${pendingQuestions.length} question${pendingQuestions.length === 1 ? '' : 's'}${c.reset} ${c.dim}(Ctrl+A or /friday questions)${c.reset}` : `${c.dim}None${c.reset}`}`
        );
        console.log(
          `  • Work & Mail:    ${health.openAssignmentsCount} open assignment(s) · ${c.yellow}${st.outboxPending.length} incoming${c.reset} · ${c.cyan}${st.inboxPending.length} outgoing${c.reset} ${c.dim}(last from FRIDAY: ${peerFreshness})${c.reset}`
        );
        if (invalidTotal > 0 || health.brokenRefs.length > 0) {
          console.log(
            `  • ${c.yellow}Attention:${c.reset}     ${invalidTotal} malformed file(s), ${health.brokenRefs.length} missing parent link(s) ${c.dim}(/friday doctor)${c.reset}`
          );
        }
        if (verbose) {
          console.log('  • Last successful Git pull: ' + (sync.lastPull ?? 'unknown'));
          console.log(`  • Repo: ${c.dim}${st.rootDir}${c.reset} ${st.isGitRepo ? `${c.green}(git${health.remoteUrl ? ': ' + health.remoteUrl : ''})${c.reset}` : `${c.yellow}(local only)${c.reset}`}`);
          console.log(`  • Worker: ${health.workerBusy ? 'busy' : 'idle'} · Auto-Reply: ${paused ? 'PAUSED' : 'ACTIVE'} (turns: ${sys.fridayMailbox.getAutoReplyCount()}/${sys.fridayMailbox.getMaxAutoReplies()}) · Archived: in=${st.archivedInboxCount}, out=${st.archivedOutboxCount}`);
          for (const q of pendingQuestions) {
            console.log(`  • [${q.id}] ${q.mailboxTaskId} (${formatRelativeAge(q.askedAt)}): "${q.questionVerbatim}"`);
          }
        }
        console.log(`  • Controls: ${c.dim}/friday work · /friday questions · /friday doctor · /friday panel${verbose ? '' : ' · --verbose'}${c.reset}\n`);
        break;
      }

      if (action === 'questions') {
        const pendingQuestions = await sys.fridayMailbox.bossQueue.list('pending');
        if (pendingQuestions.length === 0) {
          console.log(`\n${c.dim}No questions waiting on you.${c.reset}\n`);
          break;
        }
        const threads = await sys.fridayMailbox.threads();
        console.log(`\n${c.cyan}${c.bold}Waiting Questions (${pendingQuestions.length})${c.reset}`);
        for (const q of pendingQuestions) {
          const parent = threads.byId.get(q.mailboxTaskId);
          console.log(`  • ${c.cyan}${q.id}${c.reset} ${c.dim}(${formatRelativeAge(q.askedAt)}, task ${q.mailboxTaskId})${c.reset}`);
          console.log(`    "${q.questionVerbatim}"`);
          if (parent) {
            console.log(`    ${c.dim}Context: ${parent.body.replace(/\s+/g, ' ').slice(0, 120)}${c.reset}`);
          }
        }
        console.log(`  ${c.dim}Answer with: /approve <id> or /answer <id> <reply>${c.reset}\n`);
        break;
      }

      if (action === 'doctor') {
        const h = await sys.fridayMailbox.inspectHealth();
        printFridayBanner();
        console.log(`${c.cyan}${c.bold}Mailbox Doctor${c.reset}`);
        console.log(`  • Resolved root:  ${c.cyan}${h.rootDir}${c.reset}`);
        console.log(`  • Git remote:     ${h.isGitRepo ? (h.remoteUrl ? `${c.green}${h.remoteUrl}${c.reset}` : `${c.yellow}no remote configured${c.reset}`) : `${c.yellow}local-only (not a git repo)${c.reset}`}`);
        console.log(`  • Sync state:     ${h.sync.delivery}${h.sync.at ? ` (${formatRelativeAge(h.sync.at)})` : ''}${h.sync.error ? ` ${c.red}— ${h.sync.error}${c.reset}` : ''}`);
        console.log(`  • Last pull:      ${h.sync.lastPull ? formatRelativeAge(h.sync.lastPull) : 'never'}`);
        console.log(`  • Worker lease:   ${h.workerBusy ? `${c.yellow}busy (another worker active)${c.reset}` : `${c.green}idle${c.reset}`} · Paused: ${h.paused ? 'yes' : 'no'}`);
        console.log(`  • Peer freshness: ${h.latestFromFridayAt ? `last inbound ${formatRelativeAge(h.latestFromFridayAt)}` : 'no inbound messages yet'}`);
        console.log(`  • Queue & Work:   ${h.openAssignmentsCount} open assignment(s) · ${h.waitingBossCount} waiting Boss · ${h.outboxPendingCount} outbox · ${h.inboxPendingCount} inbox`);
        if (h.invalidOutbox.length + h.invalidInbox.length > 0) {
          console.log(`  • ${c.yellow}Malformed files:${c.reset}`);
          for (const bad of [...h.invalidOutbox, ...h.invalidInbox]) {
            console.log(`    - ${bad.fileName}: ${bad.reason}`);
          }
        }
        if (h.brokenRefs.length > 0) {
          console.log(`  • ${c.yellow}Missing parent links:${c.reset}`);
          for (const br of h.brokenRefs) {
            console.log(`    - ${br.messageId} -> missing parent ${br.missingParentId}`);
          }
        }
        console.log();
        break;
      }

      if (action === 'list') {
        const st = await sys.fridayMailbox.getStatus();
        console.log(`\n${c.cyan}${c.bold}Pending Mailbox Messages${c.reset}`);
        if (st.outboxPending.length === 0 && st.inboxPending.length === 0) {
          console.log(`  ${c.dim}No pending messages.${c.reset}\n`);
          break;
        }
        for (const m of st.outboxPending) {
          console.log(`  ${c.yellow}[outbox]${c.reset} ${m.fileName} (${m.frontmatter.type}, ${m.frontmatter.priority})`);
        }
        for (const m of st.inboxPending) {
          console.log(`  ${c.cyan}[inbox]${c.reset}  ${m.fileName} (${m.frontmatter.type}, ${m.frontmatter.priority})`);
        }
        console.log();
        break;
      }

      if (action === 'sweep') {
        const minArg = parts[1];
        if (minArg !== undefined) {
          const mins = Number(minArg);
          if (!Number.isFinite(mins) || mins < 1) {
            console.log(`${c.yellow}Usage:${c.reset} /friday sweep [minutes >= 1]\n`);
            break;
          }
          const updated = sys.fridayMailbox.setSweepIntervalMinutes(mins);
          console.log(`\n${c.green}✓ FRIDAY mailbox auto-sweep set to every ${updated} minute(s).${c.reset}\n`);
          break;
        }
        const spinner = new JarvisSpinner('Sweeping jarvis-friday-link outbox...');
        spinner.start();
        const res = await sys.fridayMailbox.sweepOutbox(sys.handleFridayMessage);
        spinner.stop(true);
        if (res.busy) { console.log('Mailbox worker already active.'); break; }
        console.log(`\n${c.green}✓ Sweep complete:${c.reset} ${res.processed.length} message(s) processed.`);
        for (const p of res.processed) {
          console.log(`  • ${p.id} (${p.type}) → ${p.status}${p.replyId ? ` [reply: ${p.replyId}]` : ''}`);
        }
        if (res.errors.length > 0) {
          console.log(`${c.red}Errors:${c.reset} ${res.errors.join('; ')}`);
        }
        console.log();
        break;
      }

      if (action === 'work') {
        const work = await sys.fridayMailbox.assignments();
        if (parts[1]) {
          const task = work.find(a => a.id === parts[1]);
          console.log(task ? JSON.stringify(task, null, 2) : 'Unknown assignment.');
          break;
        }
        for (const task of work) {
          console.log(task.id + ' · ' + task.status + ' · ' + task.owner + ' · ' + task.brief.replace(/\s+/g, ' ').slice(0, 100));
        }
        if (!work.length) console.log('No mailbox assignments yet.');
        break;
      }
      if (action === 'thread') {
        const messages = (await sys.fridayMailbox.threads()).thread(parts[1]);
        console.log(messages.length ? formatMailboxThread(messages) : 'No matching thread. Use /friday thread <message-id>.');
        break;
      }
      if (action === 'accept') {
        const task = (await sys.fridayMailbox.assignments()).find(a => a.id === parts[1]);
        const reason = parts.slice(2).join(' ');
        if (!task || !reason) {
          console.log('Use /friday accept <task-id> <what you verified>.');
          break;
        }
        const accepted = await sys.fridayMailbox.sendToFriday({
          type: 'result', slug: 'accepted-' + task.id, replyTo: task.id,
          body: 'Status: done\nSummary: Accepted by Yashasvi. ' + reason,
        });
        console.log(deliveryReceipt(accepted));
        break;
      }
      if (action !== 'send' && action !== 'reply') {
        console.log('Unknown /friday command. Run /friday help to list all subcommands.');
        break;
      }
      let type: MailboxMessageType = 'note';
      let body = sub.replace(/^\S+\s*/u, '');
      let replyTo: string | null = null;
      if (action === 'reply') {
        replyTo = parts[1];
        if (!(await sys.fridayMailbox.threads()).byId.has(replyTo)) {
          console.log('Use /friday reply <existing-message-id> <message>.');
          break;
        }
        body = body.replace(/^\S+\s*/u, '');
      } else if (['note', 'task', 'question'].includes(parts[1]?.toLowerCase())) {
        type = parts[1].toLowerCase() as MailboxMessageType;
        body = body.replace(/^\S+\s*/u, '');
      }
      if (!body.trim()) {
        console.log('Use /friday send [note|task|question] <message> or /friday reply <message-id> <message>.');
        break;
      }
      const sent = await sys.fridayMailbox.sendToFriday({ type, replyTo, slug: body.slice(0, 40), body });
      console.log(deliveryReceipt(sent));
      break;
    }

    case '/telegram':
    case '/tg': {
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /tg <message> | /tg status\n`);
        break;
      }
      if (rest === 'status') {
        if (!sys.telegram.isConfigured()) {
          console.log(`\n${c.yellow}Telegram Bot is not configured.${c.reset}`);
          console.log(`Set ${c.cyan}TELEGRAM_BOT_TOKEN${c.reset} and ${c.cyan}TELEGRAM_DEFAULT_CHAT_ID${c.reset} in .env\n`);
          break;
        }
        const me = await sys.telegram.getMe();
        if (me.ok && me.result) {
          console.log(`\n${c.green}✓ Telegram Bot Connected:${c.reset}`);
          console.log(`  • Bot: @${me.result.username || me.result.first_name} (ID: ${me.result.id})`);
          console.log(`  • Default Chat ID: ${sys.telegram.getDefaultChatId() || 'Not set'}\n`);
        } else {
          console.log(`\n${c.red}✗ Telegram Connection Error:${c.reset} ${me.error}\n`);
        }
        break;
      }
      if (!sys.telegram.isConfigured()) {
        console.log(`\n${c.yellow}Telegram Bot is not configured.${c.reset}`);
        console.log(`Set ${c.cyan}TELEGRAM_BOT_TOKEN${c.reset} and ${c.cyan}TELEGRAM_DEFAULT_CHAT_ID${c.reset} in .env\n`);
        break;
      }
      const res = await sys.telegram.sendMessage(rest);
      if (res.ok) {
        console.log(`\n${c.green}✓ Message dispatched to Telegram${c.reset} (ID: ${res.messageId})\n`);
      } else {
        console.log(`\n${c.red}✗ Failed to send:${c.reset} ${res.error}\n`);
      }
      break;
    }

    case '/read': {
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /read <file-path>\n`);
        break;
      }
      try {
        const content = sys.fileService.readFile(rest);
        console.log(`\n${c.dim}─── ${rest} ───${c.reset}\n${content}\n${c.dim}────────────────${c.reset}\n`);
      } catch (e: any) {
        console.log(`${c.red}Read failed:${c.reset} ${e.message}\n`);
      }
      break;
    }

    case '/write': {
      const spaceIdx = rest.indexOf(' ');
      if (spaceIdx === -1) {
        console.log(`${c.yellow}Usage:${c.reset} /write <file-path> <content>\n`);
        break;
      }
      const targetPath = rest.slice(0, spaceIdx).trim();
      const content = rest.slice(spaceIdx + 1).trim();
      try {
        const res = await sys.fileService.writeFile(targetPath, content);
        console.log(`${c.green}✓ Saved:${c.reset} ${res.path} (${res.size} bytes)\n`);
      } catch (e: any) {
        console.log(`${c.red}Write failed:${c.reset} ${e.message}\n`);
      }
      break;
    }

    case '/pdf': {
      const spaceIdx = rest.indexOf(' ');
      const filename = spaceIdx === -1 ? 'document.pdf' : rest.slice(0, spaceIdx).trim();
      const content = spaceIdx === -1 ? rest : rest.slice(spaceIdx + 1).trim();

      if (!content) {
        console.log(`${c.yellow}Usage:${c.reset} /pdf <filename.pdf> <markdown content>\n`);
        break;
      }
      try {
        console.log(`${c.dim}Compiling PDF...${c.reset}`);
        const res = await sys.fileService.createPdf(filename, content);
        console.log(`${c.green}✓ PDF compiled successfully:${c.reset} ${c.cyan}${res.path}${c.reset} (${(res.size / 1024).toFixed(1)} KB)\n`);
      } catch (e: any) {
        console.log(`${c.red}PDF creation failed:${c.reset} ${e.message}\n`);
      }
      break;
    }

    case '/search': {
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /search <query>\n`);
        break;
      }
      console.log(`${c.dim}Searching the live web...${c.reset}`);
      const results = await sys.webSearch.search(rest, 4);
      console.log(`\n${c.bold}Web Search Results for "${rest}":${c.reset}`);
      for (const r of results) {
        console.log(`\n${c.cyan}• ${r.title}${c.reset} ${c.dim}[${r.source || 'Web'}]${c.reset}`);
        console.log(`  ${r.snippet}`);
        console.log(`  ${c.gray}Link: ${r.url}${c.reset}`);
      }
      console.log();
      break;
    }

    case '/rag': {
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /rag <query>\n`);
        break;
      }
      console.log(`${c.dim}Searching Obsidian Vault LanceDB...${c.reset}`);
      try {
        const vec = await sys.router.embed!(rest);
        const matches = await sys.vectorStore.search(vec, 3);
        console.log(`\n${c.bold}Obsidian Vault Matches:${c.reset}`);
        for (const m of matches) {
          console.log(`\n${c.cyan}• ${m.metadata?.fileName || m.id}${c.reset} ${c.dim}(score: ${m.score?.toFixed(3)})${c.reset}`);
          console.log(`  ${(m.metadata?.content || '').slice(0, 200)}...`);
        }
        console.log();
      } catch (e: any) {
        console.log(`${c.red}RAG search failed:${c.reset} ${e.message}\n`);
      }
      break;
    }

    case '/exec': {
      if (!rest) {
        console.log(`${c.yellow}Usage:${c.reset} /exec <command>\n`);
        break;
      }
      const confirm = await rl.question(`${c.yellow}Execute command: "${rest}"? [y/N]: ${c.reset}`);
      if (confirm.toLowerCase() === 'y' || confirm.toLowerCase() === 'yes') {
        try {
          console.log(`${c.dim}Running...${c.reset}`);
          const { stdout, stderr } = await execAsync(rest, { cwd: process.cwd() });
          if (stdout) console.log(stdout);
          if (stderr) console.log(`${c.yellow}${stderr}${c.reset}`);
          console.log(`${c.green}✓ Exited cleanly.${c.reset}\n`);
        } catch (e: any) {
          console.log(`${c.red}Command failed:${c.reset} ${e.message}\n`);
        }
      } else {
        console.log(`${c.dim}Cancelled.${c.reset}\n`);
      }
      break;
    }

    default:
      console.log(`${c.red}Unknown command:${c.reset} ${cmd}. Type ${c.yellow}/help${c.reset} for available commands.\n`);
  }
}

// ─── Research Command Handler ─────────────────────────────────────────────────

function researchDashboardCommand(input: string): { id?: string } | undefined {
  const match = /^\/(?:research|bg)\s+dashboard(?:\s+(.+))?$/i.exec(input);
  return match ? { id: match[1]?.trim() } : undefined;
}

async function handleResearchCommand(
  rawInput: string,
  engine: ResearchEngine
): Promise<void> {
  const parts = rawInput.trim().split(/\s+/);
  const subCmd = parts[0]?.toLowerCase();
  const rest = rawInput.trim().slice(parts[0]?.length ?? 0).trim();

  if (subCmd === 'dashboard') {
    await showResearchDashboard(engine, rest || undefined);
    return;
  }
  if (await handleResearchWorkspaceCommand(subCmd, rest, engine)) return;

  if (!rawInput.trim() || subCmd === 'list') {
    const missions = await engine.listMissions(10);
    if (missions.length === 0) {
      console.log(`\n${c.yellow}No research missions found.${c.reset}`);
      console.log(`Launch one with: ${c.cyan}/research <topic>${c.reset}\n`);
      return;
    }
    console.log(`\n${c.bold}Autonomous Research Missions:${c.reset}`);
    for (const m of missions) {
      const statusColor = m.status === 'completed' ? c.green : m.status === 'in_progress' ? c.cyan : m.status === 'paused' ? c.yellow : c.red;
      const bar = m.depth === 'deep' ? '[deep]' : renderProgressBar(m.progress);
      console.log(`  ${c.dim}${m.id}${c.reset} [${statusColor}${researchState(m).toUpperCase()}${c.reset}] ${bar} ${c.bold}${m.topic.slice(0, 45)}${c.reset}`);
      if (m.currentStepTitle && m.status === 'in_progress') {
        console.log(`    ${c.dim}↳ Active: ${m.currentStepTitle}${c.reset}`);
      }
      if (m.reportPath) {
        console.log(`    ${c.dim}↳ Report: ${m.reportPath}${c.reset}`);
      }
    }
    console.log();
    return;
  }

  if (subCmd === 'status') {
    const targetId = rest || undefined;
    const { session, steps, activeStep } = await engine.getStatus(targetId);
    if (!session) {
      console.log(`\n${c.yellow}No active or matching research session found.${c.reset}\n`);
      return;
    }

    const statusColor = session.status === 'completed' ? c.green : session.status === 'in_progress' ? c.cyan : c.yellow;
    console.log(`\n${c.bold}Mission Telemetry:${c.reset} ${c.dim}${session.id}${c.reset}`);
    console.log(`  • Topic:    ${c.bold}${session.topic}${c.reset}`);
    const state = engine.getResearchState(session.id);
    console.log(`  • State:    [${statusColor}${researchState(session).toUpperCase()}${c.reset}] ${session.depth === 'deep' ? 'Deep research' : renderProgressBar(session.progress)}`);
    if (state) {
      const answered = state.questions.filter(question => question.status === 'answered').length;
      console.log(`  • Coverage: ${answered}/${state.questions.length} questions answered · ${state.sources.length} source records`);
      if (state.stopReason) printResearchText(`  • Finish: ${state.stopReason}`);
    }
    console.log(`  • Findings: ${c.cyan}${session.findings.length} collected${c.reset}`);
    if (session.retryAt && session.retryAt > Date.now()) console.log(`  • Next retry: ${new Date(session.retryAt).toLocaleString()}`);
    if (session.error) console.log(`  • Error: ${session.error}`);
    for (const line of researchUsageSummary(engine.getUsage(session.id))) console.log(`  • ${line}`);
    if (activeStep) {
      console.log(`  • Current:  ${c.brightCyan}Step ${activeStep.stepNumber}/${session.totalSteps}:${c.reset} ${activeStep.title}`);
    }
    if (session.reportPath) {
      console.log(`  • Report:   ${c.green}${session.reportPath}${c.reset}`);
    }
    if (session.pdfPath) {
      console.log(`  • PDF:      ${c.green}${session.pdfPath}${c.reset}`);
    }

    if (steps.length > 0) {
      console.log(`\n  ${c.dim}Execution Steps:${c.reset}`);
      for (const s of steps) {
        const icon = s.status === 'completed' ? `${c.green}✓${c.reset}` : s.status === 'running' ? `${c.cyan}⠋${c.reset}` : s.status === 'failed' ? `${c.red}✗${c.reset}` : `${c.gray}○${c.reset}`;
        console.log(`    ${icon} ${s.stepNumber}. ${s.title}`);
      }
    }
    console.log();
    return;
  }

  if (subCmd === 'rebuild') {
    if (!rest) console.log('Usage: /research rebuild <mission-id>');
    else {
      try {
        engine.rebuildBriefing(rest);
        console.log(`Queued a new briefing from existing evidence for ${rest}.`);
      } catch (error) { console.error(String(error)); }
    }
    return;
  }

  if (subCmd === 'report') {
    if (!rest) {
      console.log('Usage: /research report <mission-id>');
      return;
    }
    const [id, document] = rest.split(/\s+/, 2);
    const { session } = await engine.getStatus(id);
    if (!session) {
      console.log(`Research mission ${rest} was not found.`);
      return;
    }
    if (document) {
      await handleResearchWorkspaceCommand('doc', `show ${id} ${document}`, engine);
      return;
    }
    const findings = session.findings.map(finding => `- ${finding.claim} (${finding.url ?? finding.source})`);
    printResearchText(engine.getWorkingReport(session) || ['Working findings', ...(findings.length ? findings : ['No findings committed yet.'])].join('\n'));
    if (session.reportPath) console.log(`Markdown: ${session.reportPath}`);
    if (session.pdfPath) console.log(`PDF: ${session.pdfPath}`);
    return;
  }

  if (subCmd === 'stop') {
    if (!rest) {
      console.log('Usage: /research stop <mission-id>');
      return;
    }
    try {
      const stopped = await engine.stopMission(rest);
      const report = stopped ? (await engine.getStatus(rest)).session?.reportPath : undefined;
      console.log(stopped ? `Stopped research mission ${rest}. Checkpoint saved to ${report}.` : `Cannot stop mission ${rest} in its current state.`);
    } catch (error) {
      console.error(String(error));
    }
    return;
  }

  if (subCmd === 'cancel') {
    if (!rest) {
      console.log(`${c.yellow}Usage:${c.reset} /research cancel <mission-id>\n`);
      return;
    }
    const ok = await engine.cancelMission(rest);
    if (ok) {
      console.log(`${c.green}✓ Cancelled research mission ${rest}.${c.reset}\n`);
    } else {
      console.log(`${c.red}Mission ${rest} not found or already completed.${c.reset}\n`);
    }
    return;
  }

  if (subCmd === 'pause') {
    if (!rest) {
      console.log(`${c.yellow}Usage:${c.reset} /research pause <mission-id>\n`);
      return;
    }
    const ok = await engine.pauseMission(rest);
    console.log(ok ? `${c.yellow}⏸ Paused mission ${rest}.${c.reset}\n` : `${c.red}Could not pause ${rest}.${c.reset}\n`);
    return;
  }

  if (subCmd === 'resume') {
    if (!rest) {
      console.log(`${c.yellow}Usage:${c.reset} /research resume <mission-id>\n`);
      return;
    }
    const ok = await engine.resumeMission(rest);
    console.log(ok ? `${c.green}▶ Resumed mission ${rest}.${c.reset}\n` : `${c.red}Could not resume ${rest}.${c.reset}\n`);
    return;
  }

  // Otherwise treat entire rawInput as research topic
  const deep = /^(?:-d|--depth\s+deep)(?:\s+--(?=\s|$))?(?:\s+|$)/i.exec(rawInput.trim());
  const input = deep ? rawInput.trim().slice(deep[0].length).trim() : rawInput.trim();
  const actionPlan = Boolean(deep && /^--action-plan(?:\s|$)/i.test(input));
  const topic = actionPlan ? input.replace(/^--action-plan\s*/i, '') : input;
  if (!topic || (subCmd === '--depth' && !deep)) {
    console.log('Usage: /research -d <topic>');
    return;
  }
  const session = await engine.startMission(topic, deep ? 'deep' : 'brief', actionPlan);

  console.log(`\n${c.cyan}┌─────────────────────────────────────────────────────────────┐${c.reset}`);
  console.log(`${c.cyan}│${c.reset} ${c.bold}${c.brightCyan}🚀 Autonomous Research Matrix Dispatched${c.reset}                   ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}                                                             ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  • Mission ID:  ${c.brightYellow}${session.id.padEnd(42)}${c.reset} ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  • Topic:       ${c.bold}"${session.topic.slice(0, 39).padEnd(39)}"${c.reset} ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  • Heartbeat:   ${c.green}Tick engine active (3.5-second interval)${c.reset}     ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  • Providers:   ${c.dim}Configured free model providers${c.reset}              ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  • Deliverable: ${c.cyan}~/Downloads (Markdown + PDF)${c.reset}                 ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}                                                             ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}│${c.reset}  ${c.dim}JARVIS remains unblocked. Chat as normal or run /research status.${c.reset} ${c.cyan}│${c.reset}`);
  console.log(`${c.cyan}└─────────────────────────────────────────────────────────────┘${c.reset}\n`);
  console.log(`Open the dashboard with /research dashboard ${session.id}\n`);
}

function renderProgressBar(pct: number): string {
  const width = 10;
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  const empty = Math.max(0, width - filled);
  return `${c.cyan}[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${pct}%${c.reset}`;
}

// ─── One-Shot Execution Mode ──────────────────────────────────────────────────

async function runOneShot(prompt: string, voiceMode = false) {
  const sys = await initJarvisSystem(false);
  const voice = new CliVoiceSession();
  if (voiceMode) {
    try {
      await voice.setEnabled(true);
    } catch (err) {
      console.warn(`${c.yellow}Voice Mode disabled:${c.reset} ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const spinner = new JarvisSpinner();
  spinner.start();
  let streamStarted = false;

  try {
    const ctx = await sys.pipeline.buildContext(prompt, []);
    const stream = sys.router.stream(ctx.messages);
    let fullResponse = '';

    if (voice.isEnabled()) voice.beginTurn();
    for await (const chunk of stream) {
      if (!streamStarted) {
        spinner.stop(true);
        streamStarted = true;
      }
      fullResponse += chunk;
      process.stdout.write(chunk);
      if (voice.isEnabled()) voice.pushToken(chunk);
    }
    if (voice.isEnabled()) voice.endStream();
    if (!streamStarted) spinner.stop(true);
    process.stdout.write('\n');

    ctx.response = fullResponse;
    await sys.pipeline.runPostLlm(ctx);
    if (ctx.metadata.mailboxReceipts?.length) console.log(ctx.metadata.mailboxReceipts.join('\n'));

    if (Array.isArray(ctx.metadata.toolResults) && ctx.metadata.toolResults.length > 0) {
      const results = ctx.metadata.toolResults as Array<{ tool: string; ok: boolean; denied?: boolean; tier: string; exitCode?: number }>;
      const summary = results
        .map((r) => {
          const icon = r.denied ? `${c.yellow}⛔` : r.ok ? `${c.green}✓` : `${c.red}✖`;
          const lbl = r.denied ? `denied (${r.tier})` : r.ok ? 'ok' : `exit ${r.exitCode ?? 1}`;
          return `${icon} ${r.tool}${c.reset} ${c.dim}(${lbl})${c.reset}`;
        })
        .join(` ${c.dim}·${c.reset} `);
      console.log(`\n${summary}`);
      const finalText = typeof ctx.metadata.toolFinalResponse === 'string' ? ctx.metadata.toolFinalResponse.trim() : '';
      if (finalText) {
        console.log(`\n${renderMarkdownToAnsi(finalText)}\n`);
      }
    }

    if (ctx.metadata.fileCreated) {
      const f = ctx.metadata.fileCreated as any;
      console.log(`\n${c.green}✓ ${f.type === 'pdf' ? 'PDF compiled' : 'File saved'}:${c.reset} ${c.cyan}${f.path}${c.reset} (${(f.size / 1024).toFixed(1)} KB)`);
      voice.speakNotice(`Saved ${basename(f.path)}.`);
    }

    if (voice.isEnabled()) {
      await voice.waitForPlayback();
    }
  } catch (err: any) {
    voice.stop();
    spinner.stop(true);
    console.error(`\n${c.red}Error:${c.reset} ${err.message}`);
    process.exit(1);
  }
}

// ─── Main Dispatcher ──────────────────────────────────────────────────────────

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === '--research-worker' && rawArgs[1]) {
    await runResearchWorker(rawArgs[1]);
    return;
  }

  const voiceMode = rawArgs.includes('--voice');
  const args = rawArgs.filter((a) => a !== '--voice');

  if (args.length > 0) {
    const fullInput = args.join(' ').trim();
    if (fullInput.startsWith('/')) {
      if (isResearchDocumentHelp(fullInput)) {
        await showResearchDocumentHelp();
        return;
      }
      const sys = await initJarvisSystem(false);
      const dashboard = researchDashboardCommand(fullInput);
      if (dashboard) {
        await showResearchDashboard(sys.researchEngine, dashboard.id);
        process.exit(0);
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      await handleSlashCommand(fullInput, sys, rl, []);
      rl.close();
      process.exit(0);
    }
    await runOneShot(fullInput, voiceMode);
  } else {
    await runInteractiveRepl(voiceMode);
  }
}

const isDirectRun = Boolean(
  process.argv[1] &&
  (process.argv[1].endsWith('jarvis-cli.ts') ||
   process.argv[1].endsWith('jarvis-cli.js') ||
   basename(process.argv[1]) === 'jarvis')
);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
