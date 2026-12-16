/**
 * ToolExecutor.ts
 *
 * Real, credential-isolated executable host tools for JARVIS:
 *  - `fs_read`    : Read workspace files (path-traversal guarded, line-range & size capped)
 *  - `fs_list`    : List directory entries inside allowed roots
 *  - `git_action` : Structured git wrapper via `execFile` (no shell interpolation)
 *  - `shell_exec` : Execute shell commands with sanitized env, timeout, and output caps
 *
 * Every execution requires a single-use `ApprovalGrant` from `ApprovalGate` bound to the
 * exact `{ tool, cwd, params }` hash (inspired by n8n-io/nod's permission & isolation model).
 */

import { exec, execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, dirname, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  ApprovalGate,
  classifyGitAction,
  classifyShellCommand,
  type ApprovalRequest,
  type ToolRiskTier,
} from './ApprovalGate.js';
import { scrubMailboxSecrets } from './FridayMailboxService.js';
import { readResearchPdf } from './ResearchSourceReader.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const MAX_OUTPUT_BYTES = 16_000;
const DEFAULT_TIMEOUT_MS = 30_000;

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'NODE_ENV',
  'PNPM_HOME',
  'NVM_DIR',
  'COLORTERM',
]);

const SENSITIVE_ENV_KEY_RE = /(API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|COOKIE)/i;

export type ExecutableToolName = 'fs_read' | 'fs_list' | 'git_action' | 'shell_exec';

export interface ToolCallRequest {
  tool: ExecutableToolName;
  params: Record<string, unknown>;
}

export interface ToolExecutionResult {
  tool: ExecutableToolName;
  ok: boolean;
  tier: ToolRiskTier;
  output: string;
  exitCode?: number;
  denied?: boolean;
  pendingApproval?: ApprovalRequest;
}

export interface ToolExecutorOptions {
  /** Default working directory for shell/git/fs tools. Defaults to `process.cwd()`. */
  workspaceRoot?: string;
  /** Additional allowed root directories for fs_read/fs_list (e.g. ~/.jarvis/jarvis-friday-link). */
  extraAllowedRoots?: string[];
  approvalGate: ApprovalGate;
  timeoutMs?: number;
}

/**
 * Strips provider API keys, bot tokens, and secrets from child process environments.
 */
export function sanitizeToolEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    if (SAFE_ENV_KEYS.has(key) || key.startsWith('XDG_')) {
      clean[key] = val;
    }
  }
  return clean;
}

function truncateOutput(raw: string): string {
  const scrubbed = scrubMailboxSecrets(raw);
  const bytes = Buffer.from(scrubbed, 'utf8');
  if (bytes.byteLength <= MAX_OUTPUT_BYTES) {
    return scrubbed;
  }
  return `${bytes.subarray(0, 15_000).toString('utf8')}\n\n[Output truncated at 16 KB]`;
}

/**
 * Walks up from `startDir` to find the monorepo/git root so `pnpm --filter @jarvis/api`
 * still resolves repo-relative paths like `packages/api/src/services`.
 */
export function resolveWorkspaceRoot(startDir = process.cwd()): string {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(resolve(cur, 'pnpm-workspace.yaml')) || existsSync(resolve(cur, '.git'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return resolve(startDir);
    cur = parent;
  }
}

export class ToolExecutor {
  readonly workspaceRoot: string;
  private readonly allowedRoots: string[];
  readonly approvalGate: ApprovalGate;
  private readonly timeoutMs: number;

  constructor(options: ToolExecutorOptions) {
    const resolveReal = (p: string) => {
      const abs = resolve(p);
      try { return realpathSync(abs); } catch { return abs; }
    };
    this.workspaceRoot = resolveReal(options.workspaceRoot ?? resolveWorkspaceRoot(process.cwd()));
    this.allowedRoots = [
      this.workspaceRoot,
      ...(options.extraAllowedRoots ?? []).map(resolveReal),
    ];
    this.approvalGate = options.approvalGate;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private resolveRealWithFallback(candidate: string): string {
    try {
      return realpathSync(candidate);
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return candidate;
      return resolve(this.resolveRealWithFallback(parent), basename(candidate));
    }
  }

  private resolveSafeCwd(rawCwd?: unknown): string {
    if (typeof rawCwd !== 'string' || !rawCwd.trim()) return this.workspaceRoot;
    const candidate = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(this.workspaceRoot, rawCwd);
    const realCandidate = this.resolveRealWithFallback(candidate);
    const allowed = this.allowedRoots.some((root) => {
      const rel = relative(root, realCandidate);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!allowed) {
      throw new Error(`Path "${candidate}" is outside allowed workspace roots.`);
    }
    return realCandidate;
  }

  async execute(call: ToolCallRequest): Promise<ToolExecutionResult> {
    switch (call.tool) {
      case 'fs_read':
        return this.runFsRead(call.params);
      case 'fs_list':
        return this.runFsList(call.params);
      case 'git_action':
        return this.runGitAction(call.params);
      case 'shell_exec':
        return this.runShellExec(call.params);
      default:
        return {
          tool: call.tool,
          ok: false,
          tier: 'high_risk',
          output: `Unknown tool: ${String(call.tool)}`,
        };
    }
  }

  private async runFsRead(params: Record<string, unknown>): Promise<ToolExecutionResult> {
    const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
    if (!rawPath) {
      return { tool: 'fs_read', ok: false, tier: 'read', output: 'Missing required param: path' };
    }

    let target: string;
    try {
      target = this.resolveSafeCwd(rawPath);
    } catch (err: any) {
      return { tool: 'fs_read', ok: false, tier: 'read', output: err.message };
    }

    const action = { tool: 'fs_read', cwd: this.workspaceRoot, params: { path: target } };
    const auth = await this.approvalGate.authorize(action, 'read', `Read file ${target}`);
    if (!auth.allowed || !this.approvalGate.consumeGrant(auth.grant, action)) {
      return {
        tool: 'fs_read',
        ok: false,
        tier: 'read',
        denied: true,
        pendingApproval: auth.request,
        output: auth.reason ?? 'Read denied.',
      };
    }

    if (!existsSync(target)) {
      return { tool: 'fs_read', ok: false, tier: 'read', output: `File not found: ${target}` };
    }

    try {
      const info = await stat(target);
      let content: string;
      if (target.toLowerCase().endsWith('.pdf')) {
        if (info.size > 20_000_000) {
          return { tool: 'fs_read', ok: false, tier: 'read', output: `PDF exceeds 20 MB limit: ${target}` };
        }
        const bytes = await readFile(target);
        content = (await readResearchPdf(bytes, AbortSignal.timeout(55_000))).replace(/\f/g, '\n\n--- Page Break ---\n\n').trim();
      } else {
        if (info.size > 10_000_000) {
          return { tool: 'fs_read', ok: false, tier: 'read', output: `File exceeds 10 MB limit: ${target}` };
        }
        content = await readFile(target, 'utf8');
      }
      const lines = content.split(/\r?\n/);
      const start = Math.max(1, Number(params.startLine) || 1);
      const rawEnd = Number(params.endLine) || Math.min(lines.length, start + 249);
      const end = Math.max(start, Math.min(lines.length, rawEnd));
      const slice = lines.slice(start - 1, end).join('\n');
      return {
        tool: 'fs_read',
        ok: true,
        tier: 'read',
        exitCode: 0,
        output: truncateOutput(`File: ${target} (lines ${start}-${end} of ${lines.length})\n${slice}`),
      };
    } catch (err: any) {
      return { tool: 'fs_read', ok: false, tier: 'read', output: `Failed to read file: ${err.message}` };
    }
  }

  private async runFsList(params: Record<string, unknown>): Promise<ToolExecutionResult> {
    let target: string;
    try {
      target = this.resolveSafeCwd(params.path);
    } catch (err: any) {
      return { tool: 'fs_list', ok: false, tier: 'read', output: err.message };
    }

    const action = { tool: 'fs_list', cwd: this.workspaceRoot, params: { path: target } };
    const auth = await this.approvalGate.authorize(action, 'read', `List directory ${target}`);
    if (!auth.allowed || !this.approvalGate.consumeGrant(auth.grant, action)) {
      return {
        tool: 'fs_list',
        ok: false,
        tier: 'read',
        denied: true,
        pendingApproval: auth.request,
        output: auth.reason ?? 'List denied.',
      };
    }

    try {
      const entries = await readdir(target, { withFileTypes: true });
      const formatted = entries
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join('\n');
      return {
        tool: 'fs_list',
        ok: true,
        tier: 'read',
        exitCode: 0,
        output: truncateOutput(formatted || '(empty directory)'),
      };
    } catch (err: any) {
      return { tool: 'fs_list', ok: false, tier: 'read', output: `Failed to list directory: ${err.message}` };
    }
  }

  private async runGitAction(params: Record<string, unknown>): Promise<ToolExecutionResult> {
    const sub = typeof params.action === 'string' ? params.action.trim().toLowerCase() : '';
    if (!sub) {
      return { tool: 'git_action', ok: false, tier: 'read', output: 'Missing required param: action (e.g. status, diff, log, add, commit, push)' };
    }

    let cwd: string;
    try {
      cwd = this.resolveSafeCwd(params.cwd);
    } catch (err: any) {
      return { tool: 'git_action', ok: false, tier: 'high_risk', output: err.message };
    }

    const rawArgs = Array.isArray(params.args)
      ? params.args.filter((a): a is string => typeof a === 'string')
      : [];
    const args: string[] = [sub];
    if (sub === 'commit' && typeof params.message === 'string' && params.message.trim()) {
      args.push('-m', params.message.trim());
    }
    args.push(...rawArgs);

    const tier = classifyGitAction(sub, rawArgs);
    const summary = `git ${args.join(' ')} (in ${cwd})`;
    const action = { tool: 'git_action', cwd, params: { args } };

    const auth = await this.approvalGate.authorize(action, tier, summary);
    if (!auth.allowed || !this.approvalGate.consumeGrant(auth.grant, action)) {
      return {
        tool: 'git_action',
        ok: false,
        tier,
        denied: true,
        pendingApproval: auth.request,
        output: auth.reason ?? `Denied: ${summary}`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd,
        env: sanitizeToolEnv(),
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      const combined = [stdout, stderr].filter((s) => s.trim()).join('\n');
      return {
        tool: 'git_action',
        ok: true,
        tier,
        exitCode: 0,
        output: truncateOutput(combined || '(no output)'),
      };
    } catch (err: any) {
      const combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n');
      return {
        tool: 'git_action',
        ok: false,
        tier,
        exitCode: typeof err?.code === 'number' ? err.code : 1,
        output: truncateOutput(combined || 'git command failed'),
      };
    }
  }

  private async runShellExec(params: Record<string, unknown>): Promise<ToolExecutionResult> {
    const command = typeof params.command === 'string' ? params.command.trim() : '';
    if (!command) {
      return { tool: 'shell_exec', ok: false, tier: 'high_risk', output: 'Missing required param: command' };
    }

    let cwd: string;
    try {
      cwd = this.resolveSafeCwd(params.cwd);
    } catch (err: any) {
      return { tool: 'shell_exec', ok: false, tier: 'high_risk', output: err.message };
    }

    const tier = classifyShellCommand(command);
    const summary = `${command} (in ${cwd})`;
    const action = { tool: 'shell_exec', cwd, params: { command } };

    const auth = await this.approvalGate.authorize(action, tier, summary);
    if (!auth.allowed || !this.approvalGate.consumeGrant(auth.grant, action)) {
      return {
        tool: 'shell_exec',
        ok: false,
        tier,
        denied: true,
        pendingApproval: auth.request,
        output: auth.reason ?? `Denied: ${summary}`,
      };
    }

    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd,
        env: sanitizeToolEnv(),
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      const combined = [stdout, stderr].filter((s) => s.trim()).join('\n');
      return {
        tool: 'shell_exec',
        ok: true,
        tier,
        exitCode: 0,
        output: truncateOutput(combined || '(exit 0, no output)'),
      };
    } catch (err: any) {
      const combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n');
      return {
        tool: 'shell_exec',
        ok: false,
        tier,
        exitCode: typeof err?.code === 'number' ? err.code : 1,
        output: truncateOutput(combined || 'Command failed'),
      };
    }
  }
}
