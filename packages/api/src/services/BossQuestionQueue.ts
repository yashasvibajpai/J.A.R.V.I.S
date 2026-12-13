/**
 * BossQuestionQueue.ts
 *
 * File-backed atomic queue for mailbox tasks/questions requiring Yashasvi's verification
 * before JARVIS can finish and report back to FRIDAY (§1 Boss-Question Queue).
 *
 * Storage: `<mailboxRoot>/shared/boss-queue.json` (cross-device visible in jarvis-friday-link),
 * written atomically via temp-file + rename.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type BossQuestionStatus = 'pending' | 'answered' | 'expired';

export interface BossQuestionItem {
  id: string;
  mailboxTaskId: string;
  questionVerbatim: string;
  askedAt: string;
  channel: 'telegram' | 'cli';
  priority?: 'low' | 'normal' | 'high';
  status: BossQuestionStatus;
  telegramMessageId?: number;
  escalatedAt?: string;
  answer?: string;
  answeredAt?: string;
  remindedAt?: string;
}

export interface BossQueueMatch {
  item: BossQuestionItem;
  answerText: string;
  matchedBy: 'explicit_id' | 'telegram_reply' | 'single_pending';
}

export class BossQuestionQueue {
  readonly filePath: string;
  private writeLock: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLock;
    let release!: () => void;
    this.writeLock = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async readAllUnsafe(): Promise<BossQuestionItem[]> {
    if (!existsSync(this.filePath)) return [];
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as BossQuestionItem[]) : [];
    } catch {
      return [];
    }
  }

  private async writeAllUnsafe(items: BossQuestionItem[]): Promise<void> {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmpPath, JSON.stringify(items, null, 2) + '\n', 'utf8');
    await rename(tmpPath, this.filePath);
  }

  async list(status?: BossQuestionStatus): Promise<BossQuestionItem[]> {
    const all = await this.readAllUnsafe();
    return status ? all.filter((i) => i.status === status) : all;
  }

  async getByTaskId(mailboxTaskId: string): Promise<BossQuestionItem | undefined> {
    const all = await this.readAllUnsafe();
    return all.find((i) => i.mailboxTaskId === mailboxTaskId);
  }

  async getById(id: string): Promise<BossQuestionItem | undefined> {
    const all = await this.readAllUnsafe();
    return all.find((i) => i.id === id);
  }

  /**
   * Idempotently enqueues a boss verification item keyed by `mailboxTaskId`
   * (or an identical pending normalized question so duplicate asks don't queue twice).
   */
  async enqueue(params: {
    mailboxTaskId: string;
    questionVerbatim: string;
    channel: 'telegram' | 'cli';
    priority?: 'low' | 'normal' | 'high';
    now?: Date;
  }): Promise<{ item: BossQuestionItem; created: boolean }> {
    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const norm = params.questionVerbatim.replace(/\s+/g, ' ').trim().toLowerCase();
      const existing = all.find(
        (i) =>
          i.mailboxTaskId === params.mailboxTaskId ||
          (i.status === 'pending' && i.questionVerbatim.replace(/\s+/g, ' ').trim().toLowerCase() === norm)
      );
      if (existing) {
        return { item: existing, created: false };
      }
      const now = params.now ?? new Date();
      const item: BossQuestionItem = {
        id: `bq-${randomUUID().slice(0, 6)}`,
        mailboxTaskId: params.mailboxTaskId,
        questionVerbatim: params.questionVerbatim.trim(),
        askedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
        channel: params.channel,
        ...(params.priority ? { priority: params.priority } : {}),
        status: 'pending',
      };
      all.push(item);
      await this.writeAllUnsafe(all);
      return { item, created: true };
    });
  }

  async setTelegramMessageId(id: string, messageId: number): Promise<void> {
    await this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const item = all.find((i) => i.id === id);
      if (!item) return;
      item.telegramMessageId = messageId;
      await this.writeAllUnsafe(all);
    });
  }

  /**
   * Matches an incoming message from Yashasvi against pending queue items in priority order:
   *  1. Explicit `/answer <id> <text>`
   *  2. Telegram `replyToMessageId` matching a pending question's sent `telegramMessageId`
   *  3. Exactly one item pending + non-command plain text
   */
  async matchIncomingReply(text: string, replyToMessageId?: number): Promise<BossQueueMatch | null> {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const pending = await this.list('pending');
    if (pending.length === 0) return null;

    // 1. Explicit `/answer <id> <reply>`
    const explicit = /^\/answer\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed);
    if (explicit) {
      const targetId = explicit[1].trim();
      const answerText = explicit[2].trim();
      const match = pending.find((i) => i.id === targetId || i.mailboxTaskId === targetId);
      if (match && answerText) {
        return { item: match, answerText, matchedBy: 'explicit_id' };
      }
      return null;
    }

    // 2. Telegram reply_to_message_id match
    if (replyToMessageId !== undefined) {
      const byReply = pending.find((i) => i.telegramMessageId === replyToMessageId);
      if (byReply) {
        return { item: byReply, answerText: trimmed, matchedBy: 'telegram_reply' };
      }
    }

    // 3. Single pending item + plain text (ignore slash commands)
    if (pending.length === 1 && !trimmed.startsWith('/')) {
      return { item: pending[0], answerText: trimmed, matchedBy: 'single_pending' };
    }

    return null;
  }

  async markAnswered(id: string, answer: string, now = new Date()): Promise<BossQuestionItem | null> {
    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const item = all.find((i) => i.id === id);
      if (!item || item.status !== 'pending') return null;
      item.status = 'answered';
      item.answer = answer.trim();
      item.answeredAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
      await this.writeAllUnsafe(all);
      return item;
    });
  }

  /**
   * Evaluates pending items for delayed CLI -> Telegram escalation (§2).
   * - CLI active recently: 12-15 min delay
   * - CLI open but idle: ~10 min delay
   * - CLI closed/inactive: 2.5 min delay
   * Quiet hours suppress non-high-priority Telegram pings.
   */
  async processEscalations(opts?: {
    cliOpen?: boolean;
    lastCliActivityAt?: number;
    escalateCliActiveMs?: number;
    escalateCliIdleMs?: number;
    escalateNoCliMs?: number;
    respectQuietHours?: boolean;
    now?: Date;
  }): Promise<{ escalated: BossQuestionItem[] }> {
    const now = opts?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const cliOpen = opts?.cliOpen ?? false;
    const recentlyActive =
      cliOpen &&
      opts?.lastCliActivityAt !== undefined &&
      nowMs - opts.lastCliActivityAt < 5 * 60_000;

    const delayMs = !cliOpen
      ? (opts?.escalateNoCliMs ?? 150_000)
      : recentlyActive
        ? (opts?.escalateCliActiveMs ?? 12 * 60_000)
        : (opts?.escalateCliIdleMs ?? 10 * 60_000);

    const hour = now.getHours();
    const inQuietHours = opts?.respectQuietHours ? hour >= 23 || hour < 7 : false;

    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const escalated: BossQuestionItem[] = [];
      let changed = false;

      for (const item of all) {
        if (item.status !== 'pending' || item.escalatedAt) continue;
        if (inQuietHours && item.priority !== 'high') continue;
        const ageMs = nowMs - Date.parse(item.askedAt);
        if (Number.isNaN(ageMs) || ageMs < delayMs) continue;

        item.escalatedAt = nowIso;
        escalated.push({ ...item });
        changed = true;
      }

      if (changed) {
        await this.writeAllUnsafe(all);
      }
      return { escalated };
    });
  }

  /**
   * Evaluates pending item ages for reminders (`4h` default) and expiration (`48h` default).
   */
  async processTimeouts(opts?: {
    reminderAfterMs?: number;
    expireAfterMs?: number;
    respectQuietHours?: boolean;
    now?: Date;
  }): Promise<{ reminders: BossQuestionItem[]; expired: BossQuestionItem[] }> {
    const reminderAfterMs = opts?.reminderAfterMs ?? 4 * 60 * 60 * 1000;
    const expireAfterMs = opts?.expireAfterMs ?? 48 * 60 * 60 * 1000;
    const now = opts?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const hour = now.getHours();
    const inQuietHours = opts?.respectQuietHours ? hour >= 23 || hour < 7 : false;

    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const reminders: BossQuestionItem[] = [];
      const expired: BossQuestionItem[] = [];
      let changed = false;

      for (const item of all) {
        if (item.status !== 'pending') continue;
        const ageMs = nowMs - Date.parse(item.askedAt);
        if (Number.isNaN(ageMs)) continue;

        if (ageMs >= expireAfterMs) {
          item.status = 'expired';
          item.answeredAt = nowIso;
          expired.push({ ...item });
          changed = true;
        } else if (ageMs >= reminderAfterMs && !item.remindedAt && (!inQuietHours || item.priority === 'high')) {
          item.remindedAt = nowIso;
          reminders.push({ ...item });
          changed = true;
        }
      }

      if (changed) {
        await this.writeAllUnsafe(all);
      }
      return { reminders, expired };
    });
  }
}

export function formatRelativeAge(isoDate: string, now = new Date()): string {
  const diffMs = Math.max(0, now.getTime() - Date.parse(isoDate));
  if (Number.isNaN(diffMs) || diffMs < 60_000) return 'just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
