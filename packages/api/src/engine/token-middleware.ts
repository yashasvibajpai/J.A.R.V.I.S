import { computeContextBudget, type Middleware } from './pipeline.js';
import type { SmartRouter } from './SmartRouter.js';
import type { SQLiteSessionStore } from '../stores/SQLiteSessionStore.js';
import type { LLMProvider, Message } from '@jarvis/shared';

export const COMPACTION_HEADER = '## Session Context Checkpoint (Compacted History)';

export interface ContextCompactionOptions {
  /** Fallback max tokens if no SmartRouter is provided (default 6000) */
  maxTokens?: number;
  /** SmartRouter to query model-aware effectiveSmartBudget */
  router?: SmartRouter;
  /** LLMProvider used to synthesize structured compaction checkpoints */
  llm?: LLMProvider;
  /** Optional session store to persist compaction checkpoints */
  sessionStore?: SQLiteSessionStore;
  /** Soft trigger ratio relative to effectiveSmartBudget (default 0.90) */
  softTriggerRatio?: number;
  /** Hard safety ceiling multiplier relative to effectiveSmartBudget (default 1.50) */
  hardCapMultiplier?: number;
}

const COMPACTION_SYSTEM_PROMPT = `You are a precise context compaction engine.
Distill the provided conversation turns (and any prior checkpoint) into a concise, high-signal markdown handoff so the assistant can continue seamlessly without losing constraints or facts.

Use ONLY these four sections, keeping total length under ~350 words:
### Goal / Current Intent
- What the user is trying to accomplish right now.

### Verified Facts, File Paths & Symbols
- Concrete facts, file paths, symbol names, commands, or URLs established so far.

### Decisions & Constraints Agreed
- Explicit architectural choices, preferences, or "never do X" constraints.

### Open Questions / Next Steps
- Unresolved items or immediate next actions.

Never invent facts. Preserve exact identifiers, numbers, and constraints.`;

/**
 * Distills older conversation turns into a structured markdown checkpoint.
 */
export async function compactMessagesWithLLM(
  llm: LLMProvider,
  messagesToCompact: Message[],
  existingSummary?: string,
  focus?: string
): Promise<string> {
  const transcript = messagesToCompact
    .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
    .join('\n\n');

  const parts: string[] = [];
  if (existingSummary) {
    parts.push(`PRIOR CHECKPOINT:\n${existingSummary}`);
  }
  if (focus?.trim()) {
    parts.push(`USER COMPACTION FOCUS:\n${focus.trim()}`);
  }
  parts.push(`TURNS TO COMPACT:\n${transcript}`);

  const summary = await llm.chat(
    [
      { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
      { role: 'user', content: parts.join('\n\n---\n\n') },
    ],
    { temperature: 0.1, maxTokens: 700, taskHint: 'quick' }
  );

  return summary.trim();
}

function estimateTokens(msgs: Message[]): number {
  const chars = msgs.reduce((acc, m) => acc + (m.content?.length || 0), 0);
  return Math.ceil(chars / 4);
}

/**
 * Model-Aware Context Compaction Middleware.
 *
 * 1. Computes per-section context budget telemetry (`ctx.metadata.contextBudget`).
 * 2. When total tokens exceed the model's effective smart-zone budget, intentionally
 *    compacts the oldest ~65% of history turns into a structured checkpoint (preserving
 *    decisions, facts, and file paths) and persists it if `sessionStore` + `sessionId` exist.
 * 3. Falls back to `.shift()` truncation only as a hard safety guard if compaction fails
 *    or payload still exceeds the hard ceiling.
 */
export function contextCompactionMiddleware(
  optionsOrMaxTokens: number | ContextCompactionOptions = 6000
): Middleware {
  const opts: ContextCompactionOptions =
    typeof optionsOrMaxTokens === 'number'
      ? { maxTokens: optionsOrMaxTokens }
      : optionsOrMaxTokens;

  const fallbackMaxTokens = opts.maxTokens ?? 6000;
  const softTriggerRatio = opts.softTriggerRatio ?? 0.90;
  const hardCapMultiplier = opts.hardCapMultiplier ?? 1.50;

  return async (ctx, next) => {
    const budgetInfo = opts.router?.getEffectiveBudget(ctx.userMessage);
    const effectiveSmartBudget = budgetInfo?.effectiveSmartBudget ?? fallbackMaxTokens;
    const softLimitTokens = Math.floor(effectiveSmartBudget * softTriggerRatio);
    const hardLimitTokens = Math.max(
      effectiveSmartBudget,
      Math.floor(effectiveSmartBudget * hardCapMultiplier)
    );

    let breakdown = computeContextBudget(ctx, budgetInfo);

    if (breakdown.totalEstimatedTokens > softLimitTokens) {
      const latestUserMsg = ctx.messages[ctx.messages.length - 1];
      const existingCheckpointMsg = ctx.messages.find(
        (m) => m.role === 'system' && m.content.startsWith(COMPACTION_HEADER)
      );
      const coreSystemMsgs = ctx.messages.filter(
        (m) => m.role === 'system' && m !== existingCheckpointMsg
      );
      let historyMsgs = ctx.messages.filter(
        (m) => m.role !== 'system' && m !== latestUserMsg
      );

      let activeCheckpointMsg = existingCheckpointMsg;

      // Step 1: Intentional compaction of oldest ~65% of history turns
      if (opts.llm && historyMsgs.length >= 4) {
        const compactCount = Math.max(2, Math.floor(historyMsgs.length * 0.65));
        const toCompact = historyMsgs.slice(0, compactCount);
        const keptRecent = historyMsgs.slice(compactCount);

        const priorSummary = existingCheckpointMsg?.content
          .replace(COMPACTION_HEADER, '')
          .trim();

        try {
          const summary = await compactMessagesWithLLM(opts.llm, toCompact, priorSummary);
          if (summary) {
            const sourceTokensEst = estimateTokens(toCompact);
            const compactedTokensEst = Math.ceil(summary.length / 4);

            activeCheckpointMsg = {
              role: 'system',
              content: `${COMPACTION_HEADER}\n${summary}`,
            };
            historyMsgs = keptRecent;

            // Persist checkpoint if sessionId + sessionStore are available
            if (ctx.sessionId && opts.sessionStore) {
              const stored = opts.sessionStore.getStoredMessages(ctx.sessionId);
              // Map the last compacted message to its stored ID if present
              const lastCompacted = toCompact[toCompact.length - 1];
              const match = [...stored]
                .reverse()
                .find((s) => s.role === lastCompacted.role && s.content === lastCompacted.content);
              if (match) {
                opts.sessionStore.saveCompaction(
                  ctx.sessionId,
                  summary,
                  match.id,
                  compactCount,
                  sourceTokensEst,
                  compactedTokensEst
                );
              }
            }

            ctx.metadata.compacted = {
              compactedTurns: compactCount,
              sourceTokensEst,
              compactedTokensEst,
            };
            console.log(
              `[tokens] Compacted ${compactCount} turns (~${sourceTokensEst} → ~${compactedTokensEst} tokens)`
            );
          }
        } catch (err) {
          console.warn(`[tokens] Compaction failed, falling back to safety trim: ${err}`);
        }
      }

      const assemble = (hist: Message[]): Message[] => [
        ...coreSystemMsgs,
        ...(activeCheckpointMsg ? [activeCheckpointMsg] : []),
        ...hist,
        ...(latestUserMsg && latestUserMsg.role !== 'system' ? [latestUserMsg] : []),
      ];

      let candidate = assemble(historyMsgs);
      let candidateTokens = estimateTokens(candidate);

      // Step 2: Hard safety guard — drop oldest turns in O(n) until within hardLimitTokens
      while (historyMsgs.length > 1 && candidateTokens > hardLimitTokens) {
        const dropped = historyMsgs.shift()!;
        candidateTokens -= estimateTokens([dropped]);
      }
      candidate = assemble(historyMsgs);

      ctx.messages = candidate;
      breakdown = computeContextBudget(ctx, budgetInfo);
    }

    await next();
  };
}

/**
 * Backwards-compatible alias for `contextCompactionMiddleware`.
 */
export function tokenTruncationMiddleware(
  optionsOrMaxTokens: number | ContextCompactionOptions = 6000
): Middleware {
  return contextCompactionMiddleware(optionsOrMaxTokens);
}
