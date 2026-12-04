/**
 * CliAudioPlayer.ts — Bounded streaming TTS synthesizer & ordered audio player.
 *
 * Runs a two-stage producer/consumer pipeline:
 *   - Producer (synthesis): calls Voicebox/LuxTTS sequentially (maxConcurrent = 1
 *     by default so M2 16 GB unified memory isn't thrashed).
 *   - Consumer (playback): spawns macOS `afplay` on each WAV chunk in strict
 *     order, overlapping synthesis of chunk N+1 with playback of chunk N.
 *   - Supports instant `stop()` barge-in: aborts in-flight HTTP requests, kills
 *     the active `afplay` process, and cleans up temporary WAV files.
 */

import { spawn } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type SynthesizerFn = (text: string, signal: AbortSignal) => Promise<Buffer>;
export type PlayFileFn = (filePath: string, signal: AbortSignal) => Promise<void>;

export interface CliAudioPlayerOptions {
  synthesizer: SynthesizerFn;
  playFile?: PlayFileFn;
  maxConcurrentSynth?: number;
  onFirstAudio?: () => void;
  onChunkError?: (err: Error, text: string) => void;
}

interface QueueItem {
  id: number;
  text: string;
  status: 'pending' | 'synthesizing' | 'ready' | 'playing' | 'done' | 'failed';
  wavPath?: string;
}

/**
 * Plays a WAV file on macOS via built-in `afplay`.
 * Kills the child process immediately if `signal` aborts.
 */
export function playWavWithAfplay(filePath: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const child = spawn('afplay', [filePath], { stdio: 'ignore' });
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill('SIGTERM');
      } catch {
        /* process may already have exited */
      }
      resolve();
    };

    signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0 || signal.aborted) {
        resolve();
      } else {
        reject(new Error(`afplay exited with code ${code}`));
      }
    });
  });
}

export class CliAudioPlayer {
  private readonly synthesizer: SynthesizerFn;
  private readonly playFile: PlayFileFn;
  private readonly maxConcurrentSynth: number;
  private readonly onFirstAudio?: () => void;
  private readonly onChunkError?: (err: Error, text: string) => void;

  private queue: QueueItem[] = [];
  private nextId = 1;
  private playCursor = 0;
  private activeSynth = 0;
  private isPlaying = false;
  private firstAudioFired = false;
  private turnController = new AbortController();
  private idleResolvers: Array<() => void> = [];

  constructor(options: CliAudioPlayerOptions) {
    this.synthesizer = options.synthesizer;
    this.playFile = options.playFile ?? playWavWithAfplay;
    this.maxConcurrentSynth = Math.max(1, options.maxConcurrentSynth ?? 1);
    this.onFirstAudio = options.onFirstAudio;
    this.onChunkError = options.onChunkError;
  }

  /**
   * Resets state for a new assistant turn (call before streaming begins).
   */
  beginTurn(): void {
    this.stop();
    this.turnController = new AbortController();
    this.firstAudioFired = false;
  }

  /**
   * Enqueues a spoken text chunk for synthesis and ordered playback.
   */
  enqueue(text: string): void {
    const clean = text.trim();
    if (!clean || this.turnController.signal.aborted) return;

    this.queue.push({
      id: this.nextId++,
      text: clean,
      status: 'pending',
    });

    this.pumpSynthesis();
    this.pumpPlayback();
  }

  hasPendingWork(): boolean {
    return this.playCursor < this.queue.length || this.activeSynth > 0 || this.isPlaying;
  }

  /**
   * Waits until all currently enqueued chunks have finished synthesizing & playing
   * (or until stop() is called).
   */
  waitForIdle(): Promise<void> {
    if (!this.hasPendingWork()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  /**
   * Immediately interrupts active playback, aborts in-flight synthesis calls,
   * and deletes any queued temporary WAV files.
   */
  stop(): void {
    this.turnController.abort();
    const toDelete = this.queue
      .map((item) => item.wavPath)
      .filter((p): p is string => Boolean(p));

    this.queue = [];
    this.playCursor = 0;
    this.activeSynth = 0;
    this.isPlaying = false;

    for (const filePath of toDelete) {
      void unlink(filePath).catch(() => undefined);
    }

    this.resolveIdleWaiters();
  }

  private pumpSynthesis(): void {
    const signal = this.turnController.signal;
    if (signal.aborted) return;

    while (this.activeSynth < this.maxConcurrentSynth) {
      const nextItem = this.queue.find((item) => item.status === 'pending');
      if (!nextItem) break;

      nextItem.status = 'synthesizing';
      this.activeSynth++;
      void this.runSynthesis(nextItem, signal);
    }
  }

  private async runSynthesis(item: QueueItem, signal: AbortSignal): Promise<void> {
    try {
      const wavBuffer = await this.synthesizer(item.text, signal);
      if (signal.aborted) return;

      const wavPath = join(tmpdir(), `jarvis-tts-${process.pid}-${item.id}-${Date.now()}.wav`);
      await writeFile(wavPath, wavBuffer);

      if (signal.aborted) {
        void unlink(wavPath).catch(() => undefined);
        return;
      }

      item.wavPath = wavPath;
      item.status = 'ready';
    } catch (err) {
      if (!signal.aborted) {
        item.status = 'failed';
        const error = err instanceof Error ? err : new Error(String(err));
        this.onChunkError?.(error, item.text);
      }
    } finally {
      if (!signal.aborted) {
        this.activeSynth = Math.max(0, this.activeSynth - 1);
        this.pumpSynthesis();
        this.pumpPlayback();
        this.checkIdle();
      }
    }
  }

  private pumpPlayback(): void {
    const signal = this.turnController.signal;
    if (signal.aborted || this.isPlaying) return;

    while (this.playCursor < this.queue.length) {
      const current = this.queue[this.playCursor];
      if (current.status === 'failed' || current.status === 'done') {
        this.playCursor++;
        continue;
      }
      if (current.status !== 'ready' || !current.wavPath) {
        // Still pending/synthesizing — preserve strict order and wait
        return;
      }

      current.status = 'playing';
      this.isPlaying = true;
      void this.runPlayback(current, signal);
      return;
    }

    this.checkIdle();
  }

  private async runPlayback(item: QueueItem, signal: AbortSignal): Promise<void> {
    const wavPath = item.wavPath!;
    try {
      if (!this.firstAudioFired && !signal.aborted) {
        this.firstAudioFired = true;
        this.onFirstAudio?.();
      }
      await this.playFile(wavPath, signal);
    } catch (err) {
      if (!signal.aborted) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.onChunkError?.(error, item.text);
      }
    } finally {
      item.status = 'done';
      item.wavPath = undefined;
      void unlink(wavPath).catch(() => undefined);

      if (!signal.aborted) {
        this.isPlaying = false;
        this.playCursor++;
        this.pumpPlayback();
        this.checkIdle();
      }
    }
  }

  private checkIdle(): void {
    if (!this.hasPendingWork()) {
      this.resolveIdleWaiters();
    }
  }

  private resolveIdleWaiters(): void {
    if (this.idleResolvers.length === 0) return;
    const waiters = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
