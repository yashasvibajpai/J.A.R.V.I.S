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
import { basename, dirname } from 'node:path';
import { MailboxState } from './MailboxState.js';

export type BossQuestionStatus = 'pending' | 'answered' | 'expired';

export interface BossQuestionItem {
  id: string;
  mailboxTaskId: string;
  continuation?: string;
  reviewOnly?: boolean;
  questionVerbatim: string;
  askedAt: string;
  channel: 'telegram' | 'cli';
  priority?: 'low' | 'normal' | 'high';
  status: BossQuestionStatus;
  telegramMessageId?: number;
  telegramDeliveredAt?: string;
  telegramMessageIds?: number[];
  answerDeliveryPending?: boolean;
  escalationAttemptAt?: string;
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

function hourInTimeZone(date: Date, timeZone?: string): number {
  const tz = timeZone ?? process.env.JARVIS_TIMEZONE;
  if (tz) {
    try {
      const part = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: tz })
        .formatToParts(date)
        .find((p) => p.type === 'hour')?.value;
      const parsed = Number(part);
      if (Number.isFinite(parsed)) return parsed % 24;
    } catch {
      // Fallback to host local timezone when configured tz is invalid
    }
  }
  return date.getHours();
}

function isQuietHour(date: Date, timeZone?: string, startHour = 23, endHour = 7): boolean {
  const hour = hourInTimeZone(date, timeZone);
  return startHour > endHour
    ? hour >= startHour || hour < endHour
    : hour >= startHour && hour < endHour;
}

export class BossQuestionQueue {
  readonly filePath: string;
  private readonly state: MailboxState;

  constructor(filePath: string, state?: MailboxState) {
    this.filePath = filePath;
    this.state = state ?? new MailboxState(dirname(filePath));
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.state.locked('queue-' + basename(this.filePath), fn);
  }

  private async readAllUnsafe(): Promise<BossQuestionItem[]> {
    if (!existsSync(this.filePath)) return [];
    const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
    if (!Array.isArray(parsed) || parsed.some(i => !i || typeof i.id !== 'string' ||
        typeof i.mailboxTaskId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(i.mailboxTaskId) ||
        typeof i.questionVerbatim !== 'string' || !['pending', 'answered', 'expired'].includes(i.status))) {
      throw new Error('Invalid Boss question queue');
    }
    return parsed;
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
    return all.reverse().find(i => i.mailboxTaskId === mailboxTaskId);
  }

  async getById(id: string): Promise<BossQuestionItem | undefined> {
    const all = await this.readAllUnsafe();
    return all.find((i) => i.id === id);
  }

  /**
   * Idempotently enqueues a boss verification item keyed by `mailboxTaskId`
   * so an answer remains tied to the assignment that asked the question.
   */
  async enqueue(params: {
    mailboxTaskId: string;
    continuation?: string;
    reviewOnly?: boolean;
    questionVerbatim: string;
    channel: 'telegram' | 'cli';
    priority?: 'low' | 'normal' | 'high';
    now?: Date;
  }): Promise<{ item: BossQuestionItem; created: boolean }> {
    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const existing = all.find(item => item.mailboxTaskId === params.mailboxTaskId && item.continuation === params.continuation);
      if (existing) {
        return { item: existing, created: false };
      }
      const now = params.now ?? new Date();
      const item: BossQuestionItem = {
        id: `bq-${randomUUID()}`,
        mailboxTaskId: params.mailboxTaskId,
        continuation: params.continuation,
        reviewOnly: params.reviewOnly,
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

  async setTelegramMessageId(id: string, messageId: number, now = new Date()): Promise<void> {
    await this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const item = all.find((i) => i.id === id);
      if (!item) return;
      item.telegramMessageIds = [...new Set([...(item.telegramMessageIds ?? []), ...(item.telegramMessageId ? [item.telegramMessageId] : []), messageId])];
      item.telegramMessageId = messageId;
      item.telegramDeliveredAt = now.toISOString();
      item.escalatedAt = item.telegramDeliveredAt;
      await this.writeAllUnsafe(all);
    });
  }

  /**
   * Matches an incoming message from Yashasvi against pending queue items in priority order:
   *  1. Explicit `/answer <id> <text>`
   *  2. Telegram `replyToMessageId` matching a pending question's sent `telegramMessageId`
   *  3. A short acknowledgement within two minutes of confirmed delivery of the sole pending prompt.
   */
  async matchIncomingReply(text: string, replyToMessageId?: number, now = Date.now()): Promise<BossQueueMatch | null> {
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
    if (trimmed.startsWith('/')) return null;
    if (replyToMessageId !== undefined) {
      const byReply = pending.find((i) => i.telegramMessageId === replyToMessageId || i.telegramMessageIds?.includes(replyToMessageId));
      if (byReply) {
        return { item: byReply, answerText: trimmed, matchedBy: 'telegram_reply' };
      }
      return null;
    }

    // 3. Single pending item + plain text (ignore slash commands)
    const deliveredAt = Date.parse(pending[0].telegramDeliveredAt ?? '');
    const age = now - deliveredAt;
    if (pending.length === 1 && age >= -999 && age <= 120_000 && /^(yes|no|yep|nope|okay|ok|approved|denied)[.!]?$/i.test(trimmed)) {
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
      item.answerDeliveryPending = true;
      item.answer = answer.trim();
      item.answeredAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
      await this.writeAllUnsafe(all);
      return item;
    });
  }

  async acceptReply(text: string, replyToMessageId?: number, now = Date.now()): Promise<BossQueueMatch | null> {
    return this.withLock(async () => {
      const match = await this.matchIncomingReply(text, replyToMessageId, now);
      if (!match) return null;
      const all = await this.readAllUnsafe();
      const item = all.find(q => q.id === match.item.id)!;
      item.status = 'answered';
      item.answer = match.answerText;
      item.answeredAt = new Date(now).toISOString();
      item.answerDeliveryPending = true;
      await this.writeAllUnsafe(all);
      return { ...match, item };
    });
  }

  async confirmAnswerDelivery(id: string): Promise<void> {
    await this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const item = all.find(i => i.id === id);
      if (!item?.answerDeliveryPending) return;
      delete item.answerDeliveryPending;
      await this.writeAllUnsafe(all);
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
    timeZone?: string;
    quietHoursStart?: number;
    quietHoursEnd?: number;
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

    const inQuietHours = opts?.respectQuietHours
      ? isQuietHour(now, opts.timeZone, opts.quietHoursStart, opts.quietHoursEnd)
      : false;

    return this.withLock(async () => {
      const all = await this.readAllUnsafe();
      const escalated: BossQuestionItem[] = [];
      let changed = false;

      for (const item of all) {
        if (item.status !== 'pending' || item.telegramMessageId) continue;
        if (item.escalationAttemptAt && nowMs - Date.parse(item.escalationAttemptAt) < 120_000) continue;
        if (inQuietHours && item.priority !== 'high') continue;
        const ageMs = nowMs - Date.parse(item.askedAt);
        if (Number.isNaN(ageMs) || ageMs < delayMs) continue;

        item.escalationAttemptAt = nowIso;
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
    timeZone?: string;
    quietHoursStart?: number;
    quietHoursEnd?: number;
    now?: Date;
  }): Promise<{ reminders: BossQuestionItem[]; expired: BossQuestionItem[] }> {
    const reminderAfterMs = opts?.reminderAfterMs ?? 4 * 60 * 60 * 1000;
    const expireAfterMs = opts?.expireAfterMs ?? 48 * 60 * 60 * 1000;
    const now = opts?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const inQuietHours = opts?.respectQuietHours
      ? isQuietHour(now, opts.timeZone, opts.quietHoursStart, opts.quietHoursEnd)
      : false;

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
