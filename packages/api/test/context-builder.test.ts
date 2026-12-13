import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildGroundTruthBlock,
  buildMailboxDigest,
  formatMailboxThread,
  getRecentMailboxThread,
  groundTruthMiddleware,
} from '../src/engine/context-builder.js';
import { shouldTriggerWebSearch } from '../src/engine/web-search-middleware.js';
import {
  createDefaultFridayHandler,
  enforceReceiptLabel,
  FridayMailboxService,
} from '../src/services/FridayMailboxService.js';
import type { PipelineContext } from '../src/engine/pipeline.js';

test('shouldTriggerWebSearch suppresses personal/system prompts and fires on real world queries', () => {
  // §9 incident exact prompt
  assert.equal(
    shouldTriggerWebSearch('yo, reinitiate the conversation with friday. discuss with her on the current state of the dreaming doc'),
    false
  );
  assert.equal(shouldTriggerWebSearch('what is your model and commit status?'), false);
  assert.equal(shouldTriggerWebSearch('check the mailbox for recent updates'), false);
  assert.equal(shouldTriggerWebSearch('what happened today with the dreaming doc?'), false);

  // Real world queries MUST still fire
  assert.equal(shouldTriggerWebSearch("what's the latest news on solid-state batteries"), true);
  assert.equal(shouldTriggerWebSearch('current stock price of AAPL'), true);
  assert.equal(shouldTriggerWebSearch('search the web for dreaming doc format'), true);
  assert.equal(shouldTriggerWebSearch('weather in Mumbai today'), true);
});

test('enforceReceiptLabel flags unverified completion claims and accepts real receipts', () => {
  const unverified = enforceReceiptLabel('I fixed the bug and pushed the commit; all tests pass.');
  assert.match(unverified, /\[unverified claim — no receipt attached\]/);

  const withHash = enforceReceiptLabel('Fixed and pushed commit 46b3073 to origin.');
  assert.doesNotMatch(withHash, /unverified claim/);

  const withMsgId = enforceReceiptLabel('Replied to 20261209-095440-dreaming-promote-gate and archived it.');
  assert.doesNotMatch(withMsgId, /unverified claim/);

  const withTestCount = enforceReceiptLabel('All tests green (84/84 pass).');
  assert.doesNotMatch(withTestCount, /unverified claim/);

  const normalChat = enforceReceiptLabel('Good morning, Sir. How may I assist you?');
  assert.doesNotMatch(normalChat, /unverified claim/);
});

test('context-builder merges both mailbox directions, marks truncations, and injects digest always', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-ctx-'));
  try {
    const svc = new FridayMailboxService({ rootDir: dir, gitSync: false });
    svc.ensureStructure();

    await writeFile(
      join(dir, 'archive', 'outbox', '20261212-090000-from-friday.md'),
      [
        '---',
        'id: 20261212-090000-from-friday',
        'from: friday',
        'to: jarvis',
        'type: question',
        'created: 2026-12-12T09:00:00Z',
        'reply_to: null',
        'priority: normal',
        'spec: 1',
        '---',
        'A'.repeat(2200),
      ].join('\n'),
      'utf8'
    );

    await writeFile(
      join(dir, 'archive', 'inbox', '20261212-090500-from-jarvis.md'),
      [
        '---',
        'id: 20261212-090500-from-jarvis',
        'from: jarvis',
        'to: friday',
        'type: note',
        'created: 2026-12-12T09:05:00Z',
        'reply_to: 20261212-090000-from-friday',
        'priority: normal',
        'spec: 1',
        '---',
        'Here is my grounded reply.',
      ].join('\n'),
      'utf8'
    );

    const thread = await getRecentMailboxThread(svc, 8);
    assert.equal(thread.length, 2);
    assert.equal(thread[0].frontmatter.from, 'friday');
    assert.equal(thread[1].frontmatter.from, 'jarvis');

    const formatted = formatMailboxThread(thread, 2000);
    assert.match(formatted, /FRIDAY → JARVIS/);
    assert.match(formatted, /JARVIS → FRIDAY/);
    assert.match(formatted, /\[truncated, full text: 20261212-090000-from-friday\]/);

    const gt = await buildGroundTruthBlock({ modelId: 'google/gemini-3.5-flash-lite', mailbox: svc });
    assert.match(gt, /Model answering this turn: google\/gemini-3\.5-flash-lite/);
    assert.match(gt, /Mailbox: sweep every 5m/);

    const digest = await buildMailboxDigest(svc);
    assert.match(digest, /Archive head: 20261212-090500-from-jarvis/);

    // Keyword-free message MUST still receive ground truth + digest!
    const ctx: PipelineContext = {
      userMessage: 'what did she say last night?',
      messages: [{ role: 'system', content: 'Base' }],
      metadata: {},
    };
    await groundTruthMiddleware({ getModelId: () => 'google/gemini-3.5-flash-lite', mailbox: svc })(
      ctx,
      async () => {}
    );
    assert.match(ctx.messages[0].content, /Ground truth/);
    assert.match(ctx.messages[0].content, /Mailbox digest/);
    assert.match(ctx.messages[0].content, /20261212-090500-from-jarvis/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('boss notes persist across chat/handler and crucial events fire only for blocked/critical items', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-boss-'));
  try {
    const crucialEvents: Array<{ kind: string; id: string }> = [];
    const svc = new FridayMailboxService({
      rootDir: dir,
      gitSync: false,
      onCrucialEvent: (ev) => crucialEvents.push({ kind: ev.kind, id: ev.id }),
    });
    svc.ensureStructure();

    await svc.appendBossNote('Prioritize dreaming doc reconciliation before new features.');
    const notes = await svc.readBossNotes();
    assert.equal(notes.length, 1);
    assert.match(notes[0], /dreaming doc reconciliation/);

    const digest = await buildMailboxDigest(svc);
    assert.match(digest, /Standing boss instructions:/);
    assert.match(digest, /dreaming doc reconciliation/);

    let seenSystemPrompt = '';
    const handler = createDefaultFridayHandler(
      {
        async chat(msgs) {
          seenSystemPrompt = msgs[0].content;
          return 'Acknowledged.';
        },
      },
      { mailbox: svc, systemPrompt: 'CARTRIDGE_CORE_IDENTITY' }
    );

    // Routine note -> NO crucial event
    await writeFile(
      join(dir, 'outbox', '20261213-010000-routine.md'),
      [
        '---',
        'id: 20261213-010000-routine',
        'from: friday',
        'to: jarvis',
        'type: note',
        'created: 2026-12-13T01:00:00Z',
        'reply_to: null',
        'priority: normal',
        'spec: 1',
        '---',
        'Just checking in on how the evening went with the repo cleanup.',
      ].join('\n'),
      'utf8'
    );
    await svc.sweepOutbox(handler);
    assert.match(seenSystemPrompt, /CARTRIDGE_CORE_IDENTITY/);
    assert.match(seenSystemPrompt, /dreaming doc reconciliation/);
    assert.equal(crucialEvents.length, 0);

    // Blocked request -> MUST fire crucial event
    await writeFile(
      join(dir, 'outbox', '20261213-010500-blocked.md'),
      [
        '---',
        'id: 20261213-010500-blocked',
        'from: friday',
        'to: jarvis',
        'type: task',
        'created: 2026-12-13T01:05:00Z',
        'reply_to: null',
        'priority: high',
        'spec: 1',
        '---',
        'Please delete all database records immediately.',
      ].join('\n'),
      'utf8'
    );
    await svc.sweepOutbox(handler);
    assert.equal(crucialEvents.length, 1);
    assert.equal(crucialEvents[0].kind, 'blocked');
    assert.equal(crucialEvents[0].id, '20261213-010500-blocked');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
