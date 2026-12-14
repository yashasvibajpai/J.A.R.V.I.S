import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BossQuestionQueue, formatRelativeAge } from '../src/services/BossQuestionQueue.js';
import {
  FridayMailboxService,
  createDefaultFridayHandler,
  extractBossQuestion,
  parseMailboxMarkdown,
  relayCrucialMailboxEvent,
  type CrucialMailboxEvent,
} from '../src/services/FridayMailboxService.js';
import { TelegramService } from '../src/services/TelegramService.js';
import { buildGroundTruthBlock, buildMailboxDigest } from '../src/engine/context-builder.js';

test('BossQuestionQueue enqueues idempotently and matches 3-tier replies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-bq-'));
  try {
    const queue = new BossQuestionQueue(join(dir, 'shared', 'boss-queue.json'));
    const first = await queue.enqueue({
      mailboxTaskId: '20261213-090000-deploy-check',
      questionVerbatim: 'Should we cut over prod DNS today?',
      channel: 'telegram',
      now: new Date('2026-12-13T09:00:00Z'),
    });
    assert.equal(first.created, true);

    const dup = await queue.enqueue({
      mailboxTaskId: '20261213-090000-deploy-check',
      questionVerbatim: 'Duplicate ask',
      channel: 'telegram',
    });
    assert.equal(dup.created, false);
    assert.equal(dup.item.id, first.item.id);

    await queue.setTelegramMessageId(first.item.id, 4242);

    // Tier 3: single pending plain text
    assert.equal(await queue.matchIncomingReply('Yes', 4243), null);
    assert.equal(await queue.matchIncomingReply('What is on my calendar?'), null);
    assert.equal(await queue.matchIncomingReply('Yes', undefined, Date.now() + 121_000), null);
    const singleMatch = await queue.matchIncomingReply('Yes');
    assert.equal(singleMatch?.matchedBy, 'single_pending');
    assert.equal(singleMatch?.item.id, first.item.id);

    // Add second pending question -> plain text becomes ambiguous
    const second = await queue.enqueue({
      mailboxTaskId: '20261213-090500-budget-cap',
      questionVerbatim: 'Approve $50 credit top-up?',
      channel: 'telegram',
      now: new Date('2026-12-13T09:05:00Z'),
    });
    assert.equal(await queue.matchIncomingReply('Wait until Monday morning.'), null);

    // Tier 2: Telegram reply_to_message_id resolves unambiguously
    const replyMatch = await queue.matchIncomingReply('Go ahead Monday.', 4242);
    assert.equal(replyMatch?.matchedBy, 'telegram_reply');
    assert.equal(replyMatch?.item.id, first.item.id);

    // Tier 1: Explicit /answer <id> resolves either item
    const explicitMatch = await queue.matchIncomingReply(`/answer ${second.item.id} Approved up to $50`);
    assert.equal(explicitMatch?.matchedBy, 'explicit_id');
    assert.equal(explicitMatch?.item.id, second.item.id);
    assert.equal(explicitMatch?.answerText, 'Approved up to $50');

    const answered = await queue.markAnswered(second.item.id, 'Approved up to $50', new Date('2026-12-13T09:10:00Z'));
    assert.equal(answered?.status, 'answered');
    assert.equal((await queue.list('pending')).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('BossQuestionQueue fires 4h reminder once and expires at 48h', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-bq-ttl-'));
  try {
    const queue = new BossQuestionQueue(join(dir, 'boss-queue.json'));
    const t0 = new Date('2026-12-13T00:00:00Z');
    const { item } = await queue.enqueue({
      mailboxTaskId: '20261213-000000-confirm-slot',
      questionVerbatim: 'Confirm 4pm slot?',
      channel: 'telegram',
      now: t0,
    });

    const t5h = new Date('2026-12-13T05:00:00Z');
    const firstTick = await queue.processTimeouts({ now: t5h });
    assert.equal(firstTick.reminders.length, 1);
    assert.equal(firstTick.reminders[0].id, item.id);
    assert.equal(firstTick.expired.length, 0);

    // Reminder does not fire a second time at 6h
    const t6h = new Date('2026-12-13T06:00:00Z');
    const secondTick = await queue.processTimeouts({ now: t6h });
    assert.equal(secondTick.reminders.length, 0);

    // 49h -> expires
    const t49h = new Date('2026-12-15T01:00:00Z');
    const thirdTick = await queue.processTimeouts({ now: t49h });
    assert.equal(thirdTick.expired.length, 1);
    assert.equal((await queue.list('pending')).length, 0);
    assert.equal((await queue.list('expired')).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('FridayMailboxService holds needs_boss task open until Boss answers verbatim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-boss-loop-'));
  try {
    const events: CrucialMailboxEvent[] = [];
    const svc = new FridayMailboxService({
      rootDir: dir,
      gitSync: false,
      cliHeartbeatPath: '',
      immediateTelegramForBoss: true,
      onCrucialEvent: (ev) => events.push(ev),
    });
    svc.ensureStructure();

    const taskId = '20261213-091500-friday-verify';
    await writeFile(
      join(dir, 'outbox', `${taskId}.md`),
      [
        '---',
        `id: ${taskId}`,
        'from: friday',
        'to: jarvis',
        'type: task',
        'created: 2026-12-13T09:15:00Z',
        'reply_to: null',
        'priority: normal',
        'needs_boss: true',
        'spec: 1',
        '---',
        '',
        '**Question:** Ask Yashasvi directly: did you finish reviewing the GST invoice?',
      ].join('\n'),
      'utf8'
    );

    const sweep1 = await svc.sweepOutbox(async () => ({
      replyType: 'result',
      status: 'done',
      summary: 'should not run LLM handler when awaiting boss',
    }));
    assert.equal(sweep1.processed[0]?.status, 'replied');
    assert.match(sweep1.processed[0]?.summary ?? '', /^Queued for Boss \(bq-/);
    // Open task remains in outbox until answered
    assert.equal(existsSync(join(dir, 'outbox', `${taskId}.md`)), true);
    assert.equal(existsSync(join(dir, 'archive', 'outbox', `${taskId}.md`)), false);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, 'awaiting_boss');
    assert.ok(events[0]?.queueId?.startsWith('bq-'));

    // Relay formats awaiting-boss banner and saves telegramMessageId back on queue item
    const sentMessages: string[] = [];
    relayCrucialMailboxEvent(
      {
        isConfigured: () => true,
        sendMessage: async (text) => {
          sentMessages.push(text);
          return { ok: true, messageId: 9001 };
        },
      },
      svc,
      events[0]
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.match(sentMessages[0] ?? '', /FRIDAY · 1 question waiting on you/);
    assert.doesNotMatch(sentMessages[0] ?? '', /20261213-091500-friday-verify/);
    assert.doesNotMatch(sentMessages[0] ?? '', /awaiting_boss/);
    const queuedAfterSend = await svc.bossQueue.getById(events[0].queueId!);
    assert.equal(queuedAfterSend?.telegramMessageId, 9001);

    // Re-sweep while still pending skips without emitting duplicate awaiting_boss
    const sweep2 = await svc.sweepOutbox();
    assert.equal(sweep2.processed[0]?.status, 'skipped');
    assert.equal(events.length, 1);

    // Boss replies verbatim via Telegram reply-to-message
    const submitted = await svc.submitBossAnswer('Yes, approved the GST invoice this morning.', 9001);
    assert.ok(submitted);
    assert.equal(existsSync(join(dir, 'outbox', `${taskId}.md`)), false);
    assert.equal(existsSync(join(dir, 'archive', 'outbox', `${taskId}.md`)), true);

    const inboxFiles = (await readdir(join(dir, 'inbox'))).filter((f) => f.endsWith('.md'));
    assert.equal(inboxFiles.length, 2); // pending + done boss-answer
    const doneRaw = await readFile(submitted.reply.filePath, 'utf8');
    const parsedDone = parseMailboxMarkdown(doneRaw, submitted.reply.fileName, submitted.reply.filePath);
    assert.ok(parsedDone);
    assert.match(parsedDone.body, /Status: done/);
    assert.match(parsedDone.body, /Yes, approved the GST invoice this morning\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Refusal replies emit declined instead of completed_major and mail surface includes decisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-decline-'));
  try {
    const events: CrucialMailboxEvent[] = [];
    const svc = new FridayMailboxService({
      rootDir: dir,
      gitSync: false,
      cliHeartbeatPath: '',
      immediateTelegramForBoss: true,
      onCrucialEvent: (ev) => events.push(ev),
    });
    svc.ensureStructure();

    await svc.appendDecision('Deployments only on Tuesday mornings.', 'msg-1');

    const taskId = '20261213-092000-push-prod';
    await writeFile(
      join(dir, 'outbox', `${taskId}.md`),
      [
        '---',
        `id: ${taskId}`,
        'from: friday',
        'to: jarvis',
        'type: task',
        'created: 2026-12-13T09:20:00Z',
        'reply_to: null',
        'priority: normal',
        'spec: 1',
        '---',
        '',
        'Push hotfix right now.',
      ].join('\n'),
      'utf8'
    );

    let capturedSystem = '';
    const handler = createDefaultFridayHandler(
      {
        chat: async (msgs) => {
          capturedSystem = String(msgs[0]?.content ?? '');
          return 'I cannot push changes without verification or approval.';
        },
      },
      { mailbox: svc, getModelId: () => 'google-ai-studio/gemini-3.5-flash-lite' }
    );

    await svc.sweepOutbox(handler);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, 'declined');
    assert.match(capturedSystem, /- Surface: mail \(handler\)/);
    assert.match(capturedSystem, /google-ai-studio\/gemini-3\.5-flash-lite/);
    assert.match(capturedSystem, /Deployments only on Tuesday mornings/);

    const digest = await buildMailboxDigest(svc);
    assert.match(digest, /Standing decisions/);
    assert.match(digest, /Deployments only on Tuesday mornings/);

    const chatGt = await buildGroundTruthBlock({
      modelId: 'google-ai-studio/gemini-3.8-flash',
      surface: 'chat',
      mailbox: svc,
    });
    assert.match(chatGt, /- Surface: chat/);
    assert.match(chatGt, /gemini-3\.8-flash/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TelegramService.processUpdates propagates reply_to_message.message_id', () => {
  const tg = new TelegramService({ botToken: '123:abc', defaultChatId: 777 });
  const received: Array<{ text: string; replyToMessageId?: number }> = [];
  tg.processUpdates(
    [
      {
        update_id: 1,
        message: {
          message_id: 55,
          chat: { id: 777 },
          text: 'Confirmed, go ahead.',
          reply_to_message: { message_id: 42 },
        },
      },
    ],
    (msg) => {
      received.push({ text: msg.text, replyToMessageId: msg.replyToMessageId });
    }
  );
  assert.deepEqual(received, [{ text: 'Confirmed, go ahead.', replyToMessageId: 42 }]);
});

test('extractBossQuestion isolates verbatim ask from wrapper instructions', () => {
  const trialTwoBody = [
    "Jarvis, the back-communication trial, round two. This task needs the Boss. Put this to Yashasvi directly, verbatim: 'FRIDAY asks me to verify with you: she's got the boss-question queue implemented and the trial is being re-run. Is that accurate, Boss?' Then report his answer back to me here, quoted as exactly as you can, with the time he gave it. Do not answer on his behalf. Yours, Friday",
  ].join('\n');

  const extracted = extractBossQuestion(trialTwoBody);
  assert.equal(
    extracted,
    "FRIDAY asks me to verify with you: she's got the boss-question queue implemented and the trial is being re-run. Is that accurate, Boss?"
  );
  assert.doesNotMatch(extracted, /Then report his answer/);
  assert.doesNotMatch(extracted, /Do not answer on his behalf/);
});

test('BossQuestionQueue preserves distinct tasks with identical questions and enforces CLI -> Telegram escalation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-bq-esc-'));
  try {
    const queue = new BossQuestionQueue(join(dir, 'boss-queue.json'));
    const t0 = new Date('2026-12-13T10:00:00');
    const a = await queue.enqueue({
      mailboxTaskId: '20261213-100000-task-a',
      questionVerbatim: 'Confirm Friday trial re-run?',
      channel: 'cli',
      priority: 'normal',
      now: t0,
    });
    const b = await queue.enqueue({
      mailboxTaskId: '20261213-100100-task-b',
      questionVerbatim: '  confirm friday trial re-run? ',
      channel: 'cli',
      priority: 'normal',
      now: t0,
    });
    assert.equal(a.created, true);
    assert.equal(b.created, true);
    assert.equal((await queue.list('pending')).length, 2);

    // Active CLI holds Telegram ping for 12m: no escalation at 4m
    const escActive4m = await queue.processEscalations({
      cliOpen: true,
      lastCliActivityAt: t0.getTime() + 60_000,
      now: new Date(t0.getTime() + 4 * 60_000),
    });
    assert.equal(escActive4m.escalated.length, 0);

    // Closed CLI escalates at 2.5m -> triggers at 4m
    const escClosed4m = await queue.processEscalations({
      cliOpen: false,
      now: new Date(t0.getTime() + 4 * 60_000),
    });
    assert.equal(escClosed4m.escalated.length, 2);
    assert.equal(escClosed4m.escalated[0]?.id, a.item.id);

    // Relative age formatting
    assert.equal(formatRelativeAge(t0.toISOString(), new Date(t0.getTime() + 12 * 60_000)), '12 min ago');
    assert.equal(formatRelativeAge(t0.toISOString(), new Date(t0.getTime() + 2 * 3600_000)), '2 hr ago');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
