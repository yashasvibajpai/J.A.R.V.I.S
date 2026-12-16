import type { SQLiteJobQueue, Job } from '../stores/SQLiteJobQueue.js';
import type { ReminderStore } from '@jarvis/shared';
import type { TelegramService } from '../services/TelegramService.js';

// ─── Job Handler Interface ────────────────────────────────────────────────────

export interface JobHandler<P = unknown> {
  /** Unique job type this handler processes */
  type: string;
  /** Execute the job. Throw on failure — JobRunner handles retry scheduling. */
  run(job: Job<P>): Promise<void>;
}

// ─── Built-in Handlers ────────────────────────────────────────────────────────

/**
 * Reminder handler: surfaces due reminders to the terminal.
 *
 * Polls the ReminderStore for items whose trigger_time has passed and
 * prints a notification. The reminder is left un-completed so the user
 * can explicitly dismiss it via chat ("mark reminder done").
 */
export function reminderHandler(
  reminderStore: ReminderStore,
  telegram?: TelegramService
): JobHandler<{ reminderId?: string }> {
  return {
    type: 'reminder',
    async run(job) {
      const reminderId = (job.payload as any).reminderId as string | undefined;

      if (reminderId) {
        // Fire a specific reminder by ID
        const all = await reminderStore.getPendingReminders();
        const reminder = all.find(r => r.id === reminderId);
        if (!reminder || reminder.completed) return;

        printReminderAlert(reminder.description, reminder.triggerTime);
        if (telegram?.isConfigured()) {
          const time = reminder.triggerTime ? new Date(reminder.triggerTime).toLocaleString() : 'now';
          await telegram.sendNotification('JARVIS Reminder', `${reminder.description}\nDue: ${time}`);
        }
      } else {
        // Sweep: surface all reminders whose trigger_time has elapsed
        const now = new Date();
        const pending = await reminderStore.getPendingReminders();
        const due = pending.filter(r => {
          if (!r.triggerTime) return false;
          return new Date(r.triggerTime) <= now;
        });

        for (const r of due) {
          printReminderAlert(r.description, r.triggerTime);
          if (telegram?.isConfigured()) {
            const time = r.triggerTime ? new Date(r.triggerTime).toLocaleString() : 'now';
            await telegram.sendNotification('JARVIS Reminder', `${r.description}\nDue: ${time}`);
          }
        }
      }
    },
  };
}

function printReminderAlert(description: string, triggerTime?: string | null): void {
  const time = triggerTime ? new Date(triggerTime).toLocaleString() : 'now';
  // ANSI-safe — works in both REPL and log files
  const line = `\n🔔  [JARVIS REMINDER] ${description}  (due: ${time})\n`;
  process.stdout.write(line);
}

// ─── JobRunner ────────────────────────────────────────────────────────────────

export interface JobRunnerOptions {
  /** Poll interval in milliseconds. Default: 60_000 (1 minute) */
  pollIntervalMs?: number;
  /** How often to prune old done/failed jobs. Default: every 100 ticks */
  pruneEveryN?: number;
  /** Emit console.log diagnostics */
  verbose?: boolean;
  /** Optional async hook run at the end of each tick (and on startup) */
  onTick?: () => Promise<void> | void;
}

/**
 * Persistent background job scheduler.
 *
 * - Polls the SQLiteJobQueue every `pollIntervalMs`
 * - Dispatches due jobs to registered handlers
 * - Delegates retry scheduling (with exponential back-off) to the queue
 * - Runs in-process; for detached execution spawn with --job-worker flag
 *   (same pattern as the research tick worker)
 *
 * Usage:
 *   const runner = new JobRunner(jobQueue, [reminderHandler(reminderStore)]);
 *   runner.start();
 *   // later:
 *   runner.stop();
 */
export class JobRunner {
  private handlers = new Map<string, JobHandler>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickCount = 0;
  private readonly pollIntervalMs: number;
  private readonly pruneEveryN: number;
  private readonly verbose: boolean;
  private readonly onTick?: () => Promise<void> | void;

  constructor(
    private readonly queue: SQLiteJobQueue,
    handlers: JobHandler[],
    options: JobRunnerOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.pruneEveryN = options.pruneEveryN ?? 100;
    this.verbose = options.verbose ?? false;
    this.onTick = options.onTick;

    for (const h of handlers) {
      this.handlers.set(h.type, h);
    }
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  private ticking = false;

  start(): void {
    if (this.timer) return; // already running
    const recovered = this.queue.recoverStaleRunning();
    if (recovered > 0) this.log(`[jobs] Recovered ${recovered} stale running job(s)`);
    this.log('[jobs] JobRunner started');
    // Run immediately on boot, then on each interval
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.pollIntervalMs);
    // Keep the interval from blocking process exit when REPL closes
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.log('[jobs] JobRunner stopped');
  }

  // ─── Scheduling helpers (called by the pipeline / commands) ───────────────

  /**
   * Schedule a reminder to fire at a specific wall-clock time.
   * Pass runAt as a Date or Unix ms timestamp.
   */
  scheduleReminder(reminderId: string, runAt: Date | number): Job {
    const ts = runAt instanceof Date ? runAt.getTime() : runAt;
    return this.queue.enqueue({ type: 'reminder', payload: { reminderId }, runAt: ts });
  }

  /**
   * Schedule a reminder sweep (checks all pending reminders) at a given time.
   * Useful for a daily morning sweep if no specific time is attached.
   */
  scheduleSweep(runAt: Date | number): Job {
    const ts = runAt instanceof Date ? runAt.getTime() : runAt;
    return this.queue.enqueue({ type: 'reminder', payload: {}, runAt: ts });
  }

  // ─── Core tick ─────────────────────────────────────────────────────────────

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.tickCount++;

      // Prune old done/failed rows periodically
      if (this.tickCount % this.pruneEveryN === 0) {
        const pruned = this.queue.prune();
        if (pruned > 0) this.log(`[jobs] Pruned ${pruned} old job(s)`);
      }

      // Drain all due jobs in this tick
      let job: Job | null;
      while ((job = this.queue.claimNext()) !== null) {
        await this.dispatch(job);
      }

      if (this.onTick) {
        try {
          await this.onTick();
        } catch (err: any) {
          this.log(`[jobs] ⚠️  onTick hook error: ${err?.message ?? String(err)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async dispatch(job: Job): Promise<void> {
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.log(`[jobs] ⚠️  No handler for job type "${job.type}" — marking failed`);
      this.queue.markFailed(job.id, `No registered handler for type "${job.type}"`);
      return;
    }

    this.log(`[jobs] ▶ Running job ${job.id} (${job.type}, attempt ${job.attempts + 1}/${job.maxAttempts})`);

    try {
      await handler.run(job);
      this.queue.markDone(job.id);
      this.log(`[jobs] ✓ Job ${job.id} done`);
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      this.queue.markFailed(job.id, msg);
      this.log(`[jobs] ✗ Job ${job.id} failed: ${msg}`);
    }
  }

  private log(msg: string): void {
    if (this.verbose || process.env.JARVIS_JOB_DEBUG === 'true') {
      console.log(msg);
    }
  }
}
