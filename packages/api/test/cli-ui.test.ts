import test from 'node:test';
import assert from 'node:assert/strict';
import {
  c,
  CliLogManager,
  formatInlineMarkdown,
  MarkdownStreamRenderer,
  renderMarkdownToAnsi,
} from '../src/cli/terminal-ui.js';
import {
  SLASH_COMMANDS,
  matchSlashCommands,
  formatSuggestionRow,
  moveWordBoundary,
  stripAnsi,
} from '../src/cli/slash-autocomplete.js';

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

test('matchSlashCommands suggests matching commands on prefix, subcommand, and description', () => {
  // Non-slash input returns no suggestions
  assert.deepEqual(matchSlashCommands('hello'), []);

  // Bare '/' returns primary commands
  const bare = matchSlashCommands('/');
  assert.ok(bare.length > 0);
  assert.ok(bare.some((item) => item.cmd === '/research'));
  assert.ok(bare.some((item) => item.cmd === '/voice'));

  // Partial prefix '/res' prioritizes /research variants
  const res = matchSlashCommands('/res');
  assert.equal(res[0].cmd, '/research');
  assert.ok(res.some((item) => item.cmd === '/research -d'));

  // Subcommand / segment match '/dash' finds /research dashboard
  const dash = matchSlashCommands('/dash');
  assert.equal(dash[0].cmd, '/research dashboard');

  // Typing freeform args after a command hides the dropdown
  assert.deepEqual(matchSlashCommands('/research quantum batteries'), []);

  // Typing space before subcommand still suggests matching subcommands
  const sub = matchSlashCommands('/research st');
  assert.ok(sub.some((item) => item.cmd === '/research status'));
  assert.ok(sub.some((item) => item.cmd === '/research stop'));
});

test('formatSuggestionRow includes bracketed description and respects max width', () => {
  const item = SLASH_COMMANDS.find((cItem) => cItem.cmd === '/research')!;
  const row = formatSuggestionRow(item, true, 20, 90);
  const plain = stripAnsi(row);

  assert.match(plain, /\/research <topic>/);
  assert.match(plain, /\[Start background research mission\]/);
  assert.ok(plain.length <= 90);

  const narrow = formatSuggestionRow(item, false, 20, 40);
  assert.ok(stripAnsi(narrow).length <= 40);
});

test('moveWordBoundary jumps cleanly across words and /approve matches autocomplete', () => {
  const sample = 'check git status   now';
  assert.equal(moveWordBoundary(sample, sample.length, -1), 19);
  assert.equal(moveWordBoundary(sample, 19, -1), 10);
  assert.equal(moveWordBoundary(sample, 10, -1), 6);
  assert.equal(moveWordBoundary(sample, 6, -1), 0);

  assert.equal(moveWordBoundary(sample, 0, 1), 6);
  assert.equal(moveWordBoundary(sample, 6, 1), 10);
  assert.equal(moveWordBoundary(sample, 10, 1), 19);
  assert.equal(moveWordBoundary(sample, 19, 1), sample.length);

  assert.ok(matchSlashCommands('/app').some((m) => m.cmd === '/approve'));
  assert.ok(matchSlashCommands('/friday ').some((m) => m.cmd === '/friday doctor'));
  assert.ok(matchSlashCommands('/friday qu').some((m) => m.cmd === '/friday questions'));
});
