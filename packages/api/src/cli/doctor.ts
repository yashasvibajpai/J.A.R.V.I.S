#!/usr/bin/env npx tsx

/**
 * jarvis doctor — health check CLI
 *
 * Validates configuration, checks adapter availability,
 * tests connectivity, and reports system readiness.
 *
 * Usage:
 *   npx tsx src/cli/doctor.ts
 *   # or via package.json script:
 *   pnpm doctor
 */

import { existsSync } from 'fs';
import { spawn } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

import 'dotenv/config';
import { nvidiaResearchKey, selectedNvidiaResearchModels } from '../engine/NvidiaResearchModels.js';
import { contextualInsertionFunction } from '../engine/personalityGbrain.js';
import { FridayMailboxService } from '../services/FridayMailboxService.js';
import { formatRelativeAge } from '../services/BossQuestionQueue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Utilities ──────────────────────────────────────────────────────────────

function pass(msg: string) { console.log(`  ✅ ${msg}`); }
function fail(msg: string) { console.log(`  ❌ ${msg}`); }
function warn(msg: string) { console.log(`  ⚠️  ${msg}`); }
function info(msg: string) { console.log(`  ℹ️  ${msg}`); }

// ─── Checks ─────────────────────────────────────────────────────────────────

async function checkEnvFile(): Promise<boolean> {
  const envPath = resolve(__dirname, '../../.env');
  if (existsSync(envPath)) {
    pass('.env file found');
    return true;
  }
  fail('.env file missing — copy .env.example to .env');
  return false;
}

async function checkLLMProviders(): Promise<boolean> {
  let anyAvailable = false;

  // Google Gemini
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY || process.env.GOOGLE_AI_API_KEY;
  if (geminiKey) {
    pass(`Google Gemini configured (${process.env.GEMINI_MODEL || 'gemini-2.5-flash'})`);
    anyAvailable = true;
  } else {
    info('GEMINI_API_KEY not set (optional)');
  }

  // Groq
  if (process.env.GROQ_API_KEY) {
    pass(`Groq configured (${process.env.GROQ_MODEL || 'qwen/qwen3.8-27b'})`);
    anyAvailable = true;
  } else {
    info('GROQ_API_KEY not set (optional)');
  }

  if (process.env.JARVIS_NVIDIA_NIM_ENABLED === 'true') {
    if (nvidiaResearchKey()) {
      try {
        pass(`NVIDIA NIM configured for deep research (${selectedNvidiaResearchModels().length} models, access checked on use)`);
        anyAvailable = true;
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    } else {
      warn('NVIDIA NIM is enabled. Set NVIDIA_API_KEY to a free NVIDIA Developer Program key.');
    }
  }

  // Mistral
  if (process.env.MISTRAL_API_KEY) {
    pass(`Mistral configured (${process.env.MISTRAL_CODE_MODEL || 'codestral-latest'})`);
    anyAvailable = true;
  } else {
    info('MISTRAL_API_KEY not set (optional)');
  }

  // Anthropic
  if (process.env.ANTHROPIC_API_KEY) {
    pass('Anthropic configured');
    anyAvailable = true;
  } else {
    info('ANTHROPIC_API_KEY not set (optional)');
  }

  // OpenAI
  if (process.env.OPENAI_API_KEY) {
    pass('OpenAI configured');
    anyAvailable = true;
  } else {
    info('OPENAI_API_KEY not set (optional)');
  }

  // OpenRouter
  if (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()) {
    pass(`OpenRouter configured (${process.env.OPENROUTER_MODEL || 'openrouter/free'})`);
    anyAvailable = true;
  } else {
    info('OPENROUTER_API_KEY not set (optional — free router fallback: openrouter/free)');
  }

  // FreeAI
  if (process.env.FREEAI_API_KEY && process.env.FREEAI_API_KEY.trim()) {
    pass(`FreeAI configured (${process.env.FREEAI_MODEL || 'auto/coding:free'})`);
    anyAvailable = true;
  } else {
    info('FREEAI_API_KEY not set (optional — free gateway default: auto/coding:free)');
  }

  // Cerebras
  if (process.env.CEREBRAS_API_KEY && process.env.CEREBRAS_ENABLED === 'true') {
    pass('Cerebras configured (active)');
    anyAvailable = true;
  } else if (process.env.CEREBRAS_API_KEY) {
    info('Cerebras key present but CEREBRAS_ENABLED != true (billing paused)');
  }

  if (process.env.OLLAMA_LOCAL_ENABLED === 'false') {
    info('Ollama Local disabled by OLLAMA_LOCAL_ENABLED=false');
  } else {
    const ollamaHost = process.env.OLLAMA_HOST || 'http://localhost:11434';
    try {
      const res = await fetch(`${ollamaHost}/api/tags`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json() as { models?: Array<{ name: string }> };
        const models = data.models || [];
        pass(`Ollama running (${models.length} models available)`);
        const targetModel = process.env.OLLAMA_MODEL || 'gemma3:4b';
        if (models.some((m: { name: string }) => m.name.startsWith(targetModel.split(':')[0]))) {
          pass(`Target model ${targetModel} found`);
        } else {
          warn(`Target model ${targetModel} not found — run: ollama pull ${targetModel}`);
        }
        anyAvailable = true;
      } else {
        warn(`Ollama responded with ${res.status}`);
      }
    } catch {
      info(`Ollama not running at ${ollamaHost} (optional local LLM/embedding fallback)`);
    }
  }

  if (!anyAvailable) {
    fail('No LLM provider available — configure at least one in .env');
    return false;
  }

  return true;
}

async function checkPersonality(): Promise<boolean> {
  const cartridgePath = resolve(__dirname, '../../node_modules/@jarvis/config/jarvis-personality.yaml');
  const altPath = resolve(__dirname, '../../../config/jarvis-personality.yaml');

  if (existsSync(cartridgePath) || existsSync(altPath)) {
    pass('Personality cartridge found');
    return true;
  }
  fail('Personality cartridge not found');
  return false;
}

function getDataDir(): string {
  const primary = resolve(__dirname, '../../../data');
  if (existsSync(primary)) return primary;
  return resolve(__dirname, '../../data');
}

async function checkDataDir(): Promise<boolean> {
  const dataDir = getDataDir();
  if (existsSync(dataDir)) {
    pass('Data directory exists');
    return true;
  }
  info('Data directory will be created on first run');
  return true;
}

async function checkNodeVersion(): Promise<boolean> {
  const version = process.version;
  const major = parseInt(version.slice(1));
  if (major >= 20) {
    pass(`Node.js ${version}`);
    return true;
  }
  fail(`Node.js ${version} — requires v20+`);
  return false;
}

function runGBrainStatus(): Promise<Record<string, any>> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('gbrain', ['engine', 'status', '--json']);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error('gbrain engine status timed out after 5000ms'));
    }, 5000);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`gbrain exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
        return;
      }
      const jsonStart = stdout.indexOf('{');
      if (jsonStart < 0) {
        reject(new Error('gbrain engine status returned non-JSON output'));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.slice(jsonStart)));
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function gbrainDoctor(): Promise<boolean> {
  if (process.env.GBRAIN_ENABLED !== 'true') {
    info('GBrain integration disabled (GBRAIN_ENABLED != true)');
    return true;
  }

  try {
    const status = await runGBrainStatus();
    const engine = status.effective_engine || status.config_file_engine || 'unknown';
    pass(`GBrain CLI reachable (engine: ${engine}, brain: ${status.brain_id || 'host'})`);
    if (engine === 'pglite') {
      warn('GBrain is on PGLite (single-writer lock). Consider `gbrain migrate --to postgres` for concurrent JARVIS + IDE access.');
    }
    if (status.pglite_lock?.held) {
      warn('GBrain PGLite writer lock is currently held by another process');
    }
    return true;
  } catch (err) {
    fail(`GBrain enabled but unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

async function mailboxDoctor(): Promise<boolean> {
  const svc = new FridayMailboxService({ gitSync: false });
  if (!existsSync(svc.rootDir)) {
    info(`Mailbox not initialized (${svc.rootDir})`);
    return true;
  }

  try {
    const h = await svc.inspectHealth();
    pass(`Mailbox root: ${h.rootDir} (${h.isGitRepo ? h.remoteUrl || 'git, no remote' : 'local-only'})`);
    if (h.sync.delivery === 'queued') {
      warn(`Mailbox sync queued${h.sync.error ? `: ${h.sync.error}` : ''}`);
    } else {
      pass(`Mailbox sync state: ${h.sync.delivery}${h.sync.lastPull ? ` (last pull ${formatRelativeAge(h.sync.lastPull)})` : ''}`);
    }
    info(`Mailbox worker: ${h.workerBusy ? 'busy (lease held)' : 'idle'} · open work: ${h.openAssignmentsCount} · waiting Boss: ${h.waitingBossCount}`);
    info(`Peer freshness: latest from FRIDAY ${h.latestFromFridayAt ? formatRelativeAge(h.latestFromFridayAt) : 'never'}`);

    const badCount = h.invalidInbox.length + h.invalidOutbox.length;
    if (badCount > 0) {
      warn(`${badCount} malformed mailbox file(s) found (${[...h.invalidOutbox, ...h.invalidInbox].map((f) => `${f.fileName}: ${f.reason}`).join('; ')})`);
    }
    if (h.brokenRefs.length > 0) {
      warn(`${h.brokenRefs.length} message(s) reference missing reply_to parents`);
    }
    return true;
  } catch (err) {
    warn(`Mailbox inspection warning: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

// ─── Run ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║        J.A.R.V.I.S — System Diagnostics         ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  console.log('▸ Environment');
  const nodeOk = await checkNodeVersion();
  const envOk = await checkEnvFile();

  console.log('\n▸ LLM Providers');
  const llmOk = await checkLLMProviders();

  console.log('\n▸ Configuration');
  const personalityOk = await checkPersonality();
  const dataOk = await checkDataDir();
  const gbrainOk = await gbrainDoctor();
  const mailboxOk = await mailboxDoctor();

  console.log('\n──────────────────────────────────────────────────');

  const allOk = nodeOk && envOk && llmOk && personalityOk && dataOk && gbrainOk && mailboxOk;

  if (allOk) {
    console.log('  🟢 JARVIS is ready.\n');
  } else {
    console.log('  🟡 JARVIS has warnings — review above.\n');
  }

  process.exit(allOk ? 0 : 1);
}

main().catch(console.error);
