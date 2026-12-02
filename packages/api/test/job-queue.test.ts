import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SQLiteJobQueue } from '../src/stores/SQLiteJobQueue.js';
import { JobRunner, reminderHandler } from '../src/engine/JobRunner.js';
import type { Reminder, ReminderStore } from '@jarvis/shared';

test('SQLiteJobQueue - Lifecycle and Retries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-job-queue-'));
  const queue = new SQLiteJobQueue(join(directory, 'jobs.db'));

  t.after(async () => {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  });

  await t.test('enqueues and claims due jobs in FIFO order', () => {
    const job1 = queue.enqueue({ type: 'reminder', payload: { test: 1 }, runAt: Date.now() - 1000 });
    const job2 = queue.enqueue({ type: 'reminder', payload: { test: 2 }, runAt: Date.now() - 500 });
    const futureJob = queue.enqueue({ type: 'reminder', payload: { test: 3 }, runAt: Date.now() + 100_000 });

    assert.equal(queue.pendingCount(), 3);

    const claimed1 = queue.claimNext();
    assert.ok(claimed1);
    assert.equal(claimed1.id, job1.id);
    assert.equal(claimed1.status, 'running');

    const claimed2 = queue.claimNext();
    assert.ok(claimed2);
    assert.equal(claimed2.id, job2.id);

    // future job should not be claimed yet
    const claimed3 = queue.claimNext();
    assert.equal(claimed3, null);

    queue.markDone(job1.id);
    const updated1 = queue.getJob(job1.id);
    assert.equal(updated1?.status, 'done');
  });

  await t.test('handles retries with backoff and marks failed when maxAttempts exceeded', () => {
    const job = queue.enqueue({ type: 'reminder', payload: { fail: true }, runAt: Date.now() - 100, maxAttempts: 2 });

    const claimed = queue.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.id, job.id);

    // First failure - should be rescheduled
    queue.markFailed(job.id, 'Network timeout');
    const retry1 = queue.getJob(job.id);
    assert.ok(retry1);
    assert.equal(retry1.attempts, 1);
    assert.equal(retry1.status, 'pending');
    assert.ok(retry1.runAt > Date.now()); // backoff applied
    assert.equal(retry1.lastError, 'Network timeout');

    // Second failure - should hit maxAttempts and mark 'failed'
    queue.markFailed(job.id, 'Fatal error');
    const retry2 = queue.getJob(job.id);
    assert.ok(retry2);
    assert.equal(retry2.attempts, 2);
    assert.equal(retry2.status, 'failed');
    assert.equal(retry2.lastError, 'Fatal error');
  });

  await t.test('prunes completed and failed jobs older than retention window', async () => {
    // Ensure timestamp advances slightly beyond updated_at
    await new Promise((resolve) => setTimeout(resolve, 5));
    const pruned = queue.prune(0);
    // Should have pruned the done and failed jobs from earlier tests
    assert.ok(pruned >= 2);
  });
});

test('JobRunner - Execution and reminder handler integration', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-job-runner-'));
  const queue = new SQLiteJobQueue(join(directory, 'jobs.db'));

  const pendingReminders: Reminder[] = [
    {
      id: 'rem-1',
      description: 'Review system alerts',
      triggerTime: new Date(Date.now() - 5000).toISOString(),
      completed: false,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'rem-2',
      description: 'Future meeting',
      triggerTime: new Date(Date.now() + 300_000).toISOString(),
      completed: false,
      createdAt: new Date().toISOString(),
    },
  ];

  const mockReminderStore: ReminderStore = {
    getPendingReminders: async () => pendingReminders,
    createReminder: async (r) => ({ ...r, id: 'rem-new', createdAt: new Date().toISOString() }),
    updateReminder: async (id, u) => ({ id, description: '', completed: true, createdAt: '', ...u }),
    deleteReminder: async () => true,
  };

  const executedJobs: string[] = [];
  const customHandler = {
    type: 'test_task',
    run: async (job: any) => {
      executedJobs.push(job.id);
    },
  };

  const runner = new JobRunner(queue, [reminderHandler(mockReminderStore), customHandler], {
    pollIntervalMs: 50,
  });

  t.after(async () => {
    runner.stop();
    queue.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Schedule a custom task and a reminder sweep
  const testJob = queue.enqueue({ type: 'test_task' as any, payload: { foo: 'bar' }, runAt: Date.now() - 100 });
  runner.scheduleReminder('rem-1', Date.now() - 100);

  runner.start();

  // Wait a short time for the tick to process
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.ok(executedJobs.includes(testJob.id));
  const doneTestJob = queue.getJob(testJob.id);
  assert.equal(doneTestJob?.status, 'done');
});
