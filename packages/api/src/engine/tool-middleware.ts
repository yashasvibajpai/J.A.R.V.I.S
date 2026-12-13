/**
 * tool-middleware.ts
 *
 * Pre-LLM & Post-LLM middleware giving JARVIS real executable host tools
 * (`fs_read`, `fs_list`, `git_action`, `shell_exec`) guarded by `ApprovalGate`.
 */

import type { LLMOptions, Message } from '@jarvis/shared';
import type { Middleware } from './pipeline.js';
import type {
  ExecutableToolName,
  ToolCallRequest,
  ToolExecutor,
  ToolExecutionResult,
} from '../services/ToolExecutor.js';

const VALID_TOOLS = new Set<ExecutableToolName>([
  'fs_read',
  'fs_list',
  'git_action',
  'shell_exec',
]);

export const HOST_TOOLS_CATALOGUE = `
## Real Host Executable Tools (Approval-Gated)
You have REAL host-level execution tools on the user's machine. Every call runs through the J.A.R.V.I.S. \`ApprovalGate\`:
- Read-only actions (\`fs_read\`, \`fs_list\`, \`git_action\` status/diff/log/branch, read-only shell commands) run automatically.
- Mutating or high-risk actions (\`git_action\` add/commit/push/pull, writes, installs, deletes, chained shell commands) automatically prompt the user for **single-use approval** before running.

CRITICAL RULES:
- NEVER claim you cannot run git, bash, or inspect files — invoke a \`\`\`tool_call block instead.
- NEVER fabricate or guess command output. Wait for the host's real tool result.
- Emit at most 2 \`\`\`tool_call blocks per turn.

Format:
\`\`\`tool_call
{ "tool": "git_action", "params": { "action": "status" } }
\`\`\`
\`\`\`tool_call
{ "tool": "git_action", "params": { "action": "commit", "message": "feat: update", "args": [] } }
\`\`\`
\`\`\`tool_call
{ "tool": "shell_exec", "params": { "command": "pnpm test" } }
\`\`\`
\`\`\`tool_call
{ "tool": "fs_read", "params": { "path": "package.json", "startLine": 1, "endLine": 80 } }
\`\`\`
\`\`\`tool_call
{ "tool": "fs_list", "params": { "path": "packages/api/src" } }
\`\`\`
`.trim();

const TOOL_CALL_FENCE_RE = /```tool_call\s*\n([\s\S]*?)\n```/g;

export function parseToolCalls(text: string): ToolCallRequest[] {
  const calls: ToolCallRequest[] = [];
  let match: RegExpExecArray | null;
  TOOL_CALL_FENCE_RE.lastIndex = 0;

  while ((match = TOOL_CALL_FENCE_RE.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const tool = String(parsed?.tool ?? '') as ExecutableToolName;
      if (!VALID_TOOLS.has(tool)) continue;
      const params =
        parsed?.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
          ? (parsed.params as Record<string, unknown>)
          : {};
      calls.push({ tool, params });
    } catch {
      // Ignore malformed tool_call JSON
    }
  }
  return calls;
}

export function stripToolCallFences(text: string): string {
  return text.replace(/```tool_call\s*\n[\s\S]*?\n```/g, '').trim();
}

function formatToolResultsForLLM(results: ToolExecutionResult[]): string {
  return results
    .map((r, idx) => {
      const status = r.denied ? `DENIED (${r.tier})` : r.ok ? `OK (exit ${r.exitCode ?? 0})` : `ERROR (exit ${r.exitCode ?? 1})`;
      return `### Tool Result ${idx + 1}: \`${r.tool}\` — ${status}\n\`\`\`\n${r.output}\n\`\`\``;
    })
    .join('\n\n');
}

function formatToolSummaryForUser(results: ToolExecutionResult[]): string {
  return results
    .map((r) => {
      const icon = r.denied ? '⛔' : r.ok ? '✓' : '✖';
      const label = r.denied ? `denied (${r.tier})` : r.ok ? `ok` : `exit ${r.exitCode ?? 1}`;
      return `${icon} \`${r.tool}\` (${label})`;
    })
    .join(' · ');
}

/**
 * Pre-LLM middleware that advertises real approval-gated host tools to the model.
 */
export function toolPromptMiddleware(): Middleware {
  return async (ctx, next) => {
    const sysIndex = ctx.messages.findIndex((m) => m.role === 'system');
    if (sysIndex >= 0) {
      ctx.messages[sysIndex].content += `\n\n${HOST_TOOLS_CATALOGUE}`;
    } else {
      ctx.messages.unshift({ role: 'system', content: HOST_TOOLS_CATALOGUE });
    }
    await next();
  };
}

export interface ToolActionMiddlewareOptions {
  llm?: { chat(messages: Message[], options?: LLMOptions): Promise<string> };
  maxIterations?: number;
  onToolStart?: (call: ToolCallRequest) => void;
  onToolEvent?: (result: ToolExecutionResult) => void;
  onFollowupStart?: () => void;
  onFollowupEnd?: () => void;
}

/**
 * Post-LLM middleware that intercepts ```tool_call blocks, enforces `ApprovalGate`,
 * executes real host tools, and feeds real results back to the LLM.
 */
export function toolActionMiddleware(
  executor: ToolExecutor,
  options: ToolActionMiddlewareOptions = {}
): Middleware {
  const maxIterations = options.maxIterations ?? 2;

  return async (ctx, next) => {
    if (!ctx.response) {
      await next();
      return;
    }

    const allResults: ToolExecutionResult[] = [];
    const seenFailedCalls = new Set<string>();
    let currentResponse = ctx.response;
    let iteration = 0;

    while (iteration < maxIterations) {
      const calls = parseToolCalls(currentResponse);
      if (calls.length === 0) break;
      iteration++;

      const batchResults: ToolExecutionResult[] = [];
      for (const call of calls.slice(0, 2)) {
        const callKey = JSON.stringify({ tool: call.tool, params: call.params });
        if (seenFailedCalls.has(callKey)) {
          continue; // Never retry an identical already-failed call
        }
        options.onToolStart?.(call);
        const res = await executor.execute(call);
        if (!res.ok) seenFailedCalls.add(callKey);
        batchResults.push(res);
        allResults.push(res);
        options.onToolEvent?.(res);

        if (res.pendingApproval && !executor.approvalGate.hasInteractivePrompter()) {
          ctx.pendingAction = {
            id: res.pendingApproval.id,
            tool: res.pendingApproval.tool,
            params: res.pendingApproval.params,
            safetyTier: 'destructive',
          };
        }
      }

      if (batchResults.length === 0) break;

      if (!options.llm) {
        currentResponse = [
          stripToolCallFences(currentResponse),
          formatToolSummaryForUser(batchResults),
          formatToolResultsForLLM(batchResults),
        ]
          .filter(Boolean)
          .join('\n\n');
        break;
      }

      // Keep the follow-up synthesis turn slim and fast (no RAG/GBrain/catalogue bloat, routed to `quick`).
      const followupMessages: Message[] = [
        {
          role: 'system',
          content:
            'You are J.A.R.V.I.S. Summarize the real host tool execution results concisely and accurately for the user. Never fabricate output. Only emit another ```tool_call block if a required step is still incomplete.',
        },
        { role: 'user', content: ctx.userMessage },
        { role: 'assistant', content: currentResponse },
        {
          role: 'user',
          content: `REAL host tool execution results:\n\n${formatToolResultsForLLM(batchResults)}`,
        },
      ];
      options.onFollowupStart?.();
      try {
        currentResponse = await options.llm.chat(followupMessages, { taskHint: 'quick' });
      } finally {
        options.onFollowupEnd?.();
      }
    }

    if (allResults.length > 0) {
      ctx.metadata.toolResults = allResults;
      const cleanFinal = stripToolCallFences(currentResponse);
      ctx.metadata.toolFinalResponse = cleanFinal;
      ctx.response = cleanFinal
        ? `${cleanFinal}\n\n${formatToolSummaryForUser(allResults)}`
        : formatToolSummaryForUser(allResults);
    }

    await next();
  };
}
