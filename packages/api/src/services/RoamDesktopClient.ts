import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { RoamValidatedStep, ScreenSnapshot } from '../engine/RoamEngine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface RoamDesktopStatus {
  screenRecordingGranted: boolean;
  accessibilityGranted: boolean;
  selectedWindow: { windowId: string; windowTitle: string; appName: string } | null;
}

export interface PickWindowResult {
  cancelled?: boolean;
  windowId?: string;
  windowTitle?: string;
  appName?: string;
}

export type DesktopRpcCaller = (method: string, params?: Record<string, unknown>) => Promise<any>;

export function resolveDesktopHelperPath(): string | null {
  const candidates = [
    resolve(__dirname, '../../../../packages/desktop-macos/dist/JarvisRoam.app/Contents/MacOS/JarvisRoam'),
    resolve(__dirname, '../../../desktop-macos/dist/JarvisRoam.app/Contents/MacOS/JarvisRoam'),
    resolve(process.cwd(), 'packages/desktop-macos/dist/JarvisRoam.app/Contents/MacOS/JarvisRoam'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Private stdio JSON-RPC client for the `JarvisRoam.app` macOS companion.
 * Starts on demand, emits overlay button/window events, and tears down cleanly on exit.
 */
export class RoamDesktopClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly customRpc?: DesktopRpcCaller;
  private readonly helperPath: string | null;

  constructor(opts?: { rpcCaller?: DesktopRpcCaller; helperPath?: string | null }) {
    super();
    this.customRpc = opts?.rpcCaller;
    this.helperPath = opts?.helperPath !== undefined ? opts.helperPath : resolveDesktopHelperPath();
  }

  isAvailable(): boolean {
    if (this.customRpc) return true;
    return process.platform === 'darwin' && Boolean(this.helperPath && existsSync(this.helperPath));
  }

  private ensureRunning(): void {
    if (this.customRpc || this.child) return;
    if (!this.helperPath || !existsSync(this.helperPath)) {
      throw new Error('JarvisRoam.app helper not built. Run: pnpm --filter @jarvis/desktop-macos build');
    }

    const child = spawn(this.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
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
          if (typeof msg.event === 'string') {
            this.emit(msg.event, msg);
            continue;
          }
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || 'Desktop helper error'));
            } else {
              entry.resolve(msg.result);
            }
          }
        } catch {
          // Ignore malformed stdout lines
        }
      }
    });

    const teardown = (reason: string) => {
      this.child = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
      this.emit('disconnect', reason);
    };

    child.on('error', (err) => teardown(`Desktop helper error: ${err.message}`));
    child.on('close', (code) => teardown(`Desktop helper exited (code ${code})`));
  }

  private call(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    if (this.customRpc) {
      return this.customRpc(method, params);
    }
    this.ensureRunning();
    return new Promise((resolvePromise, reject) => {
      if (!this.child) {
        reject(new Error('Desktop helper is not running'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Desktop helper '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async status(): Promise<RoamDesktopStatus> {
    return this.call('status');
  }

  async setState(state: 'idle' | 'capturing' | 'thinking' | 'wait' | 'done' | 'ask', caption?: string): Promise<void> {
    await this.call('set_state', { state, ...(caption ? { caption } : {}) });
  }

  async pickWindow(): Promise<PickWindowResult> {
    // Modal NSAlert picker — allow generous user interaction time
    return this.call('pick_window', {}, 120_000);
  }

  async capture(): Promise<ScreenSnapshot> {
    const res = await this.call('capture', {}, 15_000);
    return {
      capture: res.capture,
      axCandidates: Array.isArray(res.axCandidates) ? res.axCandidates : [],
      image: res.imageBase64
        ? { mimeType: 'image/png', dataBase64: res.imageBase64 }
        : undefined,
    };
  }

  async showOverlay(step: RoamValidatedStep): Promise<void> {
    await this.call('show_overlay', {
      caption: step.caption,
      state: step.state,
      highlight: step.highlight
        ? {
            x: step.highlight.screenRect.x,
            y: step.highlight.screenRect.y,
            width: step.highlight.screenRect.width,
            height: step.highlight.screenRect.height,
            label: step.highlight.label,
          }
        : null,
      annotations: step.annotations ?? [],
    });
  }

  async clearOverlay(): Promise<void> {
    if (!this.child && !this.customRpc) return;
    await this.call('clear_overlay');
  }

  async exit(): Promise<void> {
    if (!this.child && !this.customRpc) return;
    try {
      await this.call('exit', {}, 3000);
    } catch {
      try { this.child?.kill('SIGTERM'); } catch {}
    }
    this.child = null;
  }
}
