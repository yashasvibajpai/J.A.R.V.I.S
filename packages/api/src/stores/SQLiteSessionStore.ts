import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { Message } from '@jarvis/shared';

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: number;
}

export interface SessionCompaction {
  id: string;
  sessionId: string;
  summaryMarkdown: string;
  coveredUntilMessageId: string;
  coveredMessageCount: number;
  sourceTokensEst: number;
  compactedTokensEst: number;
  createdAt: number;
}

export class SQLiteSessionStore {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);

      CREATE TABLE IF NOT EXISTS session_compactions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        covered_until_message_id TEXT NOT NULL,
        covered_message_count INTEGER NOT NULL DEFAULT 0,
        source_tokens_est INTEGER NOT NULL DEFAULT 0,
        compacted_tokens_est INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_compactions_session_id ON session_compactions(session_id, created_at DESC);
    `);
  }

  createSession(title: string = 'New Chat'): ChatSession {
    const session: ChatSession = {
      id: uuidv4(),
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const stmt = this.db.prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)'
    );
    stmt.run(session.id, session.title, session.createdAt, session.updatedAt);

    return session;
  }

  getAllSessions(): ChatSession[] {
    const stmt = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC');
    const rows = stmt.all() as any[];
    return rows.map(r => ({
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getSession(id: string): ChatSession | null {
    const stmt = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
    const row = stmt.get(id) as any;
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  deleteSession(id: string): void {
    const stmt = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    stmt.run(id);
  }

  updateSessionTitle(id: string, title: string): void {
    const stmt = this.db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?');
    stmt.run(title, Date.now(), id);
  }

  getMessages(sessionId: string): Message[] {
    const stmt = this.db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC');
    const rows = stmt.all(sessionId) as any[];
    return rows.map(r => ({
      role: r.role,
      content: r.content,
    }));
  }

  getStoredMessages(sessionId: string): StoredMessage[] {
    const stmt = this.db.prepare(
      'SELECT id, session_id, role, content, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
    );
    const rows = stmt.all(sessionId) as any[];
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
    }));
  }

  getLatestCompaction(sessionId: string): SessionCompaction | null {
    const stmt = this.db.prepare(
      `SELECT id, session_id, summary_markdown, covered_until_message_id,
              covered_message_count, source_tokens_est, compacted_tokens_est, created_at
       FROM session_compactions
       WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    );
    const row = stmt.get(sessionId) as any;
    if (!row) return null;
    return {
      id: row.id,
      sessionId: row.session_id,
      summaryMarkdown: row.summary_markdown,
      coveredUntilMessageId: row.covered_until_message_id,
      coveredMessageCount: row.covered_message_count,
      sourceTokensEst: row.source_tokens_est,
      compactedTokensEst: row.compacted_tokens_est,
      createdAt: row.created_at,
    };
  }

  saveCompaction(
    sessionId: string,
    summaryMarkdown: string,
    coveredUntilMessageId: string,
    coveredMessageCount: number,
    sourceTokensEst: number,
    compactedTokensEst: number
  ): SessionCompaction {
    const compaction: SessionCompaction = {
      id: uuidv4(),
      sessionId,
      summaryMarkdown,
      coveredUntilMessageId,
      coveredMessageCount,
      sourceTokensEst,
      compactedTokensEst,
      createdAt: Date.now(),
    };
    const stmt = this.db.prepare(
      `INSERT INTO session_compactions
       (id, session_id, summary_markdown, covered_until_message_id, covered_message_count, source_tokens_est, compacted_tokens_est, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    stmt.run(
      compaction.id,
      compaction.sessionId,
      compaction.summaryMarkdown,
      compaction.coveredUntilMessageId,
      compaction.coveredMessageCount,
      compaction.sourceTokensEst,
      compaction.compactedTokensEst,
      compaction.createdAt
    );
    return compaction;
  }

  /**
   * Returns the effective history for LLM context:
   * [latest compaction checkpoint (as system note)] + messages after the checkpoint.
   */
  getEffectiveHistory(sessionId: string): { compaction: SessionCompaction | null; messages: Message[] } {
    const stored = this.getStoredMessages(sessionId);
    const compaction = this.getLatestCompaction(sessionId);
    if (!compaction) {
      return {
        compaction: null,
        messages: stored.map(m => ({ role: m.role, content: m.content })),
      };
    }

    const idx = stored.findIndex(m => m.id === compaction.coveredUntilMessageId);
    const tail = idx >= 0 ? stored.slice(idx + 1) : stored;
    const checkpointMsg: Message = {
      role: 'system',
      content: `## Session Context Checkpoint (Compacted History)\n${compaction.summaryMarkdown}`,
    };

    return {
      compaction,
      messages: [checkpointMsg, ...tail.map(m => ({ role: m.role, content: m.content }))],
    };
  }

  appendMessage(sessionId: string, message: Message): void {
    const now = Date.now();
    this.db.transaction(() => {
      const stmt = this.db.prepare(
        'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
      );
      stmt.run(uuidv4(), sessionId, message.role, message.content, now);

      // Update session timestamp
      const updateStmt = this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');
      updateStmt.run(now, sessionId);
    })();
  }

  close(): void {
    this.db.close();
  }
}
