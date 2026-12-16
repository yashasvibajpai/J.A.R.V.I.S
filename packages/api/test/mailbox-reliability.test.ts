import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { FridayMailboxService, createDefaultFridayHandler, serializeMailboxMarkdown } from '../src/services/FridayMailboxService.js';
import { buildMailboxDigest } from '../src/engine/context-builder.js';
import { fridayActionMiddleware, fridayMailboxMiddleware } from '../src/engine/friday-middleware.js';
import type { PipelineContext } from '../src/engine/pipeline.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'jarvis-mail-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new FridayMailboxService({ rootDir: root, gitSync: false, cliHeartbeatPath: '' });
  service.ensureStructure();
  return { root, service };
}

async function inbound(service: FridayMailboxService, id: string, body: string, replyTo?: string) {
  const content = serializeMailboxMarkdown({
    id, type: replyTo ? 'note' : 'task', from: 'friday', to: 'jarvis',
    created: new Date().toISOString(), spec: 1, reply_to: replyTo ?? null, priority: 'normal',
  }, body);
  await writeFile(join(service.outboxDir, id + '.md'), content);
}

test('offline send retries after restart, preserves other staged changes and both same-second sends', async t => {
  const { root } = await fixture(t);
  const remote = join(root, 'peer.git');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Mailbox test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'unrelated.txt'), 'user draft');
  git('add', 'unrelated.txt');
  const options = { rootDir: root, gitSync: true, cliHeartbeatPath: '' };
  const svc = new FridayMailboxService(options);
  const params = { type: 'task' as const, slug: 'same', now: new Date(), body: 'first' };
  const a = await svc.sendToFriday(params);
  const b = await svc.sendToFriday({ ...params, body: 'second' });
  assert.equal(a.delivery, 'queued');
  assert.notEqual(a.fileName, b.fileName);
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated.txt');
  git('init', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('config', 'branch.main.remote', 'origin');
  git('config', 'branch.main.merge', 'refs/heads/main');
  const restarted = new FridayMailboxService(options);
  await restarted.sweepOutbox();
  assert.equal(restarted.getSyncStatus().delivery, 'published');
  assert.equal(git('rev-parse', 'HEAD'), git('--git-dir', remote, 'rev-parse', 'refs/heads/main'));
  assert.doesNotMatch(git('ls-tree', '-r', '--name-only', 'HEAD'), /sqlite|unrelated/);
  assert.equal((await restarted.getStatus()).inboxPending.length, 2);
});

test('a separate process owns the lease until exit, then processing resumes', async t => {
  const { root, service } = await fixture(t);
  await inbound(service, 'job', 'Inspect the draft.');
  const module = new URL('../src/services/FridayMailboxService.ts', import.meta.url).href;
  const path = join(root, 'holder.mjs');
  await writeFile(path, `import { FridayMailboxService } from ${JSON.stringify(module)};
    const s = new FridayMailboxService({rootDir:process.argv[2],gitSync:false});
    await s.sweepOutbox(async () => {
      process.send('claimed');
      await new Promise(() => setInterval(()=>{}, 10000));
    });`);
  const child = fork(path, [root], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    await once(child, 'message');
    assert.equal((await service.sweepOutbox()).busy, true);
  } finally {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  const recovered = await service.sweepOutbox(async () => ({ replyType: 'result', summary: 'Reviewed', status: 'partial' }));
  assert.equal(recovered.processed[0].status, 'replied');
});

test('a recorded answer survives a blocked write and is published once on restart', async t => {
  const { service, root } = await fixture(t);
  await inbound(service, 'choice', 'Ask Yashasvi directly: which format?');
  await service.sweepOutbox();
  const q = (await service.bossQueue.list('pending'))[0];
  await rename(service.inboxDir, join(root, 'backup'));
  await writeFile(service.inboxDir, 'temporarily unavailable');
  const submission = await service.submitBossAnswer('/answer ' + q.id + ' Markdown');
  assert.equal(submission?.reply, null);
  assert.equal((await service.bossQueue.getById(q.id))?.answerDeliveryPending, true);
  await rm(service.inboxDir);
  await rename(join(root, 'backup'), service.inboxDir);
  const restarted = new FridayMailboxService({ rootDir: root, gitSync: false });
  await restarted.sweepOutbox();
  await restarted.sweepOutbox();
  const delivered = (await restarted.getStatus()).inboxPending.filter(m => m.frontmatter.type === 'result');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].body, /Markdown/);
  assert.deepEqual(await readdir(service.outboxDir), []);
});

test('model and artifact receipts come from the invocation and thread follow-ups resume one task', async t => {
  const { service } = await fixture(t);
  await mkdir(service.sharedDir, { recursive: true });
  await writeFile(join(service.sharedDir, 'review.md'), 'Compare approaches A and B.');
  await inbound(service, 'design', 'Review shared/review.md');
  await service.sendToFriday({ type: 'task', slug: 'unrelated', body: 'Unrelated-private-brief' });
  const handler = createDefaultFridayHandler({
    async chat() { throw new Error('Expected the per-call route'); },
    async chatWithMetadata(messages) {
      const context = messages.map(m => m.content).join('\n');
      assert.doesNotMatch(context, /Unrelated-private-brief/);
      assert.match(context, /Compare approaches/);
      return { text: context.includes('Friday answered your clarification') ? 'I will evaluate A tomorrow.' : 'Question for Friday: A or B?', providerId: 'actual', modelId: 'fallback' };
    },
  }, { mailbox: service });
  const question = (await service.sweepOutbox(handler)).processed[0].replyId!;
  assert.equal((await service.assignments()).find(a => a.id === 'design')?.owner, 'friday');
  await inbound(service, 'choice', 'A', question);
  const result = (await service.sweepOutbox(handler)).processed[0];
  assert.equal(result.status, 'replied');
  const body = await readFile(join(service.inboxDir, result.replyId + '.md'), 'utf8');
  assert.match(body, /Status: partial/);
  assert.match(body, /Runtime model: actual\/fallback/);
  assert.match(body, /SHA256 [a-f0-9]{64}/);
  assert.equal((await service.assignments()).find(a => a.id === 'design')?.status, 'partial');
});

test('a human clarification keeps the task open and resumes its original scope after restart', async t => {
  const { root, service } = await fixture(t);
  await inbound(service, 'brief', 'Design only. Compare the two proposals.');
  await service.sweepOutbox(async () => ({ replyType: 'note', summary: 'Which format?', bossQuestion: 'Which format?' }));
  const question = (await service.bossQueue.list('pending'))[0];
  assert.equal((await service.assignments())[0].owner, 'boss');
  const answered = await service.submitBossAnswer('/answer ' + question.id + ' A table');
  assert.equal(answered?.reply?.frontmatter.type, 'note');
  assert.equal((await service.getStatus()).outboxPending.length, 1);
  const restarted = new FridayMailboxService({ rootDir: root, gitSync: false });
  const result = await restarted.sweepOutbox(async msg => {
    assert.match(msg.body, /Design only/);
    assert.match(msg.body, /A table/);
    return { replyType: 'result', status: 'done', summary: 'Comparison table supplied.' };
  });
  assert.equal(result.processed[0].status, 'replied');
  assert.equal((await restarted.getStatus()).outboxPending.length, 0);
  assert.equal((await restarted.assignments())[0].status, 'done');
});

test('blocked decision stays answerable after restart and a decision does not mark the task done', async t => {
  const { service, root } = await fixture(t);
  await inbound(service, 'decision', 'Discuss a consequential action.');
  await service.sweepOutbox(async () => ({ replyType: 'result', status: 'blocked', summary: 'Approval required before proceeding.' }));
  const restarted = new FridayMailboxService({ rootDir: root, gitSync: false });
  const q = (await restarted.bossQueue.list('pending'))[0];
  assert.equal(q.mailboxTaskId, 'decision');
  const answer = await restarted.submitBossAnswer('/answer ' + q.id + ' Decline');
  assert.equal(answer?.reply?.frontmatter.type, 'note');
  assert.equal((await restarted.assignments())[0].status, 'blocked');
});

test('priority ordering, malformed mail, broken links, digest summaries, tilde root, and dispatch guard', async t => {
  const { root, service } = await fixture(t);

  // Tilde root expands against homedir() instead of cwd
  const tildeSvc = new FridayMailboxService({ rootDir: '~/jarvis-test-unused-dir', gitSync: false });
  assert.equal(tildeSvc.rootDir, join(homedir(), 'jarvis-test-unused-dir'));

  // Older low-priority task vs newer high-priority task -> high-priority runs first
  await writeFile(
    join(service.outboxDir, '20261213-010000-low-job.md'),
    serializeMailboxMarkdown({
      id: '20261213-010000-low-job',
      from: 'friday',
      to: 'jarvis',
      type: 'task',
      created: '2026-12-13T01:00:00Z',
      reply_to: null,
      priority: 'low',
      spec: 1,
    }, 'Low priority task.')
  );
  await writeFile(
    join(service.outboxDir, '20261213-020000-high-job.md'),
    serializeMailboxMarkdown({
      id: '20261213-020000-high-job',
      from: 'friday',
      to: 'jarvis',
      type: 'task',
      created: '2026-12-13T02:00:00Z',
      reply_to: 'missing-parent-id',
      priority: 'high',
      spec: 1,
    }, 'Status: done\nSummary: High priority urgent audit check.')
  );

  // Malformed file + valid file stay diagnosable
  await writeFile(join(service.outboxDir, '20261213-030000-corrupt.md'), 'not valid frontmatter\n');

  const health = await service.inspectHealth();
  assert.equal(health.invalidOutbox.length, 1);
  assert.equal(health.invalidOutbox[0].fileName, '20261213-030000-corrupt.md');
  assert.equal(health.brokenRefs.length, 1);
  assert.equal(health.brokenRefs[0].missingParentId, 'missing-parent-id');

  const digest = await buildMailboxDigest(service);
  assert.match(digest, /1 malformed file\(s\), 1 missing parent link\(s\)/);
  assert.match(digest, /High priority urgent audit check/);
  assert.doesNotMatch(digest, /· Status: done$/m);

  const seenOrder: string[] = [];
  await service.sweepOutbox(async (msg) => {
    seenOrder.push(msg.frontmatter.id);
    return { replyType: 'result', status: 'done', summary: 'Checked.' };
  });
  assert.deepEqual(seenOrder, ['20261213-020000-high-job', '20261213-010000-low-job']);

  // Explain-only prompt does not dispatch sample friday_send fence
  const explainCtx: PipelineContext = {
    sessionId: 's-explain',
    userMessage: 'Explain the friday_send format with an example',
    history: [],
    messages: [{ role: 'system', content: 'Base' }],
    metadata: {},
    startTime: Date.now(),
  };
  await fridayMailboxMiddleware(service)(explainCtx, async () => {});
  explainCtx.response = 'Here is an example:\n```friday_send\n{"type":"note","slug":"ex","body":"demo"}\n```';
  const beforeInbox = (await service.getStatus()).inboxPending.length;
  await fridayActionMiddleware(service)(explainCtx, async () => {});
  assert.equal((await service.getStatus()).inboxPending.length, beforeInbox);

  // Invalid type in real friday_send block surfaces warning instead of silent coercion
  const badCtx: PipelineContext = {
    sessionId: 's-bad',
    userMessage: 'Send a message to Friday now',
    history: [],
    messages: [{ role: 'system', content: 'Base' }],
    metadata: {},
    startTime: Date.now(),
  };
  await fridayMailboxMiddleware(service)(badCtx, async () => {});
  badCtx.response = '```friday_send\n{"type":"invalid_kind","slug":"bad","body":"hello"}\n```';
  await fridayActionMiddleware(service)(badCtx, async () => {});
  assert.match(badCtx.response, /invalid message type/i);
  assert.equal((await service.getStatus()).inboxPending.length, beforeInbox);
});

test('BossQuestionQueue quiet hours obey configured timezone', async t => {
  const { root } = await fixture(t);
  const { BossQuestionQueue } = await import('../src/services/BossQuestionQueue.js');
  const queue = new BossQuestionQueue(join(root, 'boss-queue.json'));
  const tAsk = new Date('2026-12-13T18:00:00Z'); // 23:30 IST (+05:30)
  await queue.enqueue({
    mailboxTaskId: '20261213-180000-tz-normal',
    questionVerbatim: 'Normal priority overnight question',
    channel: 'cli',
    priority: 'normal',
    now: tAsk,
  });
  await queue.enqueue({
    mailboxTaskId: '20261213-180000-tz-urgent',
    questionVerbatim: 'High priority overnight question',
    channel: 'cli',
    priority: 'high',
    now: tAsk,
  });

  const nightPing = await queue.processEscalations({
    cliOpen: false,
    respectQuietHours: true,
    timeZone: 'Asia/Kolkata',
    now: new Date(tAsk.getTime() + 5 * 60_000), // 23:35 IST (quiet in IST, even if host UTC were 18:05)
  });
  assert.equal(nightPing.escalated.length, 1);
  assert.equal(nightPing.escalated[0].mailboxTaskId, '20261213-180000-tz-urgent');
});

test('MailboxChecks and ToolExecutor extract readable text from PDFs in shared mailbox', async t => {
  const { root, service } = await fixture(t);
  await mkdir(service.sharedDir, { recursive: true });
  const { FileService } = await import('../src/services/FileService.js');
  const { runMailboxChecks } = await import('../src/services/MailboxChecks.js');
  const { ApprovalGate } = await import('../src/services/ApprovalGate.js');
  const { ToolExecutor } = await import('../src/services/ToolExecutor.js');

  const files = new FileService(service.sharedDir);
  await files.createPdf('sample-brief.pdf', '# Shared Brief\n\nJARVIS PDF mailbox extraction verified.');

  const checks = await runMailboxChecks('Please review shared/sample-brief.pdf', service.sharedDir);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].tool, 'read_shared');
  assert.equal(checks[0].ok, true, checks[0].detail);
  assert.match(checks[0].detail, /SHA256 [a-f0-9]{64}/);
  assert.match(checks[0].detail, /JARVIS PDF mailbox extraction verified/);

  const executor = new ToolExecutor({
    workspaceRoot: root,
    extraAllowedRoots: [service.rootDir],
    approvalGate: new ApprovalGate({ autoAllowRead: true }),
  });
  const readRes = await executor.execute({
    tool: 'fs_read',
    params: { path: join(service.sharedDir, 'sample-brief.pdf') },
  });
  assert.equal(readRes.ok, true, readRes.output);
  assert.match(readRes.output, /JARVIS PDF mailbox extraction verified/);
  assert.doesNotMatch(readRes.output, /%PDF-/);

  const { rewriteGitHubBlobPdf } = await import('../src/services/ResearchSourceReader.js');
  assert.equal(
    rewriteGitHubBlobPdf('https://github.com/org/repo/blob/main/docs/spec.pdf'),
    'https://raw.githubusercontent.com/org/repo/main/docs/spec.pdf'
  );
  assert.equal(
    rewriteGitHubBlobPdf('https://github.com/org/repo/blob/main/README.md'),
    'https://github.com/org/repo/blob/main/README.md'
  );
});
