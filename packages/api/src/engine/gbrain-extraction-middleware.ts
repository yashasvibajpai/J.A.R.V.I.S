import { spawn } from 'child_process';
import type { Middleware } from './pipeline.js';
import type { GBrainService } from '../services/GBrainService.js';

const TRIVIAL_MESSAGE_RE = /^(hi|hello|hey|ok|okay|thanks|thank you|cool|got it|bye|yes|no|sure|nice|great)[!.?,\s]*$/i;

/**
 * Gates GBrain capture to substantive exchanges so trivial greetings and
 * acknowledgements don't pollute GBrain's inbox/ index.
 */
export function shouldCaptureToGBrain(userMessage: string, response: string): boolean {
  const userTrimmed = userMessage.trim();
  const respTrimmed = response.trim();
  if (userTrimmed.length < 20 || respTrimmed.length < 40) return false;
  if (TRIVIAL_MESSAGE_RE.test(userTrimmed)) return false;
  return true;
}

/**
 * GBrain Extraction Middleware — runs AFTER the LLM call.
 *
 * ⚡ ASYNC WRITE PATH: capture runs fire-and-forget via setImmediate
 * so `/api/chat` responses are never blocked on subprocess execution.
 */
export function gbrainExtractionMiddleware(
  gbrainOrRunner: GBrainService | ((content: string) => Promise<void>) = runGBrainCapture
): Middleware {
  const captureRunner: (content: string) => Promise<void> =
    typeof gbrainOrRunner === 'function'
      ? gbrainOrRunner
      : (content) => gbrainOrRunner.capture(content, { type: 'note' });
  return async (ctx, next) => {
    // Wait for LLM response
    await next();

    if (process.env.GBRAIN_ENABLED !== 'true') {
      return;
    }

    if (!ctx.response || !shouldCaptureToGBrain(ctx.userMessage, ctx.response)) {
      return;
    }

    const userMessage = ctx.userMessage;
    const response = ctx.response;
    ctx.metadata.gbrainCaptureScheduled = true;

    setImmediate(async () => {
      try {
        const timestamp = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
        const content = `---
type: note
tags: [jarvis-interaction, chat]
date: "${timestamp}"
---
# JARVIS Chat Interaction - ${timestamp}

**User**:
${userMessage}

**Assistant**:
${response}
`;

        console.log('[gbrain:bg] Capturing interaction to GBrain...');
        await captureRunner(content);
        console.log('[gbrain:bg] ✓ Interaction captured successfully');
      } catch (err) {
        console.warn(`[gbrain:bg] Failed to capture interaction: ${err}`);
      }
    });
  };
}

function runGBrainCapture(content: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('gbrain', ['capture', '--stdin']);
    let stderr = '';

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error('gbrain capture timed out after 10000ms'));
    }, 10000);

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`gbrain capture exited with code ${code}. Stderr: ${stderr}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    // Write the document into stdin
    child.stdin.write(content);
    child.stdin.end();
  });
}
