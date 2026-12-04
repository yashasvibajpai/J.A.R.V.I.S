/**
 * VoiceboxClient.ts — Lightweight Voicebox HTTP client for LuxTTS & Whisper STT.
 *
 * Designed for low-latency chunked synthesis on Apple Silicon:
 *   - Probes /openapi.json once to detect direct streaming endpoints when available.
 *   - Falls back cleanly to POST /generate + fast adaptive polling (150ms–400ms)
 *     instead of the legacy 2000ms polling loop.
 *   - Supports AbortSignal cancellation for instant CLI/UI barge-in.
 */

export type SynthesisStrategy = 'generate-stream' | 'generate-poll';

export interface VoiceboxConfig {
  baseUrl?: string;
  profileId?: string;
  hfToken?: string;
  engine?: string;
  pollInitialMs?: number;
  pollMaxMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface VoiceboxCapabilities {
  reachable: boolean;
  baseUrl: string;
  strategy: SynthesisStrategy;
  endpoints: string[];
  error?: string;
}

/** Abort-aware sleep helper for fast polling loops. */
async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveVoiceboxBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VOICEBOX_USE_LOCAL === 'true') {
    return 'http://127.0.0.1:17493';
  }
  return (env.VOICEBOX_URL || '').replace(/\/+$/, '');
}

export class VoiceboxClient {
  private readonly baseUrl: string;
  private readonly profileId: string;
  private readonly hfToken?: string;
  private readonly engine: string;
  private readonly pollInitialMs: number;
  private readonly pollMaxMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private strategy: SynthesisStrategy = 'generate-poll';
  private probed = false;

  constructor(config: VoiceboxConfig = {}) {
    this.baseUrl = (config.baseUrl ?? resolveVoiceboxBaseUrl()).replace(/\/+$/, '');
    this.profileId = config.profileId ?? process.env.VOICEBOX_PROFILE_ID ?? '';
    this.hfToken = config.hfToken ?? process.env.VOICEBOX_HF_TOKEN;
    this.engine = config.engine ?? 'luxtts';
    this.pollInitialMs = config.pollInitialMs ?? 150;
    this.pollMaxMs = config.pollMaxMs ?? 400;
    this.timeoutMs = config.timeoutMs ?? 90_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getProfileId(): string {
    return this.profileId;
  }

  getEngine(): string {
    return this.engine;
  }

  getStrategy(): SynthesisStrategy {
    return this.strategy;
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.profileId);
  }

  private authHeaders(): Record<string, string> {
    return this.hfToken ? { Authorization: `Bearer ${this.hfToken}` } : {};
  }

  /**
   * Probes Voicebox /openapi.json (with a short timeout) to verify reachability
   * and discover whether a direct streaming synthesis route is supported.
   */
  async probeCapabilities(signal?: AbortSignal): Promise<VoiceboxCapabilities> {
    if (!this.baseUrl) {
      return {
        reachable: false,
        baseUrl: '',
        strategy: this.strategy,
        endpoints: [],
        error: 'Voicebox URL is not configured (set VOICEBOX_USE_LOCAL=true or VOICEBOX_URL).',
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/openapi.json`, {
        headers: this.authHeaders(),
        signal: controller.signal,
      });

      if (res.ok) {
        const schema = (await res.json()) as { paths?: Record<string, unknown> };
        const endpoints = Object.keys(schema.paths ?? {});
        if (endpoints.includes('/generate/stream')) {
          this.strategy = 'generate-stream';
        } else {
          this.strategy = 'generate-poll';
        }
        this.probed = true;
        return {
          reachable: true,
          baseUrl: this.baseUrl,
          strategy: this.strategy,
          endpoints,
        };
      }

      // Fallback reachability check if OpenAPI docs are disabled
      const healthRes = await this.fetchImpl(`${this.baseUrl}/health`, {
        headers: this.authHeaders(),
        signal: controller.signal,
      });
      this.probed = true;
      return {
        reachable: healthRes.ok,
        baseUrl: this.baseUrl,
        strategy: this.strategy,
        endpoints: [],
        error: healthRes.ok ? undefined : `Voicebox responded with HTTP ${healthRes.status}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        reachable: false,
        baseUrl: this.baseUrl,
        strategy: this.strategy,
        endpoints: [],
        error: message,
      };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Synthesizes a text chunk into a WAV audio buffer using the configured cloned profile.
   */
  async synthesize(
    text: string,
    options: { signal?: AbortSignal; profileId?: string; engine?: string } = {}
  ): Promise<Buffer> {
    const clean = text.trim();
    if (!clean) {
      throw new Error('Cannot synthesize empty text.');
    }
    if (!this.baseUrl) {
      throw new Error('Voicebox URL is not configured.');
    }
    const profileId = options.profileId ?? this.profileId;
    if (!profileId) {
      throw new Error('VOICEBOX_PROFILE_ID is not configured.');
    }
    const engine = options.engine ?? this.engine;

    if (!this.probed) {
      // Best-effort probe; never blocks synthesis if OpenAPI is unavailable.
      await this.probeCapabilities(options.signal).catch(() => undefined);
    }

    if (this.strategy === 'generate-stream') {
      try {
        return await this.synthesizeViaStream(clean, profileId, engine, options.signal);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('HTTP 404') || msg.includes('HTTP 405') || msg.includes('HTTP 422')) {
          this.strategy = 'generate-poll';
        } else {
          throw err;
        }
      }
    }

    return this.synthesizeViaPoll(clean, profileId, engine, options.signal);
  }

  private async synthesizeViaStream(
    text: string,
    profileId: string,
    engine: string,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const res = await this.fetchImpl(`${this.baseUrl}/generate/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders(),
      },
      body: JSON.stringify({ profile_id: profileId, text, engine }),
      signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Voicebox /generate/stream failed (HTTP ${res.status}): ${detail}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
      throw new Error('Voicebox /generate/stream returned an empty audio buffer.');
    }
    return Buffer.from(arrayBuffer);
  }

  private async synthesizeViaPoll(
    text: string,
    profileId: string,
    engine: string,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const genRes = await this.fetchImpl(`${this.baseUrl}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders(),
      },
      body: JSON.stringify({ profile_id: profileId, text, engine }),
      signal,
    });

    const genData = (await genRes.json().catch(() => ({}))) as {
      id?: string;
      detail?: Array<{ msg?: string }>;
    };
    if (!genRes.ok || !genData.id) {
      const reason = genData.detail?.[0]?.msg || JSON.stringify(genData);
      throw new Error(`Voicebox /generate failed (HTTP ${genRes.status}): ${reason}`);
    }

    const generationId = genData.id;
    const deadline = Date.now() + this.timeoutMs;
    let pollDelay = this.pollInitialMs;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const audioRes = await this.fetchImpl(`${this.baseUrl}/audio/${generationId}`, {
        headers: this.authHeaders(),
        signal,
      });

      if (audioRes.ok) {
        const arrayBuffer = await audioRes.arrayBuffer();
        if (arrayBuffer.byteLength > 0) {
          return Buffer.from(arrayBuffer);
        }
      } else if (audioRes.status === 404 || audioRes.status === 400) {
        const errBody = await audioRes.text().catch(() => '');
        throw new Error(`Voicebox audio fetch failed (HTTP ${audioRes.status}): ${errBody}`);
      }

      await sleepAbortable(pollDelay, signal);
      pollDelay = Math.min(this.pollMaxMs, Math.round(pollDelay * 1.35));
    }

    throw new Error(`Timed out waiting for Voicebox audio generation (${generationId}).`);
  }

  /**
   * Sends an audio buffer to Voicebox /transcribe (Whisper STT).
   */
  async transcribe(
    audioBuffer: Buffer,
    filename: string = 'recording.wav',
    mimeType: string = 'audio/wav',
    signal?: AbortSignal
  ): Promise<string> {
    if (!this.baseUrl) {
      throw new Error('Voicebox URL is not configured.');
    }
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([new Uint8Array(audioBuffer)], { type: mimeType }),
      filename
    );

    const res = await this.fetchImpl(`${this.baseUrl}/transcribe`, {
      method: 'POST',
      body: formData,
      headers: this.authHeaders(),
      signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      text?: string;
      detail?: Array<{ msg?: string }>;
    };
    if (!res.ok) {
      throw new Error(data.detail?.[0]?.msg || JSON.stringify(data));
    }
    return (data.text ?? '').trim();
  }
}
