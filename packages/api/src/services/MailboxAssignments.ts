import type { MailboxAgent, MailboxMessage } from './FridayMailboxService.js';

export interface MailboxAssignment {
  id: string;
  brief: string;
  requestedBy: MailboxAgent;
  deliverable?: string;
  constraints?: string;
  resultId?: string;
  evidence?: string;
  owner: MailboxAgent | 'boss';
  status: 'open' | 'waiting' | 'done' | 'partial' | 'failed' | 'blocked';
  lastMessageId: string;
  updatedAt: string;
}

/** v1 messages are the durable event history. Local views also work with old archives. */
export class MailboxThreads {
  readonly byId: Map<string, MailboxMessage>;
  private readonly children = new Map<string, MailboxMessage[]>();

  constructor(messages: MailboxMessage[]) {
    this.byId = new Map(messages.map(m => [m.frontmatter.id, m]));
    for (const m of [...this.byId.values()].sort((a, b) => Date.parse(a.frontmatter.created) - Date.parse(b.frontmatter.created))) {
      const parent = m.frontmatter.reply_to;
      if (!parent) continue;
      const siblings = this.children.get(parent) ?? [];
      siblings.push(m);
      this.children.set(parent, siblings);
    }
  }

  clarifiedTask(answer: MailboxMessage): MailboxMessage | undefined {
    const parent = this.byId.get(answer.frontmatter.reply_to ?? '');
    if (parent?.frontmatter.type !== 'question' || parent.frontmatter.from === answer.frontmatter.from) return;
    const visited = new Set<string>();
    let ancestor = this.byId.get(parent.frontmatter.reply_to ?? '');
    while (ancestor && !visited.has(ancestor.frontmatter.id)) {
      if (ancestor.frontmatter.type === 'task') return ancestor;
      visited.add(ancestor.frontmatter.id);
      ancestor = this.byId.get(ancestor.frontmatter.reply_to ?? '');
    }
  }

  contextFor(message: MailboxMessage): MailboxMessage[] {
    const history: MailboxMessage[] = [];
    const visited = new Set([message.frontmatter.id]);
    let parent = this.byId.get(message.frontmatter.reply_to ?? '');
    while (parent && !visited.has(parent.frontmatter.id)) {
      history.unshift(parent);
      visited.add(parent.frontmatter.id);
      parent = this.byId.get(parent.frontmatter.reply_to ?? '');
    }
    if (history.length <= 8) return history;
    const brief = [...history].reverse().find(m => m.frontmatter.type === 'task') ?? history[0];
    const recent = history.slice(-7);
    return recent.includes(brief) ? history.slice(-8) : [brief, ...recent];
  }

  thread(id: string): MailboxMessage[] {
    if (!this.byId.has(id)) return [];
    const ancestors = new Set<string>();
    let root = id;
    while (!ancestors.has(root)) {
      ancestors.add(root);
      const parent = this.byId.get(root)?.frontmatter.reply_to;
      if (!parent) break;
      root = parent;
    }
    // Malformed cycles still terminate. A missing parent can have several known children.
    const visited = new Set<string>();
    const pending = [root];
    const result: MailboxMessage[] = [];
    while (pending.length) {
      const next = pending.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      const msg = this.byId.get(next);
      if (msg) result.push(msg);
      const children = this.children.get(next) ?? [];
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i].frontmatter.id);
    }
    return result;
  }

  /** Returns any `reply_to` parent IDs referenced in known messages that do not exist locally. */
  brokenReferences(): Array<{ messageId: string; missingParentId: string }> {
    const broken: Array<{ messageId: string; missingParentId: string }> = [];
    for (const msg of this.byId.values()) {
      const parent = msg.frontmatter.reply_to;
      if (parent && !this.byId.has(parent)) {
        broken.push({ messageId: msg.frontmatter.id, missingParentId: parent });
      }
    }
    return broken;
  }

  assignments(pendingBossTasks: Set<string>): MailboxAssignment[] {
    const records: MailboxAssignment[] = [];
    for (const task of this.byId.values()) {
      if (task.frontmatter.type !== 'task') continue;
      const { id, to, created } = task.frontmatter;
      const record: MailboxAssignment = {
        id, brief: task.body, requestedBy: task.frontmatter.from, owner: to, status: 'open',
        deliverable: /^(?:\*\*)?Deliverable(?:\*\*)?:[ \t]*(.+)$/im.exec(task.body)?.[1],
        constraints: /^(?:\*\*)?Constraints(?:\*\*)?:[ \t]*(.+)$/im.exec(task.body)?.[1],
        lastMessageId: id, updatedAt: created,
      };
      const relevant = new Map<string, MailboxMessage>();
      for (const m of this.thread(id)) {
        if (m.frontmatter.reply_to === id) relevant.set(m.frontmatter.id, m);
        const clarification = this.byId.get(m.frontmatter.reply_to ?? '');
        if (clarification && this.clarifiedTask(clarification)?.frontmatter.id === id) relevant.set(m.frontmatter.id, m);
        if (this.clarifiedTask(m)?.frontmatter.id === id) relevant.set(m.frontmatter.id, m);
      }
      for (const reply of relevant.values()) {
        const { type, from, to: recipient } = reply.frontmatter;
        record.lastMessageId = reply.frontmatter.id;
        record.updatedAt = reply.frontmatter.created;
        if (this.clarifiedTask(reply)?.frontmatter.id === id) {
          record.owner = recipient;
          record.status = 'open';
        } else if (type === 'question') {
          record.owner = recipient;
          record.status = 'waiting';
        } else if (type === 'result') {
          record.resultId = reply.frontmatter.id;
          record.evidence = /^Artefacts:[ \t]*(.+)$/im.exec(reply.body)?.[1] ?? record.evidence;
          const status = /^Status:\s*(done|partial|failed|blocked)\b/im.exec(reply.body)?.[1];
          if (status) record.status = status as MailboxAssignment['status'];
          record.owner = status === 'done' ? recipient : from;
        }
      }
      if (pendingBossTasks.has(id)) { record.owner = 'boss'; record.status = 'waiting'; }
      records.push(record);
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}
