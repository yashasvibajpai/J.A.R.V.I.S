import { spawn } from 'child_process';
import type { LLMProvider } from '@jarvis/shared';
import { recordInjectionChars, type Middleware } from './pipeline.js';
import { distillColdContext } from './context-distill.js';
import { formatGBrainToolResult, type GBrainService } from '../services/GBrainService.js';

const REALTIME_NEWS_INDICATORS = [
  'latest', 'news', 'today', 'current', 'update', 'breaking',
  'recent', 'happening', 'who is', 'weather', 'stock', 'price',
  'outages', 'outage', 'downtime', 'last 7 days', 'last week', 'yesterday',
  'incident', 'breach', 'blackout',
];

const PERSONAL_NOTE_INDICATORS = [
  'my', 'our', 'mine', 'note', 'notes', 'vault', 'obsidian',
  'project', 'projects', 'resume', 'cv', 'profile', 'draft', 'drafts',
  'writeup', 'personal', 'private', 'meeting', 'discussion with', 'we',
];

/**
 * Strips leading non-JSON CLI banners (e.g. `JUST_UPGRADED ...`) and formats
 * `gbrain query --json` output into concise cited markdown.
 */
export function parseGBrainQueryOutput(rawStdout: string): string {
  return formatGBrainToolResult(rawStdout);
}

export function gbrainMiddleware(
  llm?: LLMProvider,
  maxColdChars = 2200,
  gbrainService?: GBrainService
): Middleware {
  return async (ctx, next) => {
    if (process.env.GBRAIN_ENABLED !== 'true') {
      return await next();
    }

    // Skip if query is too short
    if (!ctx.userMessage || ctx.userMessage.trim().length <= 10) {
      return await next();
    }

    const lower = ctx.userMessage.toLowerCase();
    const isRealTime = REALTIME_NEWS_INDICATORS.some((k) => lower.includes(k));
    const isPersonal = PERSONAL_NOTE_INDICATORS.some((k) => lower.includes(k));

    // Shield real-time external queries from stale historical context
    if (isRealTime && !isPersonal) {
      console.log(`[gbrain] Real-time external query detected without personal indicators. Skipping GBrain query.`);
      return await next();
    }

    try {
      console.log(`[gbrain] Querying GBrain for query: "${ctx.userMessage}"`);
      let formatted = '';
      if (gbrainService?.isReady()) {
        try {
          formatted = await gbrainService.query(ctx.userMessage, { limit: 5, detail: 'low', tokenBudget: 1500 });
        } catch (mcpErr) {
          console.warn(`[gbrain] MCP query failed, falling back to CLI: ${mcpErr}`);
          formatted = parseGBrainQueryOutput(await runGBrainQuery(ctx.userMessage));
        }
      } else {
        gbrainService?.warmUp();
        formatted = parseGBrainQueryOutput(await runGBrainQuery(ctx.userMessage));
      }

      if (formatted) {
        const { text: distilledBody, distilled } = await distillColdContext(
          llm,
          ctx.userMessage,
          formatted,
          'GBrain',
          maxColdChars
        );

        const contextBlock = `## Historical Interaction Context (GBrain)\n` +
          `The following context was retrieved from GBrain's knowledge base. ` +
          `Use it as background reference for personal projects, facts, and past research.\n\n` +
          `${distilledBody}\n`;

        // Append to system prompt
        const sysIndex = ctx.messages.findIndex((m) => m.role === 'system');
        if (sysIndex >= 0) {
          ctx.messages[sysIndex].content += `\n\n${contextBlock}`;
        } else {
          ctx.messages.unshift({ role: 'system', content: contextBlock });
        }
        ctx.metadata.gbrainQueryRun = true;
        ctx.metadata.gbrainThinkRun = true; // backwards-compatible metadata flag
        if (distilled) {
          ctx.metadata.gbrainDistilled = true;
          console.log(`[gbrain] Distilled output (${formatted.length} → ${distilledBody.length} chars)`);
        }
        recordInjectionChars(ctx, 'gbrain', contextBlock.length);
        console.log('[gbrain] ✓ Context successfully injected into system prompt');
      } else {
        console.log('[gbrain] Query returned no matching context');
      }
    } catch (err) {
      console.warn(`[gbrain] Query failed: ${err}`);
    }

    await next();
  };
}

function runGBrainQuery(query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gbrain', [
      'query',
      query,
      '--limit',
      '5',
      '--detail',
      'low',
      '--token-budget',
      '1500',
      '--json',
    ]);
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error('gbrain query timed out after 8000ms'));
    }, 8000);

    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`gbrain query exited with code ${code}. Stderr: ${stderr}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
