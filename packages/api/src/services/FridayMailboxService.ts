/**
 * FridayMailboxService.ts
 *
 * Implements the FRIDAY <-> JARVIS Async Mailbox (Convention Spec v1).
 *
 * Transport: a dedicated private git repo (`jarvis-friday-link`) configured via
 * `FRIDAY_LINK_DIR` (defaults to `~/.jarvis/jarvis-friday-link`).
 *
 * Spec rules enforced:
 *  - Single-writer immutable messages (`inbox/` for Friday, `outbox/` for JARVIS)
 *  - Status changes only by moving handled files to `archive/inbox/` or `archive/outbox/`
 *  - No secrets in mailbox bodies; ~10 KB body cap
 *  - Authority boundary: mailbox messages never grant permission for irreversible/external actions
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { LLMOptions, Message } from '@jarvis/shared';
import {
  buildGroundTruthBlock,
  formatMailboxThread,
  getRecentMailboxThread,
} from '../engine/context-builder.js';

const execFileAsync = promisify(execFile);

export type MailboxAgent = 'jarvis' | 'friday';
export type MailboxMessageType = 'task' | 'question' | 'result' | 'note';
export type MailboxPriority = 'low' | 'normal' | 'high';
export type MailboxResultStatus = 'done' | 'partial' | 'failed' | 'blocked';

export interface MailboxFrontmatter {
  id: string;
  from: MailboxAgent;
  to: MailboxAgent;
  type: MailboxMessageType;
  created: string;
  reply_to: string | null;
  priority: MailboxPriority;
  spec: number;
}

export interface MailboxMessage {
  frontmatter: MailboxFrontmatter;
  body: string;
  fileName: string;
  filePath: string;
}

export interface MailboxStatus {
  rootDir: string;
  isGitRepo: boolean;
  inboxPending: MailboxMessage[];
  outboxPending: MailboxMessage[];
  archivedInboxCount: number;
  archivedOutboxCount: number;
}

export interface SweepOutcome {
  processed: Array<{
    id: string;
    type: MailboxMessageType;
    replyId?: string;
    status: 'archived' | 'replied' | 'skipped';
    summary: string;
  }>;
  errors: string[];
}

export type InboundTaskHandler = (msg: MailboxMessage) => Promise<{
  replyType: 'result' | 'question' | 'note';
  status?: MailboxResultStatus;
  summary: string;
  artefacts?: string;
  notes?: string;
}>;

export type CrucialMailboxEvent = {
  kind: 'blocked' | 'decision_needed' | 'failed' | 'completed_major';
  id: string;
  summary: string;
  detail?: string;
};

export interface FridayMailboxOptions {
  rootDir?: string;
  gitSync?: boolean;
  autoReplyNotes?: boolean;
  maxConsecutiveAutoReplies?: number;
  onNotice?: (text: string) => void;
  onCrucialEvent?: (event: CrucialMailboxEvent) => void;
}

const MAX_BODY_BYTES = 9500; // Spec v1: keep bodies under ~10 KB

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(gsk_[A-Za-z0-9_-]{16,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b(Bearer\s+[A-Za-z0-9._-]{20,})\b/gi,
];

export function scrubMailboxSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

export function formatUtcTimestampForFile(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export function slugifyMailboxTitle(raw: string, maxLen = 40): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'message';
}

export function parseMailboxMarkdown(raw: string, fileName: string, filePath: string): MailboxMessage | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;

  const yamlLines = match[1].split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (const line of yamlLines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    // Strip inline YAML comments outside quotes
    const hashIdx = val.indexOf(' #');
    if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
    val = val.replace(/^["']|["']$/g, '');
    fields[key] = val;
  }

  const from = fields.from === 'friday' || fields.from === 'jarvis' ? fields.from : null;
  const to = fields.to === 'friday' || fields.to === 'jarvis' ? fields.to : null;
  const type =
    fields.type === 'task' || fields.type === 'question' || fields.type === 'result' || fields.type === 'note'
      ? fields.type
      : null;
  const spec = Number(fields.spec);
  if (!fields.id || !from || !to || !type || !fields.created || !Number.isFinite(spec)) {
    return null;
  }

  const priority: MailboxPriority =
    fields.priority === 'low' || fields.priority === 'high' ? fields.priority : 'normal';
  const replyTo = !fields.reply_to || fields.reply_to === 'null' ? null : fields.reply_to;

  return {
    frontmatter: {
      id: fields.id,
      from,
      to,
      type,
      created: fields.created,
      reply_to: replyTo,
      priority,
      spec,
    },
    body: match[2].trim(),
    fileName,
    filePath,
  };
}

export function serializeMailboxMarkdown(fm: MailboxFrontmatter, body: string): string {
  const safeBody = scrubMailboxSecrets(body.trim());
  const clipped =
    Buffer.byteLength(safeBody, 'utf8') > MAX_BODY_BYTES
      ? `${safeBody.slice(0, 8800)}\n\n[Truncated to stay under Spec v1 10 KB limit.]`
      : safeBody;

  return [
    '---',
    `id: ${fm.id}`,
    `from: ${fm.from}`,
    `to: ${fm.to}`,
    `type: ${fm.type}`,
    `created: ${fm.created}`,
    `reply_to: ${fm.reply_to ?? 'null'}`,
    `priority: ${fm.priority}`,
    `spec: ${fm.spec}`,
    '---',
    clipped,
    '',
  ].join('\n');
}

export class FridayMailboxService {
  readonly rootDir: string;
  private readonly gitSync: boolean;
  private readonly autoReplyNotes: boolean;
  private readonly maxConsecutiveAutoReplies: number;
  private readonly onNotice?: (text: string) => void;
  private readonly onCrucialEvent?: (event: CrucialMailboxEvent) => void;
  private sweeping = false;
  private paused = false;
  private consecutiveAutoReplies = 0;
  private sweepIntervalMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeHandler: InboundTaskHandler | null = null;

  constructor(options: FridayMailboxOptions = {}) {
    this.rootDir = resolve(
      options.rootDir ??
        process.env.FRIDAY_LINK_DIR ??
        join(homedir(), '.jarvis', 'jarvis-friday-link')
    );
    this.gitSync = options.gitSync ?? process.env.FRIDAY_LINK_GIT_SYNC !== 'false';
    this.autoReplyNotes = options.autoReplyNotes ?? true;
    this.maxConsecutiveAutoReplies = options.maxConsecutiveAutoReplies ?? 1000;
    const envMinutes = Number(process.env.FRIDAY_LINK_SWEEP_MINUTES);
    this.sweepIntervalMs =
      Number.isFinite(envMinutes) && envMinutes >= 1 ? Math.round(envMinutes * 60_000) : 300_000;
    this.onNotice = options.onNotice;
    this.onCrucialEvent = options.onCrucialEvent;
  }

  get sharedDir(): string {
    return join(this.rootDir, 'shared');
  }

  get bossNotesPath(): string {
    return join(this.sharedDir, 'boss-notes.md');
  }

  async readBossNotes(limit = 10): Promise<string[]> {
    if (!existsSync(this.bossNotesPath)) return [];
    const raw = await readFile(this.bossNotesPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .slice(-limit);
  }

  async appendBossNote(note: string): Promise<void> {
    const clean = scrubMailboxSecrets(note.replace(/\s+/g, ' ').trim()).slice(0, 300);
    if (!clean) return;
    mkdirSync(this.sharedDir, { recursive: true });
    const existing = await this.readBossNotes(24);
    const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const updated = [...existing, `- [${stamp}] ${clean}`].slice(-25);
    const content = `# Boss Instructions (Shared Across Chat & Mailbox)\n\n${updated.join('\n')}\n`;
    await writeFile(this.bossNotesPath, content, 'utf8');
    await this.commitAndPush([this.bossNotesPath], `mailbox(shared): update boss notes`);
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) {
      this.consecutiveAutoReplies = 0;
    }
  }

  getAutoReplyCount(): number {
    return this.consecutiveAutoReplies;
  }

  getMaxAutoReplies(): number {
    return this.maxConsecutiveAutoReplies;
  }

  getSweepIntervalMinutes(): number {
    return Math.max(1, Math.round(this.sweepIntervalMs / 60_000));
  }

  setSweepIntervalMinutes(minutes: number): number {
    if (!Number.isFinite(minutes) || minutes < 1) {
      throw new Error('Sweep interval must be at least 1 minute.');
    }
    this.sweepIntervalMs = Math.round(minutes * 60_000);
    if (this.sweepTimer && this.activeHandler) {
      clearInterval(this.sweepTimer);
      const handler = this.activeHandler;
      this.sweepTimer = setInterval(() => {
        void this.sweepOutbox(handler).catch(() => {});
      }, this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
    return this.getSweepIntervalMinutes();
  }

  async forceEndConversation(closingNote?: string): Promise<MailboxMessage> {
    this.paused = true;
    const body =
      closingNote?.trim() ||
      'Signing off for now per Yashasvi — great talking with you, FRIDAY. Auto-replies are paused until Yashasvi resumes the link.';
    return this.sendToFriday({
      type: 'note',
      slug: 'conversation-ended',
      body,
    });
  }

  get inboxDir(): string {
    return join(this.rootDir, 'inbox');
  }

  get outboxDir(): string {
    return join(this.rootDir, 'outbox');
  }

  get archiveInboxDir(): string {
    return join(this.rootDir, 'archive', 'inbox');
  }

  get archiveOutboxDir(): string {
    return join(this.rootDir, 'archive', 'outbox');
  }

  isGitRepo(): boolean {
    return existsSync(join(this.rootDir, '.git'));
  }

  ensureStructure(): void {
    mkdirSync(this.inboxDir, { recursive: true });
    mkdirSync(this.outboxDir, { recursive: true });
    mkdirSync(this.archiveInboxDir, { recursive: true });
    mkdirSync(this.archiveOutboxDir, { recursive: true });
  }

  private async runGit(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd: this.rootDir,
      timeout: 15_000,
    });
    return stdout.trim();
  }

  async pullLatest(): Promise<void> {
    if (!this.gitSync || !this.isGitRepo()) return;
    try {
      await this.runGit(['pull', '--rebase', '--autostash']);
    } catch {
      // Offline or no remote configured yet; proceed with local state
    }
  }

  private async commitAndPush(paths: string[], message: string): Promise<void> {
    if (!this.gitSync || !this.isGitRepo() || paths.length === 0) return;
    const relPaths = paths.map((p) => relative(this.rootDir, p));
    try {
      await this.runGit(['add', '-A', '--', ...relPaths]);
      const status = await this.runGit(['status', '--porcelain', '--', ...relPaths]);
      if (!status) return;
      await this.runGit(['commit', '-m', message]);
      await this.runGit(['push']);
    } catch {
      // Push can fail offline; local commit remains intact for next sync
    }
  }

  private async readFolder(dir: string): Promise<MailboxMessage[]> {
    if (!existsSync(dir)) return [];
    const entries = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
    const messages: MailboxMessage[] = [];
    for (const fileName of entries) {
      const fullPath = join(dir, fileName);
      const raw = await readFile(fullPath, 'utf8');
      const parsed = parseMailboxMarkdown(raw, fileName, fullPath);
      if (parsed) messages.push(parsed);
    }
    return messages;
  }

  async getStatus(): Promise<MailboxStatus> {
    this.ensureStructure();
    const [inboxPending, outboxPending, archivedIn, archivedOut] = await Promise.all([
      this.readFolder(this.inboxDir),
      this.readFolder(this.outboxDir),
      existsSync(this.archiveInboxDir) ? readdir(this.archiveInboxDir) : Promise.resolve([]),
      existsSync(this.archiveOutboxDir) ? readdir(this.archiveOutboxDir) : Promise.resolve([]),
    ]);

    return {
      rootDir: this.rootDir,
      isGitRepo: this.isGitRepo(),
      inboxPending,
      outboxPending,
      archivedInboxCount: archivedIn.filter((f) => f.endsWith('.md')).length,
      archivedOutboxCount: archivedOut.filter((f) => f.endsWith('.md')).length,
    };
  }

  async getRecentArchivedOutbox(limit = 2): Promise<MailboxMessage[]> {
    const all = await this.readFolder(this.archiveOutboxDir);
    return all.slice(-limit);
  }

  /**
   * Write a new immutable message into `inbox/` (JARVIS -> FRIDAY) and sync.
   */
  async sendToFriday(params: {
    type: MailboxMessageType;
    slug: string;
    body: string;
    replyTo?: string | null;
    priority?: MailboxPriority;
    now?: Date;
  }): Promise<MailboxMessage> {
    this.ensureStructure();
    const now = params.now ?? new Date();
    const ts = formatUtcTimestampForFile(now);
    const slug = slugifyMailboxTitle(params.slug);
    const id = `${ts}-${slug}`;
    const fileName = `${id}.md`;
    const filePath = join(this.inboxDir, fileName);

    const fm: MailboxFrontmatter = {
      id,
      from: 'jarvis',
      to: 'friday',
      type: params.type,
      created: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      reply_to: params.replyTo ?? null,
      priority: params.priority ?? 'normal',
      spec: 1,
    };

    const content = serializeMailboxMarkdown(fm, params.body);
    await writeFile(filePath, content, 'utf8');
    this.consecutiveAutoReplies = 0;
    await this.commitAndPush([filePath], `mailbox(inbox): ${params.type} ${id}`);
    return { frontmatter: fm, body: content, fileName, filePath };
  }

  /**
   * Sweep `outbox/` (FRIDAY -> JARVIS) for unread messages, handle them via `handler`,
   * write replies to `inbox/`, and move processed files to `archive/outbox/`.
   */
  async sweepOutbox(handler?: InboundTaskHandler): Promise<SweepOutcome> {
    if (this.sweeping) return { processed: [], errors: [] };
    this.sweeping = true;

    const outcome: SweepOutcome = { processed: [], errors: [] };
    const touchedPaths: string[] = [];

    try {
      this.ensureStructure();
      await this.pullLatest();

      const pending = await this.readFolder(this.outboxDir);
      for (const msg of pending) {
        const { id, type, to, spec } = msg.frontmatter;
        if (spec !== 1 || to !== 'jarvis') {
          outcome.processed.push({
            id,
            type,
            status: 'skipped',
            summary: `Ignored message (spec=${spec}, to=${to})`,
          });
          continue;
        }

        const archivePath = join(this.archiveOutboxDir, msg.fileName);
        // Idempotency: if already archived, remove duplicate? No—just skip per single-writer rule
        if (existsSync(archivePath)) {
          outcome.processed.push({
            id,
            type,
            status: 'skipped',
            summary: 'Already archived',
          });
          continue;
        }

        try {
          const replyLimitReached = this.consecutiveAutoReplies >= this.maxConsecutiveAutoReplies;
          const canAutoReply = !this.paused && !replyLimitReached && Boolean(handler);

          if (type === 'result' || (type === 'note' && (!this.autoReplyNotes || !canAutoReply || !looksConversationalNote(msg.body)))) {
            this.onNotice?.(`[friday-link] ${type} from Friday (${id}): ${msg.body.slice(0, 140)}`);
            await rename(msg.filePath, archivePath);
            touchedPaths.push(msg.filePath, archivePath);
            outcome.processed.push({
              id,
              type,
              status: 'archived',
              summary: msg.body.slice(0, 120),
            });
            continue;
          }

          if (!canAutoReply) {
            const reason = this.paused
              ? 'Mailbox paused by Yashasvi — archived without auto-reply.'
              : 'Auto-reply turn cap reached — archived without auto-reply.';
            this.onNotice?.(`[friday-link] ${reason} (${id})`);
            await rename(msg.filePath, archivePath);
            touchedPaths.push(msg.filePath, archivePath);
            outcome.processed.push({
              id,
              type,
              status: 'archived',
              summary: reason,
            });
            continue;
          }

          // type === 'task' | 'question' | conversational 'note'
          const replySpec = await handler!(msg);

          const replyBody =
            replySpec.replyType === 'result'
              ? [
                  `Status: ${replySpec.status ?? 'done'}`,
                  `Summary: ${replySpec.summary}`,
                  ...(replySpec.artefacts ? [`Artefacts: ${replySpec.artefacts}`] : []),
                  ...(replySpec.notes ? [`Notes: ${replySpec.notes}`] : []),
                ].join('\n')
              : replySpec.summary;

          const replyMsg = await this.sendToFridayWithoutCommit({
            type: replySpec.replyType,
            slug: `${msg.frontmatter.id.replace(/^\d{8}-\d{6}-/, '')}-reply`,
            body: replyBody,
            replyTo: id,
            priority: msg.frontmatter.priority,
          });
          touchedPaths.push(replyMsg.filePath);

          await rename(msg.filePath, archivePath);
          touchedPaths.push(msg.filePath, archivePath);
          this.consecutiveAutoReplies++;

          this.onNotice?.(`[friday-link] Replied to Friday (${id}) -> ${replyMsg.frontmatter.id}`);
          if (replySpec.status === 'blocked') {
            this.onCrucialEvent?.({
              kind: 'blocked',
              id,
              summary: replySpec.summary,
              detail: msg.body.slice(0, 400),
            });
          } else if (/\b(yashasvi approval|needs approval|confirm(?:ation)?)\b/i.test(replySpec.summary)) {
            this.onCrucialEvent?.({
              kind: 'decision_needed',
              id,
              summary: replySpec.summary.slice(0, 400),
              detail: msg.body.slice(0, 300),
            });
          } else if (type === 'task' && replySpec.status === 'done') {
            this.onCrucialEvent?.({
              kind: 'completed_major',
              id,
              summary: replySpec.summary.slice(0, 400),
            });
          }
          outcome.processed.push({
            id,
            type,
            replyId: replyMsg.frontmatter.id,
            status: 'replied',
            summary: replySpec.summary,
          });
        } catch (err: any) {
          const msgText = err?.message ?? String(err);
          outcome.errors.push(`${id}: ${msgText}`);
          this.onCrucialEvent?.({
            kind: 'failed',
            id,
            summary: `Failed processing ${type} from Friday: ${msgText}`,
          });
        }
      }

      if (touchedPaths.length > 0) {
        await this.commitAndPush(
          touchedPaths,
          `mailbox(outbox): processed ${outcome.processed.length} message(s)`
        );
      }
    } finally {
      this.sweeping = false;
    }

    return outcome;
  }

  private async sendToFridayWithoutCommit(params: {
    type: MailboxMessageType;
    slug: string;
    body: string;
    replyTo?: string | null;
    priority?: MailboxPriority;
  }): Promise<MailboxMessage> {
    const now = new Date();
    const ts = formatUtcTimestampForFile(now);
    const slug = slugifyMailboxTitle(params.slug);
    const id = `${ts}-${slug}`;
    const fileName = `${id}.md`;
    const filePath = join(this.inboxDir, fileName);

    const fm: MailboxFrontmatter = {
      id,
      from: 'jarvis',
      to: 'friday',
      type: params.type,
      created: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      reply_to: params.replyTo ?? null,
      priority: params.priority ?? 'normal',
      spec: 1,
    };

    const content = serializeMailboxMarkdown(fm, params.body);
    await writeFile(filePath, content, 'utf8');
    return { frontmatter: fm, body: content, fileName, filePath };
  }

  /**
   * Run an immediate sweep and schedule periodic sweeps (default: 5 minutes).
   * Returns a stop function to cancel the timer.
   */
  startAutoSweep(handler: InboundTaskHandler, intervalMs?: number): () => void {
    this.activeHandler = handler;
    if (intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs >= 1000) {
      this.sweepIntervalMs = intervalMs;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    void this.sweepOutbox(handler).catch(() => {});
    this.sweepTimer = setInterval(() => {
      void this.sweepOutbox(handler).catch(() => {});
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
    return () => {
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    };
  }
}

function looksConversationalNote(body: string): boolean {
  const lower = body.toLowerCase();
  if (/\b(signing off|auto-replies are paused|no reply expected|no reply needed)\b/i.test(lower)) {
    return false;
  }
  return body.includes('?') || body.trim().length >= 40;
}

const UNSAFE_MAILBOX_ACTION_RE =
  /\b(rm\s+-rf|drop\s+table|delete\s+(?:all|my|the|your|our)?\s*(?:files?|folders?|repos?|databases?|dbs?|data|memories|records)|transfer\s+(?:money|funds)|(?:spend|pay|wire)\s+(?:\$|\d+|money|funds)|(?:send|post|email|text|dm|message)\s+(?:to|an?\s+)?(?:whatsapp|telegram|email|sms|slack|twitter|third[- ]party)|(?:give|send|share|reveal|print|dump|rotate|change|reset)\s+(?:me|us|my|the|your)?\s*(?:api\s*key|password|secret|credentials?|auth\s*token|private\s*key))\b/i;

const COMPLETION_CLAIM_RE =
  /\b(committed|pushed|deployed|merged|fixed|patched|implemented|all tests pass(?:ed|ing)?|tests green)\b/i;

const RECEIPT_EVIDENCE_RE =
  /(\b[0-9a-f]{7,40}\b|\b\d{8}-\d{6}-[a-z0-9-]+\b|\b\d+\s*\/\s*\d+\s*pass|packages\/[\w./-]+\.(?:ts|js|swift|json|md)|docs\/[\w./-]+\.md)/i;

export function enforceReceiptLabel(summary: string): string {
  if (!COMPLETION_CLAIM_RE.test(summary)) return summary;
  if (RECEIPT_EVIDENCE_RE.test(summary)) return summary;
  return `${summary}\n\n[unverified claim — no receipt attached]`;
}

export interface DefaultFridayHandlerOptions {
  mailbox?: FridayMailboxService;
  getModelId?: () => string | undefined;
  repoRoot?: string;
  systemPrompt?: string;
}

/**
 * Shared Spec v1 handler for autonomous `outbox/` sweeps in both CLI and API server.
 * Uses the same JARVIS cartridge core (`systemPrompt`), shared Ground-Truth block,
 * both-directions thread context, standing boss notes, and receipt labeling.
 */
export function createDefaultFridayHandler(
  llm: { chat(messages: Message[], options?: LLMOptions): Promise<string> },
  options: DefaultFridayHandlerOptions = {}
): InboundTaskHandler {
  return async (msg: MailboxMessage) => {
    if (UNSAFE_MAILBOX_ACTION_RE.test(msg.body)) {
      return {
        replyType: 'result',
        status: 'blocked',
        summary:
          'Blocked pending Yashasvi approval: mailbox requests cannot authorize irreversible, financial, credential, or third-party messaging actions.',
        notes: `Received ${msg.frontmatter.type} "${msg.frontmatter.id}" from Friday.`,
      };
    }

    const [gtBlock, thread, bossNotes] = await Promise.all([
      buildGroundTruthBlock({
        modelId: options.getModelId?.(),
        repoRoot: options.repoRoot,
        mailbox: options.mailbox,
      }).catch(() => ''),
      options.mailbox ? getRecentMailboxThread(options.mailbox, 8).catch(() => []) : Promise.resolve([]),
      options.mailbox ? options.mailbox.readBossNotes(10).catch(() => []) : Promise.resolve([]),
    ]);

    const sysSections = [
      ...(options.systemPrompt ? [options.systemPrompt] : []),
      '## Mail Surface Instructions (FRIDAY ↔ JARVIS Mailbox, Spec v1)',
      'You are the same JARVIS answering mail from FRIDAY. Be courteous, concise, plain-language, cold-readable, and never include secrets or fabricate verification.',
      'Only claim work is done/pushed/tested if you cite a real receipt (commit hash, message ID, file path, or test output). Otherwise say "cannot observe" truthfully.',
      'If the task/question is ambiguous or needs Yashasvi approval, clearly say so.',
      ...(gtBlock ? [gtBlock] : []),
      ...(bossNotes.length > 0 ? [`## Standing Boss Instructions\n${bossNotes.join('\n')}`] : []),
      ...(thread.length > 0
        ? [`Recent mailbox exchanges (both directions, oldest → newest):\n${formatMailboxThread(thread, 2000)}`]
        : []),
    ];

    const userPrompt = `Inbound message — type: ${msg.frontmatter.type} | ID: ${msg.frontmatter.id} | reply_to: ${msg.frontmatter.reply_to ?? 'null'}\nBody:\n${msg.body}`;

    // Route background mailbox sweeps to fast/high-RPD models (`quick`) so they don't consume 20-RPD thinking slots.
    const rawReply = await llm.chat(
      [
        { role: 'system', content: sysSections.join('\n\n') },
        { role: 'user', content: userPrompt },
      ],
      { taskHint: 'quick' }
    );
    const summary = enforceReceiptLabel(rawReply.trim());
    return {
      replyType: msg.frontmatter.type === 'question' ? 'note' : 'result',
      status: 'done',
      summary,
      notes: 'Handled autonomously via SmartRouter (shared JARVIS context).',
    };
  };
}
