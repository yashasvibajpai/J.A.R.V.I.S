import type { MailboxAssignment } from './MailboxAssignments.js';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Local to this checkout. SQLite releases its writer lock even on process death. */
export class MailboxState {
  private directory?: string;
  constructor(private readonly root: string) {}

  private open(name: string, timeout = 3000) {
    if (!this.directory) {
      const parent = existsSync(join(this.root, '.git'))
        ? execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: this.root, encoding: 'utf8' }).trim()
        : this.root;
      this.directory = resolve(parent, '.jarvis-local');
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    }
    return new Database(join(this.directory, name + '.sqlite'), { timeout });
  }

  /** Separate databases keep a slow mail turn from blocking short control updates. */
  tryLease(name: string): (() => void) | undefined {
    const db = this.open('lock-' + name, 0);
    try {
      db.exec('BEGIN IMMEDIATE');
      return () => db.close();
    } catch (error) {
      db.close();
      if ((error as { code?: string }).code === 'SQLITE_BUSY') return undefined;
      throw error;
    }
  }

  async locked<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 60000;
    let release = this.tryLease(name);
    while (!release) {
      if (Date.now() >= deadline) throw new Error('Mailbox is busy (' + name + '), please retry.');
      await delay(40);
      release = this.tryLease(name);
    }
    try { return await operation(); } finally { release(); }
  }

  private use<T>(fn: (db: Database.Database) => T): T {
    const db = this.open('worker');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      return fn(db);
    } finally {
      db.close();
    }
  }

  get<T>(key: string, fallback: T): T {
    return this.use(db => {
      const row = db.prepare('SELECT value FROM state WHERE key = ?').get(key) as { value: string } | undefined;
      return row ? JSON.parse(row.value) as T : fallback;
    });
  }

  reconcileAssignments(records: MailboxAssignment[]): MailboxAssignment[] {
    return this.use(db => {
      db.exec('CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY, record TEXT NOT NULL)');
      const upsert = db.prepare('INSERT INTO assignments VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record WHERE record<>excluded.record');
      db.transaction(() => {
        for (const record of records) upsert.run(record.id, JSON.stringify(record));
      })();
      const rows = db.prepare('SELECT record FROM assignments').all() as { record: string }[];
      return rows.map(row => JSON.parse(row.record) as MailboxAssignment)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  set(key: string, value: unknown): void {
    this.use(db => db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)').run(key, JSON.stringify(value)));
  }
}
