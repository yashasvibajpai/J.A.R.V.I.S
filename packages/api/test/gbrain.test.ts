import test from 'node:test';
import assert from 'node:assert/strict';
import type { LLMProvider, MemoryStore } from '@jarvis/shared';
import { gbrainMiddleware, parseGBrainQueryOutput } from '../src/engine/gbrain-middleware.js';
import { gbrainExtractionMiddleware, shouldCaptureToGBrain } from '../src/engine/gbrain-extraction-middleware.js';
import { memoryExtractionMiddleware } from '../src/engine/memory-middleware.js';
import { GBrainService } from '../src/services/GBrainService.js';
import { buildResearchSlug } from '../src/engine/ResearchEngine.js';
import { Pipeline, systemPromptMiddleware } from '../src/engine/pipeline.js';

test('parseGBrainQueryOutput strips JUST_UPGRADED banner and formats JSON results + facts', () => {
  const raw = `JUST_UPGRADED 0.60.741.0 0.60.793.0\n${JSON.stringify({
    results: [
      { title: 'CFA Prep Brief', slug: 'research/cfa-prep', snippet: 'Focus on Ethics and FRA first.' },
    ],
    facts: [
      { entity: 'user', fact: 'Prefers TypeScript monorepos.' },
    ],
  })}`;

  const formatted = parseGBrainQueryOutput(raw);
  assert.doesNotMatch(formatted, /JUST_UPGRADED/);
  assert.match(formatted, /\*\*CFA Prep Brief\*\* \(`research\/cfa-prep`\): Focus on Ethics and FRA first\./);
  assert.match(formatted, /Fact \[user\]: Prefers TypeScript monorepos\./);
});

test('parseGBrainQueryOutput returns empty string for empty JSON arrays/results', () => {
  assert.equal(parseGBrainQueryOutput('JUST_UPGRADED 0.60.741.0 0.60.793.0\n[]'), '');
  assert.equal(parseGBrainQueryOutput(JSON.stringify({ results: [] })), '');
});

test('shouldCaptureToGBrain filters trivial greetings and short exchanges', () => {
  assert.equal(shouldCaptureToGBrain('hi', 'Hello! How can I help you today with your projects?'), false);
  assert.equal(shouldCaptureToGBrain('ok thanks!', 'You are welcome! Let me know if you need anything else.'), false);
  assert.equal(
    shouldCaptureToGBrain(
      'Remember that Project Atlas uses SQLite WAL and Express 5.',
      'Noted — I will keep SQLite WAL and Express 5 in mind for Project Atlas.'
    ),
    true
  );
});

test('gbrainExtractionMiddleware schedules capture non-blockingly via setImmediate', async () => {
  const prev = process.env.GBRAIN_ENABLED;
  process.env.GBRAIN_ENABLED = 'true';

  let capturedContent = '';
  let resolvedAfterPipeline = false;

  const pipeline = new Pipeline()
    .use(
      gbrainExtractionMiddleware(async (content) => {
        capturedContent = content;
      })
    )
    .use(async (ctx, next) => {
      ctx.response = 'Understood. Project Atlas will use SQLite WAL and Express 5 in production.';
      await next();
    });

  try {
    const ctx = await pipeline.run('Remember that Project Atlas uses SQLite WAL and Express 5.');
    // Immediately after pipeline.run resolves, capture is scheduled but hasn't blocked
    resolvedAfterPipeline = capturedContent === '';
    assert.equal(ctx.metadata.gbrainCaptureScheduled, true);
    assert.equal(resolvedAfterPipeline, true);

    // Flush setImmediate tick
    await new Promise((r) => setImmediate(r));
    assert.match(capturedContent, /Project Atlas uses SQLite WAL/);
  } finally {
    if (prev === undefined) delete process.env.GBRAIN_ENABLED;
    else process.env.GBRAIN_ENABLED = prev;
  }
});

test('Phase 3: buildResearchSlug generates structured research/<date>-<slug> identifiers', () => {
  const slug = buildResearchSlug('How do I prepare for CFA as a Software Engineer?!');
  assert.match(slug, /^research\/\d{4}-\d{2}-\d{2}-how-do-i-prepare-for-cfa-as-a-software-engineer$/);
  assert.equal(buildResearchSlug('   ').startsWith('research/'), true);
});

test('Phase 2: GBrainService routes query, remember, recall, forget, capture via MCP toolCaller', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const service = new GBrainService({
    toolCaller: async (name, args) => {
      calls.push({ name, args });
      if (name === 'query') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                results: [{ title: 'Atlas Note', slug: 'projects/atlas', snippet: 'Runs on port 4040' }],
              }),
            },
          ],
        };
      }
      if (name === 'recall') {
        return { facts: [{ entity: 'user', fact: 'Uses TypeScript monorepos' }] };
      }
      return { ok: true };
    },
  });

  const qOut = await service.query('Atlas port');
  assert.match(qOut, /\*\*Atlas Note\*\* \(`projects\/atlas`\): Runs on port 4040/);

  await service.remember('User lives in Bengaluru', { entity: 'user', kind: 'fact' });
  const rOut = await service.recall('user');
  assert.match(rOut, /Uses TypeScript monorepos/);

  await service.forget('fact_123');
  await service.capture('# Note', { slug: 'inbox/test', type: 'note' });

  assert.deepEqual(
    calls.map((c) => c.name),
    ['query', 'remember', 'recall', 'forget', 'capture']
  );
  assert.equal(calls[1].args.entity, 'user');
  assert.equal(calls[3].args.fact_id, 'fact_123');
});

test('Phase 2: gbrainMiddleware queries GBrainService and memoryExtractionMiddleware mirrors facts via remember()', async () => {
  const prev = process.env.GBRAIN_ENABLED;
  process.env.GBRAIN_ENABLED = 'true';

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const gbrain = new GBrainService({
    toolCaller: async (name, args) => {
      toolCalls.push({ name, args });
      if (name === 'query') {
        return { results: [{ title: 'Project Atlas', slug: 'atlas', snippet: 'Uses Postgres pgvector' }] };
      }
      return { ok: true };
    },
  });

  const mockLlm: LLMProvider = {
    name: 'mock',
    async chat() {
      return '[preference] User prefers Postgres over PGLite for GBrain';
    },
    async *stream() {
      yield 'ok';
    },
  };

  const memoryStore: MemoryStore = {
    add: async (content, category) => ({ id: 'm1', content, category, createdAt: Date.now() }),
    search: async () => [],
    getAll: async () => [],
    delete: async () => {},
    count: async () => 0,
  };

  const pipeline = new Pipeline()
    .use(systemPromptMiddleware('Core'))
    .use(gbrainMiddleware(mockLlm, 2200, gbrain))
    .use(memoryExtractionMiddleware(memoryStore, mockLlm, gbrain))
    .use(async (ctx, next) => {
      ctx.response = 'Got it, I will remember your Postgres preference.';
      await next();
    });

  try {
    const ctx = await pipeline.run('Tell me about my Project Atlas database preference');
    assert.equal(ctx.metadata.gbrainQueryRun, true);
    assert.match(ctx.messages[0].content, /Uses Postgres pgvector/);

    // Flush async memory extraction + GBrain remember mirror
    await new Promise((r) => setTimeout(r, 30));
    const rememberCall = toolCalls.find((c) => c.name === 'remember');
    assert.ok(rememberCall, 'memoryExtractionMiddleware should mirror non-duplicate fact to GBrain');
    assert.match(String(rememberCall.args.fact), /Postgres over PGLite/);
  } finally {
    if (prev === undefined) delete process.env.GBRAIN_ENABLED;
    else process.env.GBRAIN_ENABLED = prev;
  }
});

test('Phase 3: buildResearchSlug generates structured research/<date>-<slug> identifiers', () => {
  const slug = buildResearchSlug('How do I prepare for CFA as a Software Engineer?!');
  assert.match(slug, /^research\/\d{4}-\d{2}-\d{2}-how-do-i-prepare-for-cfa-as-a-software-engineer$/);
  assert.equal(buildResearchSlug('   ').startsWith('research/'), true);
});
