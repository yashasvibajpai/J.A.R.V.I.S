/**
 * TelegramService
 *
 * Lightweight, zero-dependency Telegram messaging client for J.A.R.V.I.S.
 * Built directly on native global `fetch`.
 *
 * Features:
 * - Direct bot messaging (status, alerts, task/reminder notifications)
 * - Safe message chunking (handles Telegram's 4096-char ceiling)
 * - Error resilient with timeout handling
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface TelegramConfig {
  botToken?: string;
  defaultChatId?: string | number;
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramResponse<T = unknown> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export interface SendMessageOptions {
  chatId?: string | number;
  parseMode?: 'Markdown' | 'MarkdownV2' | 'HTML';
  disableWebPagePreview?: boolean;
  disableNotification?: boolean;
}

export interface SendMessageResult {
  ok: boolean;
  messageId?: number;
  error?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; first_name?: string; username?: string };
    chat: { id: number; type: string };
    date: number;
    text?: string;
    reply_to_message?: { message_id: number };
  };
}

export interface InboundTelegramMessage {
  chatId: number;
  messageId: number;
  text: string;
  username?: string;
  replyToMessageId?: number;
  sentAt?: number;
}

const TELEGRAM_MAX_LENGTH = 4000;

export class TelegramService {
  private botToken: string;
  private defaultChatId?: string | number;
  private baseUrl: string;

  constructor(config?: TelegramConfig) {
    this.botToken = config?.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
    this.defaultChatId = config?.defaultChatId ?? process.env.TELEGRAM_DEFAULT_CHAT_ID ?? process.env.TELEGRAM_CHAT_ID;
    this.baseUrl = `https://api.telegram.org/bot${this.botToken}`;
  }

  isConfigured(): boolean {
    return Boolean(this.botToken.trim());
  }

  hasDefaultChat(): boolean {
    return Boolean(this.defaultChatId);
  }

  getDefaultChatId(): string | number | undefined {
    return this.defaultChatId;
  }

  /**
   * Test the bot token and retrieve bot identity details.
   */
  async getMe(): Promise<{ ok: boolean; result?: TelegramUser; error?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, error: 'Telegram bot token is not configured (TELEGRAM_BOT_TOKEN)' };
    }

    try {
      const response = await fetch(`${this.baseUrl}/getMe`, {
        signal: AbortSignal.timeout(10_000),
      });

      const data = (await response.json()) as TelegramResponse<TelegramUser>;
      if (!data.ok || !data.result) {
        return { ok: false, error: data.description || `HTTP ${response.status}` };
      }

      return { ok: true, result: data.result };
    } catch (err: any) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  /**
   * Send a message to a Telegram chat.
   * If the text exceeds Telegram's 4096 character limit, it automatically splits
   * into clean sequential chunks.
   */
  async sendMessage(text: string, options?: SendMessageOptions): Promise<SendMessageResult> {
    if (!this.isConfigured()) {
      return { ok: false, error: 'Telegram bot token is not configured (TELEGRAM_BOT_TOKEN)' };
    }

    const chatId = options?.chatId ?? this.defaultChatId;
    if (!chatId) {
      return {
        ok: false,
        error: 'No target chat ID provided and TELEGRAM_DEFAULT_CHAT_ID is not set',
      };
    }

    const chunks = this.splitMessage(text);
    let lastMessageId: number | undefined;

    for (const chunk of chunks) {
      try {
        const payload: Record<string, any> = {
          chat_id: chatId,
          text: chunk,
        };

        if (options?.parseMode) {
          payload.parse_mode = options.parseMode;
        }
        if (options?.disableWebPagePreview !== undefined) {
          payload.disable_web_page_preview = options.disableWebPagePreview;
        }
        if (options?.disableNotification !== undefined) {
          payload.disable_notification = options.disableNotification;
        }

        const response = await fetch(`${this.baseUrl}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        });

        const data = (await response.json()) as TelegramResponse<{ message_id: number }>;

        if (!data.ok || !data.result) {
          // If Markdown parsing failed, retry once with raw plain text
          if (options?.parseMode && data.description?.toLowerCase().includes('parse')) {
            delete payload.parse_mode;
            const retryRes = await fetch(`${this.baseUrl}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const retryData = (await retryRes.json()) as TelegramResponse<{ message_id: number }>;
            if (retryData.ok && retryData.result) {
              lastMessageId = retryData.result.message_id;
              continue;
            }
          }
          return { ok: false, error: data.description || `HTTP ${response.status}` };
        }

        lastMessageId = data.result.message_id;
      } catch (err: any) {
        return { ok: false, error: err.message || String(err) };
      }
    }

    return { ok: true, messageId: lastMessageId };
  }

  /**
   * Send a formatted alert notification.
   */
  async sendNotification(
    title: string,
    body: string,
    options?: { priority?: 'normal' | 'urgent'; chatId?: string | number }
  ): Promise<SendMessageResult> {
    const icon = options?.priority === 'urgent' ? '🚨' : '🔔';
    const text = `${icon} *${title}*\n\n${body}`;
    return this.sendMessage(text, { chatId: options?.chatId, parseMode: 'Markdown' });
  }

  /**
   * Sends a typing indicator to a Telegram chat.
   */
  async sendChatAction(chatId?: string | number, action: 'typing' = 'typing'): Promise<void> {
    if (!this.isConfigured()) return;
    const target = chatId ?? this.defaultChatId;
    if (!target) return;
    try {
      await fetch(`${this.baseUrl}/sendChatAction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target, action }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {}
  }

  /**
   * Helper to retrieve recent updates (useful for finding chat IDs or polling).
   */
  async getUpdates(offset?: number, timeout = 0): Promise<TelegramUpdate[]> {
    const res = await this.getUpdatesRaw(offset, timeout);
    return res.updates;
  }

  private async getUpdatesRaw(
    offset?: number,
    timeout = 0
  ): Promise<{ updates: TelegramUpdate[]; conflict: boolean }> {
    if (!this.isConfigured()) return { updates: [], conflict: false };
    try {
      const url = new URL(`${this.baseUrl}/getUpdates`);
      if (offset !== undefined) url.searchParams.set('offset', String(offset));
      if (timeout > 0) url.searchParams.set('timeout', String(timeout));
      url.searchParams.set('allowed_updates', JSON.stringify(['message']));

      const response = await fetch(url.toString(), {
        signal: AbortSignal.timeout((timeout + 10) * 1000),
      });
      const data = (await response.json()) as TelegramResponse<TelegramUpdate[]>;
      if (response.status === 409 || data.error_code === 409) {
        return { updates: [], conflict: true };
      }
      return {
        updates: data.ok && Array.isArray(data.result) ? data.result : [],
        conflict: false,
      };
    } catch {
      return { updates: [], conflict: false };
    }
  }

  /**
   * Processes a batch of Telegram updates, enforcing the chat ID allowlist
   * and returning the next update offset.
   */
  async processUpdates(
    updates: TelegramUpdate[],
    onMessage: (msg: InboundTelegramMessage) => Promise<void>,
    allowedChatIds?: Array<string | number>
  ): Promise<number | undefined> {
    const allowlist = new Set(
      (allowedChatIds ?? (this.defaultChatId !== undefined ? [this.defaultChatId] : []))
        .map((id) => String(id).trim())
        .filter(Boolean)
    );

    if (allowlist.size === 0) return undefined;

    let nextOffset: number | undefined;
    for (const update of updates) {
      nextOffset = update.update_id + 1;
      const msg = update.message;
      if (!msg?.text?.trim()) continue;
      if (!allowlist.has(String(msg.chat.id))) {
        console.warn(`[telegram] Ignored inbound message from unauthorized chatId=${msg.chat.id}`);
        continue;
      }

      await onMessage({
        chatId: msg.chat.id,
        messageId: msg.message_id,
        text: msg.text.trim(),
        username: msg.from?.username,
        sentAt: msg.date * 1000,
        ...(msg.reply_to_message?.message_id !== undefined
          ? { replyToMessageId: msg.reply_to_message.message_id }
          : {}),
      });
    }
    return nextOffset;
  }

  /**
   * Starts a long-polling loop for inbound Telegram messages, locked to
   * `allowedChatIds` (defaults to `TELEGRAM_DEFAULT_CHAT_ID`).
   * Fails closed if no chat ID allowlist is configured.
   */
  startPolling(
    onMessage: (msg: InboundTelegramMessage) => Promise<void>,
    options?: {
      allowedChatIds?: Array<string | number>;
      pollTimeoutSec?: number;
      lockPath?: string | false;
    }
  ): () => void {
    const allowed = options?.allowedChatIds ?? (this.defaultChatId !== undefined ? [this.defaultChatId] : []);
    if (!this.isConfigured() || allowed.length === 0) {
      console.warn('[telegram] Polling not started: requires TELEGRAM_BOT_TOKEN and TELEGRAM_DEFAULT_CHAT_ID');
      return () => {};
    }

    const lockPath =
      options?.lockPath === false
        ? null
        : (options?.lockPath ?? join(homedir(), '.jarvis', 'telegram-poller.lock'));

    let stopped = false;
    let offset: number | undefined;
    const pollTimeoutSec = options?.pollTimeoutSec ?? 25;

    const tryAcquireLock = (): boolean => {
      if (!lockPath) return true;
      try {
        mkdirSync(dirname(lockPath), { recursive: true });
        if (existsSync(lockPath)) {
          const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; updatedAt?: number };
          if (parsed.pid && parsed.pid !== process.pid && parsed.updatedAt && Date.now() - parsed.updatedAt < 60_000) {
            try {
              process.kill(parsed.pid, 0);
              return false; // Another live JARVIS process owns Telegram polling
            } catch {
              // Stale PID — take over
            }
          }
        }
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, updatedAt: Date.now() }), 'utf8');
        return true;
      } catch {
        return true;
      }
    };

    const releaseLock = () => {
      if (!lockPath || !existsSync(lockPath)) return;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number };
        if (parsed.pid === process.pid) unlinkSync(lockPath);
      } catch {
        // ignore
      }
    };

    const loop = async () => {
      while (!stopped) {
        try {
          if (!tryAcquireLock()) {
            await new Promise((r) => setTimeout(r, 10_000));
            continue;
          }
          const { updates, conflict } = await this.getUpdatesRaw(offset, pollTimeoutSec);
          if (stopped) break;
          if (conflict) {
            await new Promise((r) => setTimeout(r, 10_000));
            continue;
          }
          if (updates.length > 0) {
            const next = await this.processUpdates(updates, onMessage, allowed);
            if (next !== undefined) offset = next;
          }
        } catch (err) {
          console.warn(`[telegram] Polling error: ${err instanceof Error ? err.message : String(err)}`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      releaseLock();
    };

    void loop();
    return () => {
      stopped = true;
      releaseLock();
    };
  }

  /**
   * Splits message text into safe sizes (<= 4000 chars) along paragraph / newline boundaries.
   */
  private splitMessage(text: string): string[] {
    if (text.length <= TELEGRAM_MAX_LENGTH) return [text];

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > 0) {
      if (remaining.length <= TELEGRAM_MAX_LENGTH) {
        chunks.push(remaining);
        break;
      }

      // Look for best split point (newline or space) within first 4000 characters
      let splitIdx = remaining.lastIndexOf('\n', TELEGRAM_MAX_LENGTH);
      if (splitIdx < 1000) {
        splitIdx = remaining.lastIndexOf(' ', TELEGRAM_MAX_LENGTH);
      }
      if (splitIdx < 1000) {
        splitIdx = TELEGRAM_MAX_LENGTH;
      }

      chunks.push(remaining.slice(0, splitIdx).trim());
      remaining = remaining.slice(splitIdx).trim();
    }

    return chunks;
  }
}
