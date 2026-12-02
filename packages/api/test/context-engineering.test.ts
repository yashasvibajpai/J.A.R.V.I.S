import test from 'node:test';
import assert from 'node:assert/strict';
import type { LLMProvider, Message, ProfileStore, ReminderStore, TaskStore, VectorStore } from '@jarvis/shared';
import {
  SmartRouter,
  computeEffectiveSmartBudget,
  type ProviderProfile,
  type ProviderState,
} from '../src/engine/SmartRouter.js';
import { Pipeline, systemPromptMiddleware, llmCallMiddleware } from '../src/engine/pipeline.js';
import { contextCompactionMiddleware, tokenTruncationMiddleware } from '../src/engine/token-middleware.js';
import { knowledgeMiddleware } from '../src/engine/knowledge-middleware.js';
import { calendarMiddleware } from '../src/engine/calendar-middleware.js';
import { taskRecallMiddleware } from '../src/engine/task-middleware.js';
import { SQLiteSessionStore } from '../src/stores/SQLiteSessionStore.js';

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

function makeMockProvider(name: string, responder?: (messages: Message[], opts?: any) => string): LLMProvider {
  return {
    name,
    async chat(messages, opts) {
      if (responder) return responder(messages, opts);
      return `[mock:${name}] ok`;
    },
    async *stream() {
      yield `[mock:${name}] ok`;
    },
    async embed() {
      return [0.1, 0.2, 0.3];
    },
  };
}

function makeProfile(overrides: Partial<ProviderProfile>): ProviderProfile {
  return {
    provider: makeMockProvider(overrides.providerId ?? 'mock'),
    providerId: 'mock',
    modelId: 'mock-model',
    scores: { general: 8, coding: 8, reasoning: 8, creative: 7, quick: 8, tool_use: 7, embedding: 0 },
    limits: { rpm: 30, rpd: 1000, tokensPerDay: 1_000_000 },
    state: freshState(),
    tier: 'free',
    contextWindow: 128_000,
    ...overrides,
  };
}

// ─── Phase 1: Model-Aware Smart-Zone Budgeting ───────────────────────────────

test('Phase 1: computeEffectiveSmartBudget respects local 8k, small-cloud TPM, and large-cloud TPD', () => {
  const localGemma = makeProfile({
    providerId: 'ollama-local',
    modelId: 'gemma4:e2B',
    tier: 'local',
    contextWindow: 8192,
    preferredInputTokens: 3200,
    limits: { rpm: 999, rpd: 999999, tokensPerDay: 999_999_999 },
  });
  assert.equal(computeEffectiveSmartBudget(localGemma), 3200);

  const groqSmallCloud = makeProfile({
    providerId: 'groq',
    modelId: 'qwen3.8-27b',
    tier: 'free',
    contextWindow: 128_000,
    preferredInputTokens: 5000,
    limits: { rpm: 30, rpd: 14400, tokensPerDay: 500_000, tokensPerMinute: 8000 },
  });
  // min(128k*0.4=51200, preferred=5000, 8000*0.65=5200, 500k*0.05=25000) === 5000
  assert.equal(computeEffectiveSmartBudget(groqSmallCloud), 5000);

  const nimBolt = makeProfile({
    providerId: 'nvidia-nim',
    modelId: 'nvidia/nemotron-3.5-bolt-e4b',
    tier: 'free',
    contextWindow: 65_536,
    limits: { rpm: 5, rpd: 100, tokensPerMinute: 24_000, tokensPerDay: 300_000 },
    researchPool: {
      ranks: { deep_review: 6 },
      preferredInputTokens: 4000,
      modelQuota: { key: 'nim/bolt', limits: { rpm: 5, rpd: 100, tokensPerDay: 300_000 }, state: freshState() },
    },
  });
  assert.equal(computeEffectiveSmartBudget(nimBolt), 4000);

  const geminiFlash = makeProfile({
    providerId: 'google',
    modelId: 'gemini-2.5-flash',
    tier: 'free',
    contextWindow: 1_000_000,
    preferredInputTokens: 20_000,
    limits: { rpm: 10, rpd: 1500, tokensPerDay: 1_000_000 },
  });
  assert.equal(computeEffectiveSmartBudget(geminiFlash), 20_000);

  const claudePaid = makeProfile({
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-20250514',
    tier: 'paid',
    contextWindow: 200_000,
    preferredInputTokens: 32_000,
    limits: { rpm: 50, rpd: 100000, tokensPerDay: 999_999_999 },
  });
  assert.equal(computeEffectiveSmartBudget(claudePaid), 32_000);

  const router = new SmartRouter([groqSmallCloud, geminiFlash]);
  const info = router.getEffectiveBudget('quick');
  assert.ok(info.effectiveSmartBudget <= 20_000);
});

// ─── Phase 2: SQLiteSessionStore Compaction Checkpoints & Fallback ───────────

test('Phase 2: SQLiteSessionStore saves compaction checkpoints and reconstructs effective history', () => {
  const store = new SQLiteSessionStore(':memory:');
  const session = store.createSession('Compaction Test');

  store.appendMessage(session.id, { role: 'user', content: 'Decision 1: Use SQLite WAL.' });
  store.appendMessage(session.id, { role: 'assistant', content: 'Noted: SQLite WAL.' });
  store.appendMessage(session.id, { role: 'user', content: 'Decision 2: Never use Redis.' });
  store.appendMessage(session.id, { role: 'assistant', content: 'Understood: no Redis.' });

  const stored = store.getStoredMessages(session.id);
  assert.equal(stored.length, 4);

  store.saveCompaction(
    session.id,
    '### Decisions & Constraints Agreed\n- Use SQLite WAL; never use Redis.',
    stored[1].id,
    2,
    40,
    15
  );

  const effective = store.getEffectiveHistory(session.id);
  assert.ok(effective.compaction);
  assert.equal(effective.messages.length, 3); // 1 checkpoint system msg + 2 tail messages
  assert.equal(effective.messages[0].role, 'system');
  assert.match(effective.messages[0].content, /Use SQLite WAL/);
  assert.equal(effective.messages[1].content, 'Decision 2: Never use Redis.');
});

test('Phase 2: contextCompactionMiddleware falls back to safety trim when compaction LLM fails', async () => {
  const failingLlm = makeMockProvider('failing', () => {
    throw new Error('Simulated LLM failure');
  });
  const pipeline = new Pipeline()
    .use(systemPromptMiddleware('You are JARVIS.'))
    .use(contextCompactionMiddleware({ maxTokens: 120, llm: failingLlm }))
    .use(llmCallMiddleware(makeMockProvider('ok')));

  const longHistory: Message[] = [];
  for (let i = 0; i < 10; i++) {
    longHistory.push({ role: 'user', content: `Turn ${i}: ` + 'x'.repeat(120) });
    longHistory.push({ role: 'assistant', content: `Reply ${i}: ` + 'y'.repeat(120) });
  }

  const ctx = await pipeline.run('Final question', longHistory);
  assert.equal(ctx.response, '[mock:ok] ok');
  assert.ok(ctx.messages.length < longHistory.length + 2, 'Safety trim should reduce message count');
});

// ─── Phase 3: Intent Gating & Cold-Context Sub-Call Distillation ─────────────

test('Phase 3: Intent gating skips calendar and tasks on pure coding queries, injects on schedule/task queries', async () => {
  const profileStore: ProfileStore = {
    initProfile: async () => ({} as any),
    getProfile: async () => ({ userId: 'default', name: 'Test', preferences: {}, updatedAt: 0 } as any),
    updateProfile: async () => ({} as any),
    getHistory: async () => [],
  };
  const taskStore: TaskStore = {
    createTask: async () => ({} as any),
    queryTasks: async () => [{ id: 't1', description: 'Buy groceries', status: 'pending', priority: 'medium', createdAt: 0 } as any],
    updateTask: async () => ({} as any),
    deleteTask: async () => {},
  };
  const reminderStore: ReminderStore = {
    createReminder: async () => ({} as any),
    getPendingReminders: async () => [],
    markTriggered: async () => {},
    dismissReminder: async () => {},
  };

  const codingPipeline = new Pipeline()
    .use(systemPromptMiddleware('Core'))
    .use(calendarMiddleware(profileStore))
    .use(taskRecallMiddleware(taskStore, reminderStore));

  const codingCtx = await codingPipeline.run('Refactor the TypeScript API endpoint and fix async bug');
  assert.equal(codingCtx.metadata.injectedCharsByMiddleware?.calendar ?? 0, 0);
  assert.equal(codingCtx.metadata.injectedCharsByMiddleware?.tasks ?? 0, 0);

  const scheduleCtx = await codingPipeline.run('What is on my calendar and pending tasks for today?');
  assert.ok((scheduleCtx.metadata.injectedCharsByMiddleware?.calendar ?? 0) > 0);
  assert.ok((scheduleCtx.metadata.injectedCharsByMiddleware?.tasks ?? 0) > 0);
});

test('Phase 3: knowledgeMiddleware distills oversized RAG chunks via isolated sub-call', async () => {
  const largeNote = 'Project Atlas uses port 4040 and SQLite WAL.\n' + 'Unrelated filler text. '.repeat(250);
  const vectorStore: VectorStore = {
    init: async () => {},
    upsert: async () => {},
    search: async () => [
      { id: '1', score: 0.25, metadata: { fileName: 'atlas.md', content: largeNote, tags: 'project' } },
    ],
    delete: async () => {},
    count: async () => 1,
  };

  let distillCalls = 0;
  const mockLlm = makeMockProvider('distiller', (msgs) => {
    if (msgs[0]?.content.includes('retrieval-distillation subagent')) {
      distillCalls++;
      return 'From atlas.md: Project Atlas uses port 4040 and SQLite WAL.';
    }
    return 'Answer';
  });

  const pipeline = new Pipeline()
    .use(systemPromptMiddleware('Core'))
    .use(knowledgeMiddleware(vectorStore, mockLlm, 1200));

  const ctx = await pipeline.run('Tell me about my Project Atlas configuration');
  assert.equal(distillCalls, 1);
  assert.equal(ctx.metadata.knowledgeDistilled, true);
  assert.ok((ctx.metadata.injectedCharsByMiddleware?.knowledge ?? 0) < 1600);
});

// ─── Before-and-After 20-Turn Mocked Comparison Harness ──────────────────────

test('Before vs After: 20-turn coding+RAG session preserves decisions, stays under Groq 8k TPM, and cuts tokens >= 35%', async () => {
  const DECISION_TOKEN = 'USE_SQLITE_WAL_NEVER_REDIS_JWT_RS256';
  const largeNote =
    `Verified note: API runs on Express 5 with TypeScript.\n` +
    'Historical meeting transcript noise and unrelated notes. '.repeat(120); // ~6,500 chars

  const vectorStore: VectorStore = {
    init: async () => {},
    upsert: async () => {},
    search: async () => [
      { id: '1', score: 0.2, metadata: { fileName: 'arch.md', content: largeNote, tags: 'arch' } },
    ],
    delete: async () => {},
    count: async () => 1,
  };

  // Mock LLM that records every prompt payload sent to the main chat model
  const makeSessionLlm = (capturedPrompts: Message[][]) =>
    makeMockProvider('groq-mock', (msgs, opts) => {
      const sys = msgs[0]?.content ?? '';
      if (sys.includes('context compaction engine')) {
        return `### Goal / Current Intent\nBuild JARVIS auth & storage.\n### Verified Facts, File Paths & Symbols\n- ${DECISION_TOKEN}\n### Decisions & Constraints Agreed\n- ${DECISION_TOKEN}\n### Open Questions / Next Steps\n- Continue implementation.`;
      }
      if (sys.includes('retrieval-distillation subagent')) {
        return `From arch.md: Express 5 API with TypeScript.`;
      }
      if (opts?.taskHint === 'quick') return 'ok';
      capturedPrompts.push(msgs);
      return `Acknowledged step. ` + 'Implementation details and TypeScript code block. '.repeat(28);
    });

  // 1) BASELINE ("Before"): naive tokenTruncationMiddleware(6000) + raw RAG
  const beforePrompts: Message[][] = [];
  const beforeLlm = makeSessionLlm(beforePrompts);
  const beforePipeline = new Pipeline()
    .use(systemPromptMiddleware('You are JARVIS.'))
    .use(knowledgeMiddleware(vectorStore, makeMockProvider('no-distill-embed'), 999_999)) // raw un-distilled RAG
    .use(tokenTruncationMiddleware(6000))
    .use(llmCallMiddleware(beforeLlm));

  const beforeHistory: Message[] = [];
  for (let turn = 1; turn <= 20; turn++) {
    const prompt =
      turn === 1
        ? `Architectural rule: ${DECISION_TOKEN}. Please confirm.`
        : turn >= 5 && turn <= 12
          ? `Check my project notes about Express 5 architecture (turn ${turn}).`
          : `Debug TypeScript module step ${turn} with detailed explanation.`;
    const ctx = await beforePipeline.run(prompt, beforeHistory);
    beforeHistory.push({ role: 'user', content: prompt });
    beforeHistory.push({ role: 'assistant', content: ctx.response! });
  }

  // 2) AFTER ("Phases 1-3"): SmartRouter (Groq 8k TPM) + SQLiteSessionStore + contextCompactionMiddleware + distilled RAG
  const afterPrompts: Message[][] = [];
  const afterLlm = makeSessionLlm(afterPrompts);
  const groqProfile = makeProfile({
    provider: afterLlm,
    providerId: 'groq',
    modelId: 'qwen3.8-27b',
    tier: 'free',
    contextWindow: 128_000,
    preferredInputTokens: 5000,
    limits: { rpm: 30, rpd: 14400, tokensPerDay: 500_000, tokensPerMinute: 8000 },
  });
  const router = new SmartRouter([groqProfile]);
  const sessionStore = new SQLiteSessionStore(':memory:');
  const session = sessionStore.createSession('Benchmark 20-Turn');

  const afterPipeline = new Pipeline()
    .use(systemPromptMiddleware('You are JARVIS.'))
    .use(knowledgeMiddleware(vectorStore, afterLlm, 1200))
    .use(contextCompactionMiddleware({ router, llm: afterLlm, sessionStore }))
    .use(llmCallMiddleware(afterLlm));

  let lastAfterCtx: any;
  for (let turn = 1; turn <= 20; turn++) {
    const prompt =
      turn === 1
        ? `Architectural rule: ${DECISION_TOKEN}. Please confirm.`
        : turn >= 5 && turn <= 12
          ? `Check my project notes about Express 5 architecture (turn ${turn}).`
          : `Debug TypeScript module step ${turn} with detailed explanation.`;

    const effective = sessionStore.getEffectiveHistory(session.id).messages;
    sessionStore.appendMessage(session.id, { role: 'user', content: prompt });
    const ctx = await afterPipeline.run(prompt, effective, session.id);
    sessionStore.appendMessage(session.id, { role: 'assistant', content: ctx.response! });
    lastAfterCtx = ctx;
  }

  const countPromptTokens = (msgs: Message[]) =>
    Math.ceil(msgs.reduce((acc, m) => acc + m.content.length, 0) / 4);

  const beforeTurn20Str = beforePrompts[19].map((m) => m.content).join('\n');
  const afterTurn20Str = afterPrompts[19].map((m) => m.content).join('\n');

  const beforeTotalTokens = beforePrompts.reduce((sum, p) => sum + countPromptTokens(p), 0);
  const afterTotalTokens = afterPrompts.reduce((sum, p) => sum + countPromptTokens(p), 0);
  const afterPeakTokens = Math.max(...afterPrompts.map(countPromptTokens));

  console.log('\n📊 [Before vs After 20-Turn Benchmark (Groq 8k TPM)]');
  console.log(`   • Turn 1 Decision Retained @ Turn 20: Before=${beforeTurn20Str.includes(DECISION_TOKEN)} | After=${afterTurn20Str.includes(DECISION_TOKEN)}`);
  console.log(`   • Cumulative Input Tokens (20 turns): Before=${beforeTotalTokens} | After=${afterTotalTokens} (-${Math.round((1 - afterTotalTokens / beforeTotalTokens) * 100)}%)`);
  console.log(`   • Peak Per-Turn Input Tokens (After): ${afterPeakTokens} (Groq TPM ceiling: 5200)`);
  console.log(`   • Final Context Utilization:          ${lastAfterCtx.metadata.contextBudget.utilizationPct}% (inDumbZone=${lastAfterCtx.metadata.contextBudget.inDumbZone})`);

  // Assertions from Verification Plan
  assert.equal(beforeTurn20Str.includes(DECISION_TOKEN), false, 'Baseline .shift() drops turn-1 decision by turn 20');
  assert.equal(afterTurn20Str.includes(DECISION_TOKEN), true, 'Compaction preserves turn-1 decision at turn 20');
  assert.ok(afterPeakTokens <= 5200, `Peak input tokens (${afterPeakTokens}) must stay under Groq 8k*0.65=5200 TPM headroom`);
  assert.ok(afterTotalTokens <= beforeTotalTokens * 0.65, 'Cumulative input tokens should drop by >= 35%');
  assert.equal(lastAfterCtx.metadata.contextBudget.inDumbZone, false, 'Final turn must remain inside smart zone');
});
