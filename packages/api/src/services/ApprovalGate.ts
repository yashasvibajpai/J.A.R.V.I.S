/**
 * ApprovalGate.ts
 *
 * Nod-inspired risk-tiered permission gate for JARVIS executable host tools:
 *  - `read`       : Safe read-only inspection (auto-allowed by default)
 *  - `mutate`     : State-changing workspace/git actions (explicit approval required)
 *  - `high_risk`  : Destructive, remote-push, install, or chained shell actions (explicit warning + approval)
 *
 * Guarantees:
 *  - Single-use action-bound grants: every approval is hashed (SHA-256) against the exact
 *    `{ tool, cwd, params }` payload and consumed immediately before execution.
 *  - Fail-closed default: if no interactive approver is attached, mutating/high-risk calls are denied.
 */

import { createHash, randomUUID } from 'node:crypto';

export type ToolRiskTier = 'read' | 'mutate' | 'high_risk';

export interface ToolActionDescriptor {
  tool: string;
  cwd: string;
  params: Record<string, unknown>;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  tier: ToolRiskTier;
  summary: string;
  cwd: string;
  params: Record<string, unknown>;
  actionHash: string;
  createdAt: number;
}

export interface ApprovalGrant {
  id: string;
  actionHash: string;
  expiresAt: number;
}

export type ApprovalPrompter = (req: ApprovalRequest) => Promise<boolean>;

export interface ApprovalGateOptions {
  /** Interactive callback returning true iff the user approves this single action. */
  onRequestApproval?: ApprovalPrompter;
  /** Whether `read` tier tools are auto-allowed without prompting. Default: true. */
  autoAllowRead?: boolean;
  /** Grant TTL in milliseconds. Default: 60_000 (1 minute). */
  grantTtlMs?: number;
}

const SHELL_OPERATOR_RE = /[|;&><`$()]|\r|\n/;

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'remote',
  'ls-files',
]);

const MUTATE_GIT_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'checkout',
  'switch',
  'pull',
  'fetch',
  'stash',
  'tag',
]);

const HIGH_RISK_BINARIES = new Set([
  'rm',
  'rmdir',
  'sudo',
  'su',
  'chmod',
  'chown',
  'kill',
  'killall',
  'pkill',
  'dd',
  'mkfs',
  'shutdown',
  'reboot',
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
]);

const READ_ONLY_BINARIES = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'rg',
  'stat',
  'file',
  'which',
  'whoami',
  'date',
  'uname',
  'echo',
]);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeActionHash(action: ToolActionDescriptor): string {
  return createHash('sha256')
    .update(stableStringify({ tool: action.tool, cwd: action.cwd, params: action.params }))
    .digest('hex');
}

const DANGEROUS_GIT_FLAGS = /^(-d|-D|-m|-M|--delete|--move|--copy|--output(?:=|$)|--exec(?:=|$)|--set-upstream-to(?:=|$)|--unset-upstream|-f|--force)$/i;

export function classifyGitAction(subcommand: string, args: string[] = []): ToolRiskTier {
  const sub = subcommand.trim().toLowerCase();
  const loweredArgs = args.map((a) => a.trim().toLowerCase());

  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
    if (loweredArgs.some((a) => DANGEROUS_GIT_FLAGS.test(a) || a === '-c')) {
      return sub === 'branch' && loweredArgs.some((a) => a === '-d' || a === '-D' || a === '--delete')
        ? 'high_risk'
        : 'mutate';
    }
    if (sub === 'remote' && loweredArgs.some((a) => ['add', 'remove', 'rm', 'rename', 'set-url', 'prune', 'update'].includes(a))) {
      return 'mutate';
    }
    if (sub === 'tag' && loweredArgs.some((a) => !['-l', '--list', '-n', '--sort', '--contains', '--points-at'].includes(a) && !a.startsWith('--format'))) {
      return 'mutate';
    }
    return 'read';
  }
  if (MUTATE_GIT_SUBCOMMANDS.has(sub)) return 'mutate';
  return 'high_risk';
}

export function classifyShellCommand(rawCommand: string): ToolRiskTier {
  const cmd = rawCommand.trim();
  if (!cmd) return 'high_risk';

  // Any chaining, piping, redirection, or command substitution requires explicit high-risk review
  if (SHELL_OPERATOR_RE.test(cmd)) return 'high_risk';

  const parts = cmd.split(/\s+/);
  const bin = (parts[0] || '').toLowerCase();
  const arg1 = (parts[1] || '').toLowerCase();

  if (HIGH_RISK_BINARIES.has(bin)) return 'high_risk';

  if (bin === 'git') {
    if (!arg1) return 'read';
    return classifyGitAction(arg1, parts.slice(2));
  }

  if (bin === 'find') {
    if (parts.some((p) => ['-exec', '-execdir', '-delete', '-ok', '-fprint', '-fprintf', '-fls'].includes(p))) {
      return 'high_risk';
    }
    return 'read';
  }

  if (bin === 'node' || bin === 'pnpm' || bin === 'npm' || bin === 'npx') {
    if (arg1 === '-v' || arg1 === '--version') return 'read';
    if (bin === 'node' && parts.some((p) => p === '-e' || p === '--eval')) return 'high_risk';
    if (bin === 'pnpm' && (arg1 === 'test' || arg1 === 'lint' || arg1 === 'build')) return 'mutate';
    if (arg1 === 'install' || arg1 === 'add' || arg1 === 'remove' || arg1 === 'uninstall' || arg1 === 'publish') {
      return 'high_risk';
    }
    return 'mutate';
  }

  if (READ_ONLY_BINARIES.has(bin)) return 'read';

  if (bin === 'mkdir' || bin === 'touch' || bin === 'cp' || bin === 'mv') {
    return 'mutate';
  }

  return 'high_risk';
}

export class ApprovalGate {
  private readonly onRequestApproval?: ApprovalPrompter;
  private readonly autoAllowRead: boolean;
  private readonly grantTtlMs: number;
  private readonly grants = new Map<string, ApprovalGrant>();

  constructor(options: ApprovalGateOptions = {}) {
    this.onRequestApproval = options.onRequestApproval;
    this.autoAllowRead = options.autoAllowRead ?? true;
    this.grantTtlMs = options.grantTtlMs ?? 60_000;
  }

  hasInteractivePrompter(): boolean {
    return typeof this.onRequestApproval === 'function';
  }

  /**
   * Evaluates risk tier and, if required, asks the interactive prompter for a single-use grant.
   */
  async authorize(
    action: ToolActionDescriptor,
    tier: ToolRiskTier,
    summary: string
  ): Promise<{ allowed: boolean; grant?: ApprovalGrant; request?: ApprovalRequest; reason?: string }> {
    const actionHash = computeActionHash(action);

    if (tier === 'read' && this.autoAllowRead) {
      return { allowed: true, grant: this.issueGrant(actionHash) };
    }

    const request: ApprovalRequest = {
      id: `appr-${randomUUID().slice(0, 8)}`,
      tool: action.tool,
      tier,
      summary,
      cwd: action.cwd,
      params: action.params,
      actionHash,
      createdAt: Date.now(),
    };

    if (!this.onRequestApproval) {
      return {
        allowed: false,
        request,
        reason: `Approval required (${tier}) for ${action.tool}: no interactive approver attached.`,
      };
    }

    const approved = await this.onRequestApproval(request);
    if (!approved) {
      return {
        allowed: false,
        request,
        reason: `Denied by user (${tier}): ${summary}`,
      };
    }

    return { allowed: true, request, grant: this.issueGrant(actionHash) };
  }

  /**
   * Consumes a single-use approval grant bound to the exact `actionHash`.
   * Returns false if missing, expired, already consumed, or hash-mismatched.
   */
  consumeGrant(grant: ApprovalGrant | undefined, action: ToolActionDescriptor): boolean {
    if (!grant) return false;
    const stored = this.grants.get(grant.id);
    if (!stored) return false;
    this.grants.delete(grant.id); // single-use: always delete on first check
    if (Date.now() > stored.expiresAt) return false;
    return stored.actionHash === computeActionHash(action);
  }

  private issueGrant(actionHash: string): ApprovalGrant {
    const now = Date.now();
    for (const [id, existing] of this.grants) {
      if (now > existing.expiresAt) this.grants.delete(id);
    }
    const grant: ApprovalGrant = {
      id: `grant-${randomUUID()}`,
      actionHash,
      expiresAt: now + this.grantTtlMs,
    };
    this.grants.set(grant.id, grant);
    return grant;
  }
}
