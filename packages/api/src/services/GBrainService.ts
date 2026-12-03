import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export interface GBrainQueryOptions {
  limit?: number;
  detail?: 'low' | 'medium' | 'high';
  tokenBudget?: number;
}

export interface GBrainRememberOptions {
  entity?: string;
  provenance?: string;
  kind?: string;
  contentOrigin?: 'user_said' | 'tool_output' | 'inferred';
  ttl?: string;
}

export interface GBrainCaptureOptions {
  slug?: string;
  type?: string;
}

export type GBrainToolCaller = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Strips leading non-JSON CLI banners (e.g. `JUST_UPGRADED ...`) and formats
 * `gbrain query` / `recall` output into concise cited markdown.
 */
export function formatGBrainToolResult(raw: unknown): string {
  if (raw == null) return '';

  let parsed: any = raw;
  if (typeof raw === 'string') {
    const cleaned = raw
      .split(/\r?\n/)
      .filter((line) => !/^JUST_UPGRADED\b/.test(line.trim()))
      .join('\n')
      .trim();
    if (!cleaned) return '';

    const firstJsonIdx = cleaned.search(/[\[{]/);
    if (firstJsonIdx >= 0) {
      try {
        parsed = JSON.parse(cleaned.slice(firstJsonIdx));
      } catch {
        return cleaned;
      }
    } else {
      return cleaned;
    }
  }

  // Handle MCP content array wrapper: { content: [{ type: 'text', text: '...' }] }
  if (Array.isArray(parsed?.content)) {
    const textParts = parsed.content
      .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
      .map((c: any) => c.text);
    if (textParts.length > 0) {
      return formatGBrainToolResult(textParts.join('\n'));
    }
  }

  const rows: any[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.results)
      ? parsed.results
      : Array.isArray(parsed?.matches)
        ? parsed.matches
        : Array.isArray(parsed?.pages)
          ? parsed.pages
          : [];
  const facts: any[] = Array.isArray(parsed?.facts) ? parsed.facts : [];

  const lines: string[] = [];
  for (const row of rows) {
    const title = row.title || row.slug || 'Untitled';
    const slug = row.slug ? ` (\`${row.slug}\`)` : '';
    const body = (row.snippet || row.compiled_truth || row.content || row.text || row.fact || '')
      .toString()
      .replace(/\s+/g, ' ')
      .trim();
    if (body) {
      lines.push(`- **${title}**${slug}: ${body}`);
    } else if (row.slug || row.title) {
      lines.push(`- **${title}**${slug}`);
    }
  }

  for (const fact of facts) {
    const text = (fact.fact || fact.content || fact.text || '').toString().trim();
    const entity = fact.entity ? ` [${fact.entity}]` : '';
    if (text) lines.push(`- Fact${entity}: ${text}`);
  }

  if (lines.length > 0) return lines.join('\n');
  if (Array.isArray(parsed) || parsed?.results || parsed?.matches || parsed?.pages || parsed?.facts) {
    return '';
  }
  return typeof raw === 'string' ? raw : JSON.stringify(parsed);
}

/**
 * Persistent MCP stdio client for `gbrain serve`.
 * Keeps one warm connection to GBrain (eliminating per-turn cold starts and
 * lock contention) with automatic reconnect and timeout protection.
 */
export class GBrainService {
  private child: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private buffer = '';
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly customCaller?: GBrainToolCaller;
  private readonly rpcTimeoutMs: number;
  private readonly initTimeoutMs: number;

  constructor(options?: { toolCaller?: GBrainToolCaller; rpcTimeoutMs?: number; initTimeoutMs?: number }) {
    this.customCaller = options?.toolCaller;
    this.rpcTimeoutMs = options?.rpcTimeoutMs ?? 8000;
    this.initTimeoutMs = options?.initTimeoutMs ?? 25000;
  }

  /** Returns true if the persistent MCP connection is warm and ready (or mocked). */
  isReady(): boolean {
    return Boolean(this.customCaller || (this.child && this.initialized));
  }

  /** Starts `gbrain serve` in the background without blocking the caller. */
  warmUp(): void {
    if (this.isReady() || this.initPromise) return;
    this.ensureConnected().catch((err) => {
      console.warn(`[gbrain] Background MCP warm-up failed (will use CLI fallback): ${err}`);
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.customCaller) return;
    if (this.child && this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const child = spawn('gbrain', ['serve', '--surface', 'starter'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      this.buffer = '';

      child.stdout.on('data', (chunk: Buffer) => {
        this.buffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) !== -1) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
              const entry = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              clearTimeout(entry.timer);
              if (msg.error) {
                entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
              } else {
                entry.resolve(msg.result);
              }
            }
          } catch {
            // Ignore non-JSON log lines on stdout
          }
        }
      });

      const cleanup = (reason: string) => {
        this.initialized = false;
        this.child = null;
        this.initPromise = null;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
          this.pending.delete(id);
        }
      };

      child.on('error', (err) => cleanup(`gbrain serve error: ${err.message}`));
      child.on('close', (code) => cleanup(`gbrain serve exited with code ${code}`));

      await this.sendRpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'jarvis', version: '1.0.0' },
      }, this.initTimeoutMs);
      this.sendNotification('notifications/initialized', {});
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs = this.rpcTimeoutMs): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(new Error('gbrain serve process is not running'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`gbrain MCP RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.customCaller) {
      return this.customCaller(name, args);
    }
    await this.ensureConnected();
    return this.sendRpc('tools/call', { name, arguments: args });
  }

  async query(query: string, opts?: GBrainQueryOptions): Promise<string> {
    const res = await this.callTool('query', {
      query,
      limit: opts?.limit ?? 5,
      detail: opts?.detail ?? 'low',
      token_budget: opts?.tokenBudget ?? 1500,
    });
    return formatGBrainToolResult(res);
  }

  async remember(fact: string, opts?: GBrainRememberOptions): Promise<void> {
    await this.callTool('remember', {
      fact,
      entity: opts?.entity ?? 'user',
      provenance: opts?.provenance ?? 'jarvis-chat',
      kind: opts?.kind ?? 'fact',
      content_origin: opts?.contentOrigin ?? 'inferred',
      ...(opts?.ttl ? { ttl: opts.ttl } : {}),
    });
  }

  async recall(entity?: string, query?: string): Promise<string> {
    const res = await this.callTool('recall', {
      ...(entity ? { entity } : {}),
      ...(query ? { query } : {}),
    });
    return formatGBrainToolResult(res);
  }

  async forget(factId: string): Promise<void> {
    await this.callTool('forget', { fact_id: factId });
  }

  async capture(content: string, opts?: GBrainCaptureOptions): Promise<void> {
    await this.callTool('capture', {
      content,
      ...(opts?.slug ? { slug: opts.slug } : {}),
      ...(opts?.type ? { type: opts.type } : {}),
    });
  }

  close(): void {
    if (this.child) {
      try { this.child.kill('SIGTERM'); } catch {}
      this.child = null;
    }
    this.initialized = false;
  }
}
