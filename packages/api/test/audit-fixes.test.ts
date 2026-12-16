import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileService } from '../src/services/FileService.js';
import { ToolExecutor } from '../src/services/ToolExecutor.js';
import { ApprovalGate, classifyGitAction, classifyShellCommand } from '../src/services/ApprovalGate.js';
import { systemPromptMiddleware } from '../src/engine/pipeline.js';
import { fileActionMiddleware } from '../src/engine/file-middleware.js';
import { SmartRouter } from '../src/engine/SmartRouter.js';
import { SQLiteJobQueue } from '../src/stores/SQLiteJobQueue.js';
import { SQLiteSessionStore } from '../src/stores/SQLiteSessionStore.js';
import { LanceVectorStore } from '../src/stores/LanceVectorStore.js';
import type { LLMProvider, PipelineContext } from '@jarvis/shared';

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Audit fixes regression suite', () => {
  it('FileService blocks path traversal in writeFile, readFile, listFiles, and saveToObsidian', async () => {
    const base = makeTmpDir('jarvis-fs-');
    const vault = makeTmpDir('jarvis-vault-');
    const outside = makeTmpDir('jarvis-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf-8');

    const prevVault = process.env.OBSIDIAN_VAULT_PATH;
    process.env.OBSIDIAN_VAULT_PATH = vault;
    const svc = new FileService(base);

    try {
      await assert.rejects(() => svc.writeFile('../escape.txt', 'x'), /escapes documents directory/i);
      assert.throws(() => svc.readFile(join(outside, 'secret.txt')), /outside allowed/i);
      assert.throws(() => svc.listFiles(outside), /outside allowed/i);
      await assert.rejects(() => svc.saveToObsidian('note', 'content', '../escape'), /escapes obsidian/i);

      const ok = await svc.writeFile('notes/hello.md', 'hi');
      assert.equal(existsSync(ok.path), true);
    } finally {
      if (prevVault === undefined) delete process.env.OBSIDIAN_VAULT_PATH;
      else process.env.OBSIDIAN_VAULT_PATH = prevVault;
    }
  });

  it('ToolExecutor blocks symlink escapes and ApprovalGate escalates dangerous flags', async () => {
    const root = makeTmpDir('jarvis-work-');
    const outside = makeTmpDir('jarvis-out-');
    symlinkSync(outside, join(root, 'escape-link'));

    const gate = new ApprovalGate();
    const exec = new ToolExecutor({ workspaceRoot: root, approvalGate: gate });
    const res = await exec.execute({ tool: 'fs_list', params: { path: 'escape-link' } });
    assert.equal(res.ok, false);
    assert.match(res.output ?? '', /outside allowed workspace/i);

    assert.equal(classifyGitAction('branch', ['-D', 'feat']), 'high_risk');
    assert.equal(classifyGitAction('tag', ['v1.0.0']), 'mutate');
    assert.equal(classifyGitAction('tag', ['-d', 'v1.0.0']), 'mutate');
    assert.equal(classifyGitAction('branch', ['--list']), 'read');
    assert.equal(classifyShellCommand('find . -fprint /tmp/x'), 'high_risk');
    assert.equal(classifyShellCommand('node -e "console.log(1)"'), 'high_risk');

    const g = gate.issueGrant('fs_list');
    assert.equal(typeof g.id, 'string');
  });

  it('systemPromptMiddleware preserves core systemPrompt when compaction checkpoint exists', async () => {
    const ctx: PipelineContext = {
      userMessage: 'hello',
      messages: [
        { role: 'system', content: '## Conversation Summary (Earlier Context)\nsummary' },
      ],
      memories: [],
      metadata: {},
    };

    const mw = systemPromptMiddleware('CORE_JARVIS_PROMPT');
    await mw(ctx, async () => {});

    assert.equal(ctx.messages[0].role, 'system');
    assert.ok(ctx.messages[0].content.includes('CORE_JARVIS_PROMPT'));
    assert.ok(ctx.messages.some(m => m.content.includes('Conversation Summary')));
  });

  it('SmartRouter reconciles upfront token reservation on provider failure', async () => {
    const failingProvider: LLMProvider = {
      id: 'fail-p',
      name: 'FailProvider',
      getCapabilities: () => ({
        streaming: true,
        functionCalling: false,
        vision: false,
        maxContextTokens: 8192,
      }),
      chat: async () => {
        throw new Error('500 upstream error');
      },
      async *stream() {
        throw new Error('500 upstream stream error');
      },
    };

    const state = {
      requestsThisMinute: 0,
      requestsToday: 0,
      tokensThisMinute: 0,
      tokensToday: 0,
      outputTokensThisMinute: 0,
      minuteWindowStart: Date.now(),
      dayWindowStart: new Date().toISOString().slice(0, 10),
      consecutiveFailures: 0,
    };

    const router = new SmartRouter([
      {
        provider: failingProvider,
        providerId: 'fail-p',
        modelId: 'm1',
        tier: 'free',
        contextWindow: 8192,
        scores: { reasoning: 50, coding: 50, speed: 50, general: 50 },
        limits: { requestsPerMinute: 10, requestsPerDay: 100, tokensPerDay: 100000 },
        state,
      },
    ]);

    await assert.rejects(
      () => router.chatWithMetadata([{ role: 'user', content: 'hello world' }], { maxTokens: 4000 }),
      /All 1 providers exhausted/
    );

    assert.equal(state.tokensToday, 0);
  });

  it('SQLiteJobQueue recovers stale running jobs', () => {
    const dir = makeTmpDir('jarvis-jobs-');
    const queue = new SQLiteJobQueue(join(dir, 'jobs.db'));
    const job = queue.enqueue({ type: 'reminder', payload: { reminderId: 'r1' }, runAt: Date.now() - 1000 });

    const claimed = queue.claimNext();
    assert.equal(claimed?.id, job.id);
    assert.equal(claimed?.status, 'running');

    // Recover with 0ms maxAge so the just-claimed running row is treated as stale
    const recovered = queue.recoverStaleRunning(-1000);
    assert.equal(recovered, 1);
    assert.equal(queue.getJob(job.id)?.status, 'pending');
    queue.close();
  });

  it('SQLiteSessionStore cascades delete to messages', () => {
    const dir = makeTmpDir('jarvis-sess-');
    const store = new SQLiteSessionStore(join(dir, 'sessions.db'));
    const session = store.createSession('Test');
    store.appendMessage(session.id, { role: 'user', content: 'hi' });
    assert.equal(store.getMessages(session.id).length, 1);

    store.deleteSession(session.id);
    assert.equal(store.getMessages(session.id).length, 0);
    store.close();
  });

  it('fileActionMiddleware processes multiple file_write blocks in a single response', async () => {
    const base = makeTmpDir('jarvis-multi-');
    const svc = new FileService(base);
    const mw = fileActionMiddleware(svc);

    const ctx: PipelineContext = {
      userMessage: 'create two files',
      messages: [],
      memories: [],
      metadata: {},
      response: [
        '```file_write\n{"path":"a.txt","content":"alpha"}\n```',
        '```file_write\n{"path":"b.txt","content":"beta"}\n```',
      ].join('\n'),
    };

    await mw(ctx, async () => {});
    assert.equal(existsSync(join(base, 'a.txt')), true);
    assert.equal(existsSync(join(base, 'b.txt')), true);
    assert.ok(!ctx.response!.includes('```file_write'));
  });

  it('LanceVectorStore safely upserts and deletes IDs containing apostrophes', async () => {
    const dir = makeTmpDir('jarvis-lance-');
    mkdirSync(dir, { recursive: true });
    const store = new LanceVectorStore(dir);
    const id = "note-'quoted'-1";

    await store.upsert(id, [1, 0, 0], { source: 'test' });
    await store.upsert(id, [0, 1, 0], { source: 'test-2' });
    assert.equal(await store.count(), 1);

    await store.delete(id);
    assert.equal(await store.count(), 0);
  });
});
