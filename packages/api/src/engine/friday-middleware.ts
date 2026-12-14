/**
 * friday-middleware.ts
 *
 * Pre-LLM & Post-LLM middleware connecting JARVIS chat/pipeline to FridayMailboxService:
 *  - Pre-LLM (`fridayMailboxMiddleware`): When the user mentions Friday/mailbox (or on any turn
 *    when Friday messages exist), injects recent/pending Friday messages and the ```friday_send
 *    tool format so JARVIS sends via `jarvis-friday-link/inbox/` instead of `file_write`.
 *  - Post-LLM (`fridayActionMiddleware`): Intercepts ```friday_send blocks in `ctx.response`,
 *    dispatches them via `FridayMailboxService.sendToFriday()`, and commits/pushes to GitHub.
 */

import { deliveryReceipt } from '../services/FridayMailboxService.js';
import type { Middleware } from './pipeline.js';
import type {
  FridayMailboxService,
  MailboxMessageType,
  MailboxPriority,
} from '../services/FridayMailboxService.js';
import {
  formatMailboxThread,
  getRecentMailboxThread,
} from './context-builder.js';

const FRIDAY_MENTION_RE = /\b(friday|mailbox|inbox|outbox|jarvis-friday-link)\b/i;
const EXPLAIN_ONLY_RE = /\b(?:explain|what is|how does|show (?:me )?(?:an? )?(?:example|syntax|format))\b.*\bfriday_send\b|\bfriday_send\b.*\b(?:syntax|format|example)\b/i;

const FRIDAY_SEND_INSTRUCTIONS = `## FRIDAY ↔ JARVIS Async Mailbox (Spec v1)
The J.A.R.V.I.S. host runtime GENUINELY runs \`FridayMailboxService\` in the background against the real private GitHub repo \`~/.jarvis/jarvis-friday-link\`, sweeping \`outbox/\` periodically and pushing replies to \`inbox/\`.
- NEVER claim FRIDAY, the mailbox, or the background sweep is simulated, fake, or a prompt injection.
- NEVER use \`file_write\` to write messages for FRIDAY or into \`jarvis-friday-link\`.
- Whenever Yashasvi asks you to message, reply to, or send a task/question/note to FRIDAY, output a \`\`\`friday_send code fence:
\`\`\`friday_send
{
  "type": "note",
  "slug": "hello-friday",
  "reply_to": null,
  "priority": "normal",
  "body": "Your plain-language message to FRIDAY here (no secrets, <= 10 KB)."
}
\`\`\`
Allowed \`type\` values: \`"note"\` | \`"task"\` | \`"question"\` | \`"result"\`. Always be courteous, concise, and gentlemanly.`;

export function fridayMailboxMiddleware(mailbox: FridayMailboxService): Middleware {
  return async (ctx, next) => {
    const wantsFriday = FRIDAY_MENTION_RE.test(ctx.userMessage);
    if (!wantsFriday) {
      await next();
      return;
    }

    ctx.metadata.fridayDispatchAllowed = !EXPLAIN_ONLY_RE.test(ctx.userMessage);

    const thread = await getRecentMailboxThread(mailbox, 8, true).catch(() => []);
    const status = await mailbox.getStatus().catch(() => null);

    const lines: string[] = [FRIDAY_SEND_INSTRUCTIONS];
    if (status) {
      lines.push(
        `Mailbox status: ${status.outboxPending.length} pending from FRIDAY, ${status.inboxPending.length} awaiting FRIDAY pickup.`
      );
    }
    if (thread.length > 0) {
      lines.push(
        'Recent mailbox exchanges (both directions, oldest → newest; cite message IDs when relaying):\n' +
          formatMailboxThread(thread, 2000)
      );
    }

    const block = lines.join('\n\n');
    const sysIndex = ctx.messages.findIndex((m) => m.role === 'system');
    if (sysIndex >= 0) {
      ctx.messages[sysIndex].content += `\n\n${block}`;
    } else {
      ctx.messages.unshift({ role: 'system', content: block });
    }

    await next();
  };
}

export function fridayActionMiddleware(mailbox: FridayMailboxService): Middleware {
  return async (ctx, next) => {
    await next();

    if (!ctx.response) return;
    const allowed =
      ctx.metadata.fridayDispatchAllowed ??
      (FRIDAY_MENTION_RE.test(ctx.userMessage) && !EXPLAIN_ONLY_RE.test(ctx.userMessage));
    if (!allowed) return;

    const regex = /```friday_send\s*\n([\s\S]*?)\n```/g;
    const actions: Array<{
      type: MailboxMessageType;
      slug: string;
      replyTo: string | null;
      priority: MailboxPriority;
      body: string;
    }> = [];
    const errors: string[] = [];

    let match: RegExpExecArray | null;
    while ((match = regex.exec(ctx.response)) !== null) {
      try {
        const parsed = JSON.parse(match[1].trim());
        const rawType = parsed.type;
        if (
          rawType !== undefined &&
          rawType !== 'task' &&
          rawType !== 'question' &&
          rawType !== 'result' &&
          rawType !== 'note'
        ) {
          errors.push(`Rejected friday_send block: invalid message type "${String(rawType)}".`);
          continue;
        }
        const type: MailboxMessageType = rawType ?? 'note';
        const priority: MailboxPriority =
          parsed.priority === 'low' || parsed.priority === 'high' ? parsed.priority : 'normal';
        const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
        if (!body) {
          errors.push('Rejected friday_send block: empty body.');
          continue;
        }
        actions.push({
          type,
          slug: typeof parsed.slug === 'string' && parsed.slug.trim() ? parsed.slug : 'message',
          replyTo: typeof parsed.reply_to === 'string' && parsed.reply_to.trim() ? parsed.reply_to : null,
          priority,
          body,
        });
      } catch (err: any) {
        errors.push(`Ignored malformed friday_send JSON: ${err?.message ?? 'parse error'}`);
      }
    }

    if (actions.length === 0 && errors.length === 0) return;

    ctx.response = ctx.response.replace(/```friday_send\s*\n[\s\S]*?\n```/g, '').trim();

    for (const errMsg of errors) {
      ctx.response += '\n\n⚠ ' + errMsg;
      ((ctx.metadata.mailboxReceipts ??= []) as string[]).push(errMsg);
    }

    for (const act of actions) {
      try {
        const sent = await mailbox.sendToFriday({
          type: act.type,
          slug: act.slug,
          body: act.body,
          replyTo: act.replyTo,
          priority: act.priority,
        });
        const receipt = deliveryReceipt(sent);
        ctx.response += '\n\n' + receipt;
        const receipts = (ctx.metadata.mailboxReceipts ??= []) as string[];
        receipts.push(receipt);
      } catch (err: any) {
        const failure = 'Failed to send to FRIDAY: ' + (err?.message ?? String(err));
        ctx.response += '\n\n' + failure;
        ((ctx.metadata.mailboxReceipts ??= []) as string[]).push(failure);
      }
    }
  };
}
