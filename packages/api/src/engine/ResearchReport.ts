import type { DeepResearchState, ResearchBriefingPoint, ResearchClaim, ResearchSource } from '../stores/ResearchWorkspace.js';

const inline = (value: string) => value.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>]/g, '\\$&');
const labels: Record<ResearchClaim['verdict'], string> = {
  corroborated: 'Corroborated', 'single-source': 'Single source', disputed: 'Disputed',
  'under-review': 'Under review', insufficient: 'Insufficient evidence',
};

function conciseHeading(value: string, limit: number): string {
  const text = value.replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
  if (!text) return 'Research briefing';
  if (text.length <= limit) return text[0].toUpperCase() + text.slice(1);
  const clipped = text.slice(0, limit + 1).replace(/\s+\S*$/, '').replace(/[,;:]$/, '')
    .replace(/\s+(?:a|an|and|as|at|by|for|in|of|on|or|that|the|to|with)$/i, '');
  return clipped[0]?.toUpperCase() + clipped.slice(1) || 'Research briefing';
}

function topicTitle(topic: string): string {
  const cleaned = topic.replace(/^(?:research|investigate|explain|tell me about)\s+/i, '')
    .replace(/^how (?:can|should|do) (?:I|we)\s+/i, 'How to ')
    .replace(/^how to (?:move towards |work towards )?(?:being|become|becoming)\b/i, 'Becoming')
    .replace(/\b(ai|gdp|llm|pdf)\b/gi, word => word.toUpperCase());
  const [first, ...rest] = cleaned.split(/(?<=[.!?])\s+/);
  const extra = /^I am (?:also )?interested in ([^.?!]+)[.!?]?$/i.exec(rest[0] ?? '')?.[1];
  const profession = /^(Becoming (?:a|an) .+?) as (?:a|an) (.+?) engineer[.!?]?$/i.exec(first);
  if (extra && profession) {
    const areas = [...profession[2].split(/\s+and\s+/i), extra];
    return conciseHeading(`${profession[1]} across ${new Intl.ListFormat('en').format(areas)}`, 90);
  }
  if (extra && first.length < 74) return conciseHeading(`${first.replace(/[.!?]+$/, '')} with an interest in ${extra}`, 90);
  return conciseHeading(first, 90);
}

const themePatterns: [RegExp, string][] = [
  [/foundational knowledge|foundational skills|fundamentals/i, 'Foundational skills'],
  [/core competenc|competency models/i, 'Core competencies'],
  [/learning method|learning practic|skill acquisition/i, 'Learning methods'],
  [/career paths?|professional roles?|job opportunities/i, 'Career paths'],
  [/documented cases|case studies|real.world examples/i, 'Practical examples'],
  [/synthesize knowledge|across disciplines|disparate fields/i, 'Cross-domain applications'],
  [/constraints|impractical|trade.off/i, 'Constraints and trade-offs'],
  [/cognitive.*emotional|traits and behavior/i, 'Traits and habits'],
  [/economic mechanism|transmi(?:t|ssion)|wider economy/i, 'Economic transmission'],
  [/market signals|key indicators|early warnings?/i, 'Indicators to watch'],
  [/projected.*invest|investment.*forecast|annual invest/i, 'Investment outlook'],
  [/historical analog|dot.com|historical compar/i, 'Historical comparisons'],
  [/environment|emissions/i, 'Environmental impacts'],
  [/policy|regulat/i, 'Policy and regulation'],
];

function namedTheme(question: string): string | undefined {
  return themePatterns.find(([pattern]) => pattern.test(question))?.[1];
}

function themeTitle(question: string): string {
  const cleaned = question.replace(/[\*_]/g, '').trim();
  return namedTheme(cleaned) ?? (cleaned.length <= 76 ? cleaned : 'Additional evidence');
}

export function renderDeepReport(
  topic: string, state: DeepResearchState, reason = 'Interim briefing · Research in progress',
  options: { final?: boolean; asOf?: string } = {},
): string {
  const sources = new Map(state.sources.filter(source => !source.error && source.passages.length).map(source => [source.id, source]));
  const citedClaims = new Set<string>();
  const used = new Map<string, { source: ResearchSource; number: number; locators: Set<string> }>();
  const workKey = (source: ResearchSource) => {
    const original = state.sources.find(item => item.id === source.alternativeFor) ?? source;
    return original.originId || source.originId || original.url;
  };
  const findings = state.claims.filter(claim => !claim.supersededBy && claim.audit === 'checked' &&
    claim.verdict !== 'insufficient' && claim.verdict !== 'under-review' && claim.evidence.some(link => sources.has(link.sourceId)));
  const byId = new Map(findings.map(claim => [claim.id, claim]));
  const briefing = options.final && state.synthesis?.status === 'ready' ? state.synthesis.briefing : undefined;
  const priority = new Map(state.questions.map(question => [question.id, question.priority + (question.lens === 'tangent' ? 0 : 4)]));
  const score = (claim: ResearchClaim) => (claim.verdict === 'corroborated' ? 100 : claim.verdict === 'disputed' ? 30 : 0) +
    (priority.get(claim.questionId) ?? 0);
  const ordered = [...findings].sort((a, b) => score(b) - score(a));
  const evidenceLinks = (claims: ResearchClaim[]) => {
    for (const claim of claims) citedClaims.add(claim.id);
    const numbers = new Map<number, { url: string; page?: string }>();
    const perClaim = claims.map(claim => claim.evidence.filter(link => sources.has(link.sourceId)).sort((a, b) =>
      Number(b.relation === 'supports') - Number(a.relation === 'supports')));
    const links = [...perClaim.flatMap(links => links.slice(0, 1)), ...perClaim.flatMap(links => links.slice(1))];
    const limit = Math.max(3, claims.length);
    for (const link of links) {
      const source = sources.get(link.sourceId);
      if (!source) continue;
      const key = workKey(source);
      let entry = used.get(key);
      if (!entry) {
        if (numbers.size >= limit) continue;
        entry = { source, number: used.size + 1, locators: new Set() };
        used.set(key, entry);
      }
      if (numbers.has(entry.number) || numbers.size >= limit) continue;
      const locator = link.locator.split(/\s*·\s*passage\b/i)[0];
      if (locator) entry.locators.add(locator);
      numbers.set(entry.number, { url: source.url, page: /^Page (\d+)\b/i.exec(locator)?.[1] });
    }
    return numbers.size ? ' (' + [...numbers].map(([number, entry]) =>
      `[${number}${entry.page ? `, p. ${entry.page}` : ''}](<${entry.url}>)`).join(', ') + ')' : '';
  };
  const claimLine = (claim: ResearchClaim) => {
    const label = claim.verdict === 'corroborated' ? '' : `**${labels[claim.verdict]}.** `;
    return label + inline(claim.text) + evidenceLinks([claim]);
  };
  const pointLine = (point: ResearchBriefingPoint, interpretation = false) => {
    const claims = point.claimIds.flatMap(id => byId.get(id) ?? []);
    if (claims.length !== new Set(point.claimIds).size || !claims.length) return '';
    const label = interpretation ? (state.actionPlan ? 'Recommendation' : 'Interpretation')
      : claims.some(claim => claim.verdict === 'disputed') ? 'Disputed'
      : claims.every(claim => claim.verdict === 'single-source') ? 'Single source' : undefined;
    return (label ? `**${label}.** ` : '') + inline(point.text) + evidenceLinks(claims);
  };
  const gaps = state.questions.filter(question => question.status !== 'answered')
    .sort((a, b) => (priority.get(b.id) ?? 0) - (priority.get(a.id) ?? 0));
  const corroborated = findings.filter(claim => claim.verdict === 'corroborated').length;
  const status = options.final ? (gaps.length ? 'Completed with open questions' : 'Completed')
    : /\b(?:stopped?|checkpoint)\b/i.test(reason) ? 'Stopped checkpoint' : 'Interim briefing';
  const date = options.asOf && !Number.isNaN(Date.parse(options.asOf)) ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' }).format(new Date(options.asOf)) : '';
  const lines = [`# ${inline(briefing?.title ?? topicTitle(topic))}`, '',
    ...(briefing?.scope ? [inline(briefing.scope), ''] : []),
    `*${[status, date].filter(Boolean).join(' · ')}*`, '', '## Bottom line', ''];

  const summary = briefing?.summary.map(point => pointLine(point)).filter(Boolean) ?? [];
  let fallbackLeadId: string | undefined;
  if (summary.length) lines.push(...summary.flatMap(point => [point, '']));
  else {
    const practical = state.actionPlan || /\b(?:how to|how (?:can|should|do) (?:i|we)|learning roadmap)\b/i.test(topic);
    const terms = (value: string) => new Set((value.toLowerCase().match(/[\p{L}]{3,}/gu) ?? [])
      .filter(word => !/^(?:the|and|how|are|for|from|with|into|towards|also|will|about|future|resulting)$/.test(word))
      .map(word => word.replace(/s$/, '')));
    const subject = terms(topic);
    const outcome = [...subject].at(-1);
    const relevance = (claim: ResearchClaim) => {
      const words = [...terms(claim.text)];
      return words.filter(word => subject.has(word)).length + (outcome && words.includes(outcome) ? 2 : 0);
    };
    const lead = practical
      ? ordered.find(claim => claim.verdict === 'corroborated' && /practic|skills|proficien|require|enable/i.test(claim.text) &&
        !/\b(?:curricula|guidelines|competenc(?:y|ies) framework|standard)\b/i.test(claim.text)) ?? ordered[0]
      : [...ordered].sort((a, b) => relevance(b) - relevance(a))[0];
    fallbackLeadId = lead?.id;
    lines.push(lead ? claimLine(lead) : 'The investigation has not yet established an audited finding.', '');
    if (gaps.length) {
      const topics = [...new Set(gaps.slice(0, 2).flatMap(question => namedTheme(question.question) ?? []))];
      const undecided = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(topics.map(theme => theme[0].toLowerCase() + theme.slice(1)));
      lines.push(undecided ? `**What remains open.** The available sources leave questions about ${inline(undecided)}.`
        : 'See Pending research areas for the questions the evidence could not resolve.', '');
    }
  }

  const sections = briefing?.sections.map(section => ({
    heading: section.heading, paragraphs: section.points.map(point => pointLine(point)).filter(Boolean),
  })).filter(section => section.paragraphs.length) ?? [];
  if (sections.length || ordered.length > 1) {
    lines.push('## Findings', '');
    if (sections.length) {
      for (const section of sections) lines.push(`### ${inline(section.heading)}`, '', ...section.paragraphs.flatMap(point => [point, '']));
    } else {
      const groups = new Map<string, ResearchClaim[]>();
      for (const claim of ordered) {
        if (claim.id === fallbackLeadId) continue;
        const question = state.questions.find(item => item.id === claim.questionId);
        const heading = question ? themeTitle(question.question) : 'Additional evidence';
        const group = groups.get(heading) ?? [];
        if (group.length < 2) group.push(claim);
        groups.set(heading, group);
      }
      for (const [heading, claims] of [...groups].slice(0, 5)) {
        lines.push(`### ${inline(heading)}`, '',
          ...claims.flatMap(claim => [claimLine(claim), '']));
      }
    }
  }
  const implications = briefing?.implications.map(point => pointLine(point, true)).filter(Boolean) ?? [];
  if (implications.length) lines.push(`## ${state.actionPlan ? 'What to do next' : 'What the findings mean'}`, '',
    ...implications.flatMap(point => [point, '']));

  lines.push('## Method and limitations', '',
    (sources.size ? `JARVIS reviewed ${sources.size} readable source records. ${corroborated} finding${corroborated === 1 ? '' : 's'} had corroborating evidence. ` :
      'No source could be read, so JARVIS could not verify any findings. ') +
    (gaps.length ? `${gaps.length} of ${state.questions.length} research questions remain open or partially answered.`
      : 'See the references for the material cited in this briefing.'), '');
  if (!sections.length && ordered.length) lines.push('This brief summarizes the audited findings available at export.', '');
  const unavailable = state.sources.length - sources.size;
  if (unavailable) lines.push(`${unavailable} source record${unavailable === 1 ? ' was' : 's were'} unavailable or unreadable. Coverage reflects the sources JARVIS could inspect.`, '');

  if (used.size) {
    lines.push('## References', '');
    for (const { source, number, locators } of used.values()) {
      const location = [...locators].slice(0, 2).map(inline).join('; ');
      lines.push(`${number}. [${inline(source.title)}](<${source.url}>) — ${new URL(source.url).hostname}${location ? ` · ${location}` : ''}`);
    }
    lines.push('');
  }
  lines.push('## Pending research areas', '');
  for (const question of gaps.slice(0, 6)) {
    const statusLabel = question.outcome === 'blocked' ? 'Source access needed'
      : question.outcome === 'disputed' ? 'Disputed'
      : question.outcome === 'partial' ? 'Partially answered' : 'Open';
    lines.push(`- **${statusLabel}.** ${inline(question.question)}`);
    if (question.outcome === 'blocked') lines.push('  - Evidence gap: No original source could be read for this question.');
    else if (question.reason && !/reused the previous|no new relevant passages/i.test(question.reason)) {
      lines.push(`  - Evidence gap: ${inline(question.reason)}`);
    }
    const next = question.nextAction ?? question.answerEvidence;
    if (next) lines.push(`  - Evidence to look for: ${inline(next)}`);
  }
  if (gaps.length > 6) lines.push(`- ${gaps.length - 6} additional open questions are recorded in the research bundle.`);
  const unaudited = state.claims.filter(claim => !claim.audit || claim.audit === 'needs-review').length;
  if (unaudited) lines.push(`- Citation support remains to be checked for ${unaudited} finding${unaudited === 1 ? '' : 's'}.`);
  if (!gaps.length && !unaudited) lines.push(state.questions.length ? 'No pending areas were recorded.' : 'Identify the main questions and locate original sources.');
  if (citedClaims.size) lines.push('', `<!-- jarvis:claims ${[...citedClaims].join(' ')} -->`);
  return lines.join('\n') + '\n';
}
