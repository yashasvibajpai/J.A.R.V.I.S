import test from 'node:test';
import assert from 'node:assert/strict';
import {
  c,
  CliLogManager,
  formatInlineMarkdown,
  MarkdownStreamRenderer,
  renderMarkdownToAnsi,
} from '../src/cli/terminal-ui.js';

test('formatInlineMarkdown renders bold, italic, and inline code without raw *why* markers', () => {
  const rendered = formatInlineMarkdown('As for *why* — **bold** and `const x = 1`');
  assert.doesNotMatch(rendered, /\*why\*/);
  assert.doesNotMatch(rendered, /\*\*bold\*\*/);
  assert.match(rendered, new RegExp(`${c.italic.replace('[', '\\[')}why`));
  assert.match(rendered, new RegExp(`${c.bold.replace('[', '\\[')}bold`));
  assert.match(rendered, /`const x = 1`/);
});

test('MarkdownStreamRenderer handles chunked streaming across lines and fenced code blocks', () => {
  const md = new MarkdownStreamRenderer();
  let out = '';
  out += md.push('# Title\n');
  out += md.push('- First *item*\n```ts\nconst a = ');
  out += md.push('42;\n```\nFinal line');
  out += md.flush();

  assert.match(out, /Title/);
  assert.match(out, /•/);
  assert.match(out, /const a = 42;/);
  assert.match(out, /Final line/);
  assert.doesNotMatch(out, /\*item\*/);
});

test('renderMarkdownToAnsi formats multi-line markdown cleanly', () => {
  const out = renderMarkdownToAnsi('**JARVIS** is *ready*.');
  assert.doesNotMatch(out, /\*\*|\*/);
});

test('CliLogManager compresses routine logs, highlights faults in red, and isolates background logs', () => {
  const logs = new CliLogManager();
  logs.install();
  try {
    logs.beginTurn();
    console.log('[profile] injected profile (v13)');
    console.log('[memory] recalled 5 memories');
    console.log('[gbrain] ✓ Context successfully injected into system prompt');
    console.warn('[lancedb] Vector dimension mismatch (query vector: 256). Skipping RAG match.');
    console.log('[router] quick (effort: default) → streaming via google/gemini-2.5-flash');
    logs.endTurn();

    // Background log after turn ends
    console.log('[memory:bg] stored: [goal] Become a polymath');

    const { summaryLine, faultLines } = logs.formatTurnSummary();
    assert.match(summaryLine, /profile/);
    assert.match(summaryLine, /5 mem/);
    assert.match(summaryLine, /gbrain/);
    assert.match(summaryLine, /google\/gemini-2\.5-flash/);

    assert.equal(faultLines.length, 1);
    assert.match(faultLines[0], /✖ \[lancedb\] Vector dimension mismatch/);

    assert.equal(logs.getLastTurnLogs().length, 5);
    assert.equal(logs.getBackgroundLogs().length, 1);
    assert.equal(logs.getBackgroundLogs()[0].tag, 'memory:bg');
  } finally {
    logs.uninstall();
  }
});
