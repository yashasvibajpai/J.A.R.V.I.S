import type { LLMProvider } from '@jarvis/shared';
import type { TaskType } from './SmartRouter.js';

const SCHEDULE_KEYWORDS = [
  'calendar', 'schedule', 'meeting', 'meetings', 'event', 'events',
  'appointment', 'agenda', 'free today', 'busy today', 'availability',
  'tomorrow', 'this week', 'today',
];

const TASK_KEYWORDS = [
  'task', 'tasks', 'todo', 'to-do', 'reminder', 'reminders', 'remind',
  'deadline', 'overdue', 'pending', 'checklist', 'follow up', 'follow-up',
];

/**
 * Gates calendar injection on non-coding/non-quick queries or explicit schedule intent.
 */
export function shouldInjectCalendar(userMessage: string, taskType: TaskType): boolean {
  if (taskType !== 'coding' && taskType !== 'quick') return true;
  const lower = userMessage.toLowerCase();
  return SCHEDULE_KEYWORDS.some((k) => lower.includes(k));
}

/**
 * Gates task/reminder injection on non-coding/non-quick queries or explicit task intent.
 */
export function shouldInjectTasks(userMessage: string, taskType: TaskType): boolean {
  if (taskType !== 'coding' && taskType !== 'quick') return true;
  const lower = userMessage.toLowerCase();
  return TASK_KEYWORDS.some((k) => lower.includes(k));
}

/**
 * Distills noisy cold-context retrieval (RAG chunks, GBrain output, web snippets)
 * in an isolated single-turn `quick` sub-call when rawText exceeds `maxChars`.
 * Falls back cleanly to truncation if no LLM is provided or the sub-call fails.
 */
export async function distillColdContext(
  llm: LLMProvider | undefined,
  userMessage: string,
  rawText: string,
  sourceLabel: string,
  maxChars = 2200
): Promise<{ text: string; distilled: boolean }> {
  if (rawText.length <= maxChars) {
    return { text: rawText, distilled: false };
  }

  if (!llm) {
    return { text: rawText.slice(0, maxChars - 3) + '...', distilled: false };
  }

  const targetTokens = Math.max(150, Math.floor(maxChars / 4));
  try {
    const summary = await llm.chat(
      [
        {
          role: 'system',
          content:
            `You are a strict retrieval-distillation subagent for ${sourceLabel}. ` +
            `Extract ONLY the facts, file paths, symbols, numbers, dates, and verbatim quotes directly relevant to the user's query. ` +
            `Omit unrelated background and boilerplate. Preserve source filenames or URLs. ` +
            `Keep output concise (under ~${targetTokens} tokens).`,
        },
        {
          role: 'user',
          content: `USER QUERY:\n${userMessage}\n\nRAW ${sourceLabel.toUpperCase()} OUTPUT:\n${rawText.slice(0, 16000)}`,
        },
      ],
      { temperature: 0.1, maxTokens: Math.min(800, targetTokens + 100), taskHint: 'quick' }
    );

    const trimmed = summary.trim();
    if (!trimmed) {
      return { text: rawText.slice(0, maxChars - 3) + '...', distilled: false };
    }
    return {
      text: trimmed.length > maxChars ? trimmed.slice(0, maxChars - 3) + '...' : trimmed,
      distilled: true,
    };
  } catch (err) {
    console.warn(`[context-distill] ${sourceLabel} distillation failed, truncating: ${err}`);
    return { text: rawText.slice(0, maxChars - 3) + '...', distilled: false };
  }
}
