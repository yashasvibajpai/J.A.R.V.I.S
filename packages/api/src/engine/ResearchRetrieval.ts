import { createHash } from 'node:crypto';
import type { DeepResearchState, ResearchQuestion } from '../stores/ResearchWorkspace.js';

const terms = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
const aliases: Record<string, string[]> = {
  shipment: ['shipments', 'shipped', 'deliveries'], production: ['manufacturing', 'output', 'factory'],
  cost: ['costs', 'spending', 'expenditure'], conflict: ['war', 'hostilities'], date: ['timeline', 'chronology'],
};

export function retrieveResearchPassages(state: DeepResearchState, question: ResearchQuestion) {
  const claims = state.claims.filter(claim => claim.questionId === question.id || claim.id === question.claimId);
  const query = new Set(terms(question.question + ' ' + claims.map(claim => claim.text).join(' ')));
  for (const [key, values] of Object.entries(aliases)) {
    if ([key, ...values].some(word => query.has(word))) [key, ...values].forEach(word => query.add(word));
  }
  const pinned = new Set(claims.flatMap(claim => claim.evidence.map(link => link.sourceId + '\n' + link.locator)));
  const rows = state.sources.filter(source => !source.error).flatMap(source =>
    source.passages.map((passage, index) => ({ source, passage, index, tokens: terms(passage.text) })));
  const frequency = new Map<string, number>();
  for (const row of rows) for (const term of new Set(row.tokens)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const scored = rows.map(row => {
    let score = question.sourceIds?.includes(row.source.id) ? 0.05 : 0;
    const counts = new Map<string, number>();
    row.tokens.forEach(term => counts.set(term, (counts.get(term) ?? 0) + 1));
    for (const term of query) {
      const count = counts.get(term) ?? 0;
      score += Math.log(1 + rows.length / (frequency.get(term) ?? 1)) * count / (count + 1.2 + row.tokens.length / 250);
    }
    if (pinned.has(row.source.id + '\n' + row.passage.locator)) score += 3;
    return { ...row, score };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
  const selected: { sourceId: string; family: string; locator: string; text: string; context: string }[] = [];
  const perSource = new Map<string, number>();
  const seenPassages = new Set<string>();
  let characters = 0;
  for (const row of scored) {
    const key = row.source.family + '\n' + row.passage.text;
    if (seenPassages.has(key)) continue;
    if ((perSource.get(row.source.id) ?? 0) >= 2) continue;
    const text = row.passage.text.slice(0, 1600);
    if (characters + text.length > 14000) continue;
    const before = row.source.passages[row.index - 1];
    const after = row.source.passages[row.index + 1];
    selected.push({ sourceId: row.source.id, family: row.source.family, locator: row.passage.locator, text,
      context: [before?.text.slice(-180), after?.text.slice(0, 180)].filter(Boolean).join(' … ') });
    perSource.set(row.source.id, (perSource.get(row.source.id) ?? 0) + 1);
    seenPassages.add(key);
    characters += text.length;
    if (selected.length === 12) break;
  }
  return selected;
}

export function passageFingerprint(cards: ReturnType<typeof retrieveResearchPassages>): string {
  return createHash('sha256').update(JSON.stringify(cards)).digest('hex');
}
