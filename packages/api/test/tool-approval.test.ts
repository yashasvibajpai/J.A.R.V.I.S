import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ApprovalGate,
  classifyGitAction,
  classifyShellCommand,
} from '../src/services/ApprovalGate.js';
import { sanitizeToolEnv, ToolExecutor } from '../src/services/ToolExecutor.js';
import {
  parseToolCalls,
  toolActionMiddleware,
  toolPromptMiddleware,
} from '../src/engine/tool-middleware.js';
import type { PipelineContext } from '../src/engine/pipeline.js';

test('ApprovalGate classifies read, mutate, and high_risk shell and git actions accurately', () => {
  assert.equal(classifyGitAction('status'), 'read');
  assert.equal(classifyGitAction('diff'), 'read');
  assert.equal(classifyGitAction('log'), 'read');
  assert.equal(classifyGitAction('add'), 'mutate');
  assert.equal(classifyGitAction('commit'), 'mutate');
  assert.equal(classifyGitAction('push'), 'high_risk');
  assert.equal(classifyGitAction('reset'), 'high_risk');

  assert.equal(classifyShellCommand('ls -la'), 'read');
  assert.equal(classifyShellCommand('git status'), 'read');
  assert.equal(classifyShellCommand('git commit -m "hi"'), 'mutate');
  assert.equal(classifyShellCommand('pnpm test'), 'mutate');
  assert.equal(classifyShellCommand('rm -rf /tmp/x'), 'high_risk');
  assert.equal(classifyShellCommand('ls && rm foo'), 'high_risk');
  assert.equal(classifyShellCommand('cat foo | grep bar'), 'high_risk');
  assert.equal(classifyShellCommand('pnpm install lodash'), 'high_risk');
});

test('ApprovalGate issues single-use action-bound grants and fails closed without approver', async () => {
  const closedGate = new ApprovalGate();
  const denied = await closedGate.authorize(
    { tool: 'git_action', cwd: '/repo', params: { args: ['commit', '-m', 'x'] } },
    'mutate',
    'git commit -m x'
  );
  assert.equal(denied.allowed, false);
  assert.ok(denied.request);

  const openGate = new ApprovalGate({ onRequestApproval: async () => true });
  const action = { tool: 'shell_exec', cwd: '/repo', params: { command: 'pnpm test' } };
  const auth = await openGate.authorize(action, 'mutate', 'pnpm test');
  assert.equal(auth.allowed, true);
  assert.ok(auth.grant);

  // Hash mismatch MUST be rejected and consume the grant
  assert.equal(
    openGate.consumeGrant(auth.grant, { tool: 'shell_exec', cwd: '/repo', params: { command: 'rm -rf /' } }),
    false
  );
  // Replay MUST be rejected
  assert.equal(openGate.consumeGrant(auth.grant, action), false);

  // Fresh grant succeeds once, then cannot be replayed
  const auth2 = await openGate.authorize(action, 'mutate', 'pnpm test');
  assert.equal(openGate.consumeGrant(auth2.grant, action), true);
  assert.equal(openGate.consumeGrant(auth2.grant, action), false);
});

test('sanitizeToolEnv strips API keys, tokens, secrets, and passwords', () => {
  const env = sanitizeToolEnv({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    GOOGLE_AI_API_KEY: 'secret-google',
    TELEGRAM_BOT_TOKEN: 'secret-tg',
    DB_PASSWORD: 'secret-password',
    MY_CUSTOM_SECRET: 'nope',
    NODE_ENV: 'test',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/Users/test');
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.GOOGLE_AI_API_KEY, undefined);
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.DB_PASSWORD, undefined);
  assert.equal(env.MY_CUSTOM_SECRET, undefined);
});

test('ToolExecutor executes fs_read/fs_list safely, blocks path traversal, and gates git mutations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-tools-'));
  try {
    await writeFile(join(dir, 'hello.txt'), 'line1\nline2\nline3\n', 'utf8');

    const gate = new ApprovalGate(); // fail-closed for mutate/high_risk
    const executor = new ToolExecutor({ workspaceRoot: dir, approvalGate: gate });

    const listRes = await executor.execute({ tool: 'fs_list', params: {} });
    assert.equal(listRes.ok, true);
    assert.match(listRes.output, /hello\.txt/);

    const readRes = await executor.execute({ tool: 'fs_read', params: { path: 'hello.txt', startLine: 2, endLine: 2 } });
    assert.equal(readRes.ok, true);
    assert.match(readRes.output, /line2/);

    const escapeRes = await executor.execute({ tool: 'fs_read', params: { path: '../../etc/passwd' } });
    assert.equal(escapeRes.ok, false);
    assert.match(escapeRes.output, /outside allowed workspace/);

    const commitRes = await executor.execute({ tool: 'git_action', params: { action: 'commit', message: 'test' } });
    assert.equal(commitRes.ok, false);
    assert.equal(commitRes.denied, true);
    assert.ok(commitRes.pendingApproval);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('toolPromptMiddleware and toolActionMiddleware execute tool_call blocks and report results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-tool-mw-'));
  try {
    await writeFile(join(dir, 'info.txt'), 'real-host-value-42', 'utf8');

    const executor = new ToolExecutor({
      workspaceRoot: dir,
      approvalGate: new ApprovalGate(),
    });

    const ctx: PipelineContext = {
      userMessage: 'Check info.txt',
      messages: [{ role: 'system', content: 'Base prompt' }],
      metadata: {},
    };

    await toolPromptMiddleware()(ctx, async () => {});
    assert.match(ctx.messages[0].content, /tool_call/);

    ctx.response = 'Let me check.\n```tool_call\n{"tool":"fs_read","params":{"path":"info.txt"}}\n```';
    assert.equal(parseToolCalls(ctx.response).length, 1);

    let sawRealOutput = false;
    const post = toolActionMiddleware(executor, {
      llm: {
        async chat(msgs) {
          const last = msgs[msgs.length - 1].content;
          sawRealOutput = last.includes('real-host-value-42');
          return 'info.txt contains real-host-value-42.';
        },
      },
    });
    await post(ctx, async () => {});

    assert.equal(sawRealOutput, true);
    assert.match(ctx.response ?? '', /real-host-value-42/);
    assert.match(ctx.response ?? '', /fs_read/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
