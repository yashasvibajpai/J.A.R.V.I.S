/**
 * CliVoiceSession.ts — Coordinates streaming Voice Mode inside JARVIS CLI.
 *
 * Ties together:
 *   - VoiceboxClient (capability probe, fast LuxTTS synthesis, Whisper STT)
 *   - SpeechTextProcessor (strips <think>, code/tool fences, Markdown; chunks sentences)
 *   - CliAudioPlayer (bounded synthesis + ordered macOS `afplay` playback)
 *   - Optional `/mic` capture via `ffmpeg` (avfoundation) or `rec` (sox)
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type readline from 'node:readline/promises';
import { CliAudioPlayer } from './CliAudioPlayer.js';
import { SpeechTextProcessor, sanitizeForSpeech } from './SpeechTextProcessor.js';
import { VoiceboxClient, type VoiceboxCapabilities } from './VoiceboxClient.js';

export interface CliVoiceSessionOptions {
  voicebox?: VoiceboxClient;
  processor?: SpeechTextProcessor;
  player?: CliAudioPlayer;
  onTtfa?: (ms: number) => void;
  onError?: (err: Error, chunkText: string) => void;
}

export class CliVoiceSession {
  readonly voicebox: VoiceboxClient;
  readonly processor: SpeechTextProcessor;
  readonly player: CliAudioPlayer;

  private enabled = false;
  private turnStartMs = 0;
  private lastTtfaMs: number | null = null;
  private lastCapabilities: VoiceboxCapabilities | null = null;
  private chunksEnqueued = 0;

  constructor(options: CliVoiceSessionOptions = {}) {
    this.voicebox = options.voicebox ?? new VoiceboxClient();
    this.processor = options.processor ?? new SpeechTextProcessor();

    this.player =
      options.player ??
      new CliAudioPlayer({
        synthesizer: (text, signal) => this.voicebox.synthesize(text, { signal }),
        maxConcurrentSynth: 1,
        onFirstAudio: () => {
          if (this.turnStartMs > 0) {
            this.lastTtfaMs = Date.now() - this.turnStartMs;
            options.onTtfa?.(this.lastTtfaMs);
          }
        },
        onChunkError: (err, chunkText) => {
          if (options.onError) {
            options.onError(err, chunkText);
          } else {
            console.warn(`[voice] TTS chunk failed (${chunkText.slice(0, 32)}...): ${err.message}`);
          }
        },
      });
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getLastTtfaMs(): number | null {
    return this.lastTtfaMs;
  }

  getLastCapabilities(): VoiceboxCapabilities | null {
    return this.lastCapabilities;
  }

  async setEnabled(on: boolean): Promise<VoiceboxCapabilities | null> {
    if (!on) {
      this.enabled = false;
      this.stop();
      return null;
    }

    if (!this.voicebox.isConfigured()) {
      throw new Error(
        'Voicebox is not configured. Set VOICEBOX_USE_LOCAL=true (or VOICEBOX_URL) and VOICEBOX_PROFILE_ID in .env.'
      );
    }

    this.enabled = true;
    const caps = await this.voicebox.probeCapabilities();
    this.lastCapabilities = caps;
    return caps;
  }

  async refreshStatus(): Promise<VoiceboxCapabilities> {
    const caps = await this.voicebox.probeCapabilities();
    this.lastCapabilities = caps;
    return caps;
  }

  beginTurn(): void {
    this.processor.reset();
    this.player.beginTurn();
    this.turnStartMs = Date.now();
    this.lastTtfaMs = null;
    this.chunksEnqueued = 0;
  }

  pushToken(rawChunk: string): void {
    if (!this.enabled || !rawChunk) return;
    const chunks = this.processor.push(rawChunk);
    for (const chunk of chunks) {
      this.chunksEnqueued++;
      this.player.enqueue(chunk);
    }
  }

  endStream(): void {
    if (!this.enabled) return;
    const remaining = this.processor.flush();
    for (const chunk of remaining) {
      this.chunksEnqueued++;
      this.player.enqueue(chunk);
    }
  }

  speakNotice(text: string): void {
    if (!this.enabled) return;
    const clean = sanitizeForSpeech(text);
    if (!clean) return;
    if (!this.player.hasPendingWork() && this.chunksEnqueued === 0) {
      this.beginTurn();
    }
    this.chunksEnqueued++;
    this.player.enqueue(clean);
  }

  stop(): void {
    this.processor.reset();
    this.player.stop();
  }

  hasPendingAudio(): boolean {
    return this.enabled && this.player.hasPendingWork();
  }

  /**
   * Waits for queued audio playback to finish, allowing the user to press Enter
   * to interrupt/skip immediately.
   */
  async waitForPlayback(rl?: readline.Interface, statusLabel?: string): Promise<boolean> {
    if (!this.enabled || !this.player.hasPendingWork()) {
      return false;
    }

    if (!rl || !process.stdin.isTTY) {
      await this.player.waitForIdle();
      return false;
    }

    const abortSkipPrompt = new AbortController();
    let skipped = false;

    const label = statusLabel ?? '🔊 Speaking... press Enter to skip';
    process.stdout.write(`${label}`);

    const skipPromise = rl
      .question('', { signal: abortSkipPrompt.signal })
      .then(() => {
        skipped = true;
        this.stop();
      })
      .catch(() => {
        /* aborted when playback completed naturally */
      });

    await Promise.race([this.player.waitForIdle(), skipPromise]);
    abortSkipPrompt.abort();

    // Clear the inline status hint cleanly
    process.stdout.write('\r\x1b[K');
    return skipped;
  }

  /**
   * Captures microphone audio using `rec` (sox) or `ffmpeg` (macOS avfoundation)
   * until the user presses Enter, then transcribes via Voicebox /transcribe.
   */
  async recordAndTranscribe(rl: readline.Interface): Promise<string> {
    if (!this.voicebox.getBaseUrl()) {
      throw new Error('Voicebox URL is not configured.');
    }

    const recorder = detectMicRecorder();
    if (!recorder) {
      throw new Error('No CLI audio recorder found. Install `ffmpeg` or `sox` (rec) to use /mic.');
    }

    const wavPath = join(tmpdir(), `jarvis-mic-${process.pid}-${Date.now()}.wav`);
    const args =
      recorder === 'rec'
        ? ['-q', '-c', '1', '-r', '16000', '-b', '16', wavPath]
        : ['-y', '-loglevel', 'error', '-f', 'avfoundation', '-i', ':0', '-ac', '1', '-ar', '16000', wavPath];

    const child = spawn(recorder, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });

    const exitPromise = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });

    try {
      await rl.question('🎙️  Recording... press Enter to stop ');

      // Gracefully finalize WAV header
      if (recorder === 'ffmpeg' && child.stdin?.writable) {
        child.stdin.write('q\n');
        child.stdin.end();
      } else {
        child.kill('SIGINT');
      }

      await exitPromise;
      const wavBuffer = await readFile(wavPath);
      if (wavBuffer.length <= 44) {
        throw new Error(stderr.trim() || 'Captured empty audio recording.');
      }

      return await this.voicebox.transcribe(wavBuffer, 'mic.wav', 'audio/wav');
    } finally {
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      await unlink(wavPath).catch(() => undefined);
    }
  }
}

function detectMicRecorder(): 'rec' | 'ffmpeg' | null {
  for (const bin of ['rec', 'ffmpeg'] as const) {
    const check = spawnSync('which', [bin], { stdio: 'ignore' });
    if (check.status === 0) return bin;
  }
  return null;
}
