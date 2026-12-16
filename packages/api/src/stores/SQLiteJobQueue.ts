import Database from 'better-sqlite3';
import { v4 as uuid } from 'uuid';

// ─── Types ────────────────────────────────────────────────────────────────────

export type JobType = 'reminder' | 'research_tick' | 'scheduled_brief';

export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface Job<P = unknown> {
  id: string;
  type: JobType;
  payload: P;
  runAt: number;        // Unix ms timestamp — when the job should next fire
  attempts: number;
  maxAttempts: number;
  status: JobStatus;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export type CreateJobInput<P = unknown> = {
  type: JobType;
  payload: P;
  /** Defaults to now */
  runAt?: number;
  /** Defaults to 3 */
  maxAttempts?: number;
};

// ─── Store ────────────────────────────────────────────────────────────────────

/**
 * SQLite-backed durable job queue.
 *
 * Uses WAL mode (consistent with every other JARVIS store) and runs fully
 * synchronous SQLite operations so it can be used safely from both the
 * REPL process and detached JobRunner workers without async conflicts.
 *
 * Schema migration is idempotent — safe to call on every boot.
 */
export class SQLiteJobQueue {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        payload     TEXT NOT NULL DEFAULT '{}',
        run_at      INTEGER NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        status      TEXT NOT NULL DEFAULT 'pending',
        last_error  TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_runnable
        ON jobs (status, run_at)
        WHERE status = 'pending';
    `);
  }

  // ─── Write ────────────────────────────────────────────────────────────────

  enqueue<P = unknown>(input: CreateJobInput<P>): Job<P> {
    const id = uuid();
    const now = new Date().toISOString();
    const runAt = input.runAt ?? Date.now();
    const maxAttempts = input.maxAttempts ?? 3;

    this.db
      .prepare(
        `INSERT INTO jobs (id, type, payload, run_at, attempts, max_attempts, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, 'pending', ?, ?)`
      )
      .run(id, input.type, JSON.stringify(input.payload), runAt, maxAttempts, now, now);

    return {
      id,
      type: input.type as JobType,
      payload: input.payload,
      runAt,
      attempts: 0,
      maxAttempts,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Atomically claim the next job whose run_at ≤ now.
   * Returns null if nothing is due.
   */
  claimNext(): Job | null {
    const now = Date.now();
    // Use an IMMEDIATE write transaction so concurrent pollers serialize cleanly
    const job = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM jobs
           WHERE status = 'pending' AND run_at <= ?
           ORDER BY run_at ASC
           LIMIT 1`
        )
        .get(now) as any;

      if (!row) return null;

      const updatedAt = new Date().toISOString();
      this.db
        .prepare(`UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?`)
        .run(updatedAt, row.id);

      return { ...row, status: 'running', updated_at: updatedAt };
    }).immediate();

    return job ? this.rowToJob(job) : null;
  }

  markDone(id: string): void {
    this.db
      .prepare(`UPDATE jobs SET status = 'done', updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  /**
   * Mark a job as failed for this attempt.
   * If attempts < maxAttempts, reschedule with exponential back-off (2^n × 30s).
   * Otherwise permanently mark failed.
   */
  markFailed(id: string, error: string): void {
    this.db.transaction(() => {
      const now = new Date().toISOString();
      const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
      if (!row) return;

      const nextAttempts = row.attempts + 1;

      if (nextAttempts < row.max_attempts) {
        const backoffMs = Math.pow(2, nextAttempts) * 30_000; // 30s, 60s, 120s…
        const nextRunAt = Date.now() + backoffMs;
        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'pending', attempts = ?, run_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nextAttempts, nextRunAt, error, now, id);
      } else {
        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nextAttempts, error, now, id);
      }
    }).immediate();
  }

  /** Re-queue jobs left in 'running' state after an unclean shutdown */
  recoverStaleRunning(maxAgeMs = 15 * 60_000): number {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`UPDATE jobs SET status = 'pending', updated_at = ? WHERE status = 'running' AND updated_at <= ?`)
      .run(now, cutoff);
    return result.changes;
  }

  // ─── Read ─────────────────────────────────────────────────────────────────

  getJob(id: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
    return row ? this.rowToJob(row) : null;
  }

  listByStatus(status: JobStatus, limit = 50): Job[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs WHERE status = ? ORDER BY run_at ASC LIMIT ?')
      .all(status, limit) as any[];
    return rows.map(r => this.rowToJob(r));
  }

  /** How many pending+running jobs are queued — used for health checks */
  pendingCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as n FROM jobs WHERE status IN ('pending', 'running')`)
      .get() as any;
    return row.n;
  }

  /** Prune completed/failed jobs older than retentionDays (default 7) */
  prune(retentionDays = 7): number {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const result = this.db
      .prepare(`DELETE FROM jobs WHERE status IN ('done', 'failed') AND updated_at <= ?`)
      .run(cutoff);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  private rowToJob(row: any): Job {
    return {
      id: row.id,
      type: row.type as JobType,
      payload: JSON.parse(row.payload),
      runAt: row.run_at,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      status: row.status as JobStatus,
      lastError: row.last_error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
