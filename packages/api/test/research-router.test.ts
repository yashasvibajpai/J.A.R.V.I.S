import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Message } from '@jarvis/shared';
import { buildProviderRegistry } from '../src/engine/provider-registry.js';
import { SmartRouter, ResearchQuotaWait, type ResearchAttemptOutcome } from '../src/engine/SmartRouter.js';
import type { ResearchPhase } from '../src/engine/ResearchModelOutput.js';
import { SQLiteProviderQuota } from '../src/stores/SQLiteProviderQuota.js';

const superModel = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const glm = 'z-ai/glm-5.3-flash';
const writer = 'mistralai/mistral-large-4-1t-a52b';
const lightning = 'nvidia/nemotron-3.5-lightning-30b-a3b';

function nvidiaRegistry(t: TestContext, env: Record<string, string> = {}) {
  const overrides = { JARVIS_NVIDIA_NIM_ENABLED: 'true', NVIDIA_API_KEY: 'test-only-nvidia-key', ...env };
  const previous = Object.entries(overrides).map(([key, value]) => {
    const original = process.env[key];
    process.env[key] = value;
    return [key, original] as const;
  });
  t.after(() => previous.forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  return buildProviderRegistry().filter(profile => profile.providerId === 'nvidia-nim');
}

function tracker() {
  const attempts: { model: string; outcome?: ResearchAttemptOutcome; error?: string }[] = [];
  return {
    attempts,
    start(_provider: string, model: string) {
      return String(attempts.push({ model }) - 1);
    },
    finish(id: string, outcome: ResearchAttemptOutcome, _usage?: unknown, _estimated?: boolean, details?: { error?: string }) {
      Object.assign(attempts[Number(id)], { outcome, error: details?.error });
    },
  };
}

function chatResponse(content: string | null, finishReason = 'stop', reasoning?: string) {
  return Response.json({
    choices: [{ message: { content, reasoning_content: reasoning }, finish_reason: finishReason }],
    usage: { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 },
  });
}

function stubFetch(t: TestContext, handle: (body: Record<string, unknown>) => Response) {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://integrate.api.nvidia.com/v1/chat/completions');
    return handle(JSON.parse(String(init?.body)));
  });
}

function research(router: SmartRouter, phase: ResearchPhase, trace = tracker(), priorModelId?: string, content = 'Review the evidence.') {
  const messages: Message[] = [{ role: 'user', content }];
  return router.researchChat(messages, trace, new AbortController().signal, { phase, priorModelId });
}

test('NIM routes each phase, uses documented native schemas, and prefers a different audit model family', async t => {
  const responses = [
    [glm, { questions: [{ lens: 'depth', question: 'What changed?', rationale: 'Find the primary record.' }] }],
    [lightning, { claims: [] }],
    [glm, { claims: [] }],
    [superModel, { audits: [{ claimId: 'claim_1', validLinks: [] }] }],
    [glm, { audits: [{ claimId: 'claim_1', validLinks: [] }] }],
    [writer, { summary: [{ text: 'A supported finding.', claimIds: ['claim_1'] }], sections: [], implications: [] }],
    [superModel, { accepted: [] }],
  ] as const;
  let position = 0;
  stubFetch(t, body => {
    const [model, response] = responses[position++];
    assert.equal(body.model, model);
    assert.equal(body.temperature, 0.2);
    if (model === superModel) {
      assert.equal(body.reasoning_effort, 'low');
      assert.equal((body.response_format as { type: string }).type, 'json_schema');
    } else {
      assert.equal(body.response_format, undefined);
    }
    if (model === writer) assert.equal(body.reasoning_effort, 'none');
    if (model === lightning) assert.equal(body.reasoning_budget, 768);
    return chatResponse(JSON.stringify(response));
  });
  const router = new SmartRouter(nvidiaRegistry(t, { JARVIS_NVIDIA_NIM_RPM: '10' }), new SQLiteProviderQuota(':memory:'));
  await research(router, 'deep_plan');
  await research(router, 'deep_review');
  await research(router, 'deep_review', tracker(), undefined, 'A'.repeat(25_000));
  await research(router, 'deep_verify', tracker(), glm);
  await research(router, 'deep_verify', tracker(), lightning);
  await research(router, 'deep_synthesize');
  await research(router, 'deep_check_briefing', tracker(), writer);
  assert.equal(position, responses.length);
});

test('research falls back on reasoning-only, truncated, malformed, and structurally invalid replies', async t => {
  const responses = [
    chatResponse(null, 'stop', 'I am thinking.'),
    chatResponse('{"claims":[]}', 'length'),
    chatResponse('not JSON'),
    chatResponse('{"claims":[{"text":"missing evidence"}]}'),
    chatResponse('<think>reviewed</think>\n```json\n{"claims":[]}\n```'),
  ];
  let calls = 0;
  stubFetch(t, () => responses[calls++]);
  const profiles = nvidiaRegistry(t, { JARVIS_NVIDIA_NIM_MODELS: 'all' });
  const quota = new SQLiteProviderQuota(':memory:');
  const trace = tracker();
  const result = await research(new SmartRouter(profiles, quota), 'deep_review', trace);
  assert.deepEqual(JSON.parse(result), { claims: [] });
  assert.deepEqual(trace.attempts.map(attempt => attempt.outcome),
    ['reasoning_only', 'truncated', 'invalid_json', 'invalid_schema', 'succeeded']);
  assert.equal(quota.read(profiles[0].quotaKey!)?.tokensToday, 500);
});

test('NIM reserves model and account quotas atomically across routers and honors Retry-After', async t => {
  let calls = 0;
  stubFetch(t, body => {
    calls++;
    if (body.model === lightning) return chatResponse('{"claims":[]}');
    return Response.json({ message: 'rate limited' }, { status: 429, headers: { 'Retry-After': '77' } });
  });
  const profiles = nvidiaRegistry(t, { JARVIS_NVIDIA_NIM_NVIDIA_NEMOTRON_3_5_LIGHTNING_30B_A3B_RPM: '1' });
  const quota = new SQLiteProviderQuota(':memory:');
  await research(new SmartRouter(profiles, quota), 'deep_review');
  const trace = tracker();
  const second = new SmartRouter(buildProviderRegistry().filter(profile => profile.researchPool), quota);
  const start = Date.now();
  await assert.rejects(research(second, 'deep_review', trace), error => error instanceof ResearchQuotaWait && error.retryAt >= start + 77_000);
  assert.deepEqual(trace.attempts.map(attempt => [attempt.model, attempt.outcome]), [[glm, 'rate_limited']]);
  assert.equal(quota.read(profiles[0].quotaKey!)?.requestsToday, 2);
  assert.equal(quota.read(profiles[0].quotaKey!)?.tokensToday, 100);
  assert.equal(calls, 2);
});

test('a billing error suspends the NIM key and paid profiles never enter research fallback', async t => {
  let calls = 0;
  stubFetch(t, () => {
    calls++;
    return Response.json({ message: 'Payment required' }, { status: 402 });
  });
  const profiles = nvidiaRegistry(t);
  const paid = { ...profiles[0], providerId: 'paid-test', tier: 'paid' as const, researchPool: undefined };
  const quota = new SQLiteProviderQuota(':memory:');
  await assert.rejects(research(new SmartRouter([...profiles, paid], quota), 'deep_review'), /402/);
  const freshProfiles = buildProviderRegistry().filter(profile => profile.researchPool);
  await assert.rejects(research(new SmartRouter([...freshProfiles, paid], quota), 'deep_plan'), /suspended after HTTP 402/);
  assert.equal(calls, 1);
});

test('an unavailable NIM model is suspended without blocking other models on the key', async t => {
  const models: unknown[] = [];
  stubFetch(t, body => {
    models.push(body.model);
    return body.model === lightning
      ? Response.json({ message: 'Model not found' }, { status: 404 })
      : chatResponse('{"claims":[]}');
  });
  const profiles = nvidiaRegistry(t);
  const router = new SmartRouter(profiles, new SQLiteProviderQuota(':memory:'));
  await research(router, 'deep_review');
  await research(router, 'deep_review');
  assert.deepEqual(models, [lightning, glm, glm]);
});

test('NIM stays disabled without a key and limits enabled models to the Free Endpoint allowlist', t => {
  assert.deepEqual(nvidiaRegistry(t, { NVIDIA_API_KEY: '', NVIDIA_NIM_API_KEY: '' }), []);
  process.env.NVIDIA_API_KEY = 'test-only-nvidia-key';
  const previous = process.env.JARVIS_NVIDIA_NIM_MODELS;
  t.after(() => {
    if (previous === undefined) delete process.env.JARVIS_NVIDIA_NIM_MODELS;
    else process.env.JARVIS_NVIDIA_NIM_MODELS = previous;
  });
  process.env.JARVIS_NVIDIA_NIM_MODELS = 'not/allowlisted';
  assert.throws(() => buildProviderRegistry(), /must contain supported NVIDIA Free Endpoint model IDs/);
});

test('repeated invalid replies open a persisted research circuit and one successful probe closes it', async t => {
  let calls = 0;
  stubFetch(t, () => ++calls <= 2 ? chatResponse('{"claims":[]}', 'length') : chatResponse('{"claims":[]}'));
  const profiles = nvidiaRegistry(t, { JARVIS_NVIDIA_NIM_MODELS: lightning });
  const quota = new SQLiteProviderQuota(':memory:');
  const router = new SmartRouter(profiles, quota);
  await assert.rejects(research(router, 'deep_review'), /output limit/);
  await assert.rejects(research(router, 'deep_review'), /output limit/);
  await assert.rejects(research(new SmartRouter(profiles, quota), 'deep_review'), ResearchQuotaWait);
  assert.equal(calls, 2);
  const modelQuota = profiles[0].researchPool!.modelQuota;
  quota.update(modelQuota.key, modelQuota.state, state => { state.researchProbeAt = Date.now() - 1; });
  await research(router, 'deep_review');
  assert.equal(calls, 3);
  assert.equal(quota.read(modelQuota.key)?.researchProbeAt, undefined);
});

test('research honors a separate output-token allowance and reserves NIM capacity for publication', async t => {
  let calls = 0;
  stubFetch(t, body => {
    calls++;
    assert(body.max_tokens === 1000 || body.model === writer);
    return body.model === writer
      ? chatResponse('{"summary":[],"sections":[],"implications":[]}')
      : chatResponse('{"claims":[]}');
  });
  const profiles = nvidiaRegistry(t);
  const standard = { ...profiles.find(profile => profile.modelId === lightning)!, providerId: 'output-limited',
    quotaKey: undefined, researchPool: undefined, limits: { rpm: 20, rpd: 200, tokensPerDay: 50_000, outputTokensPerMinute: 1000 } };
  const quota = new SQLiteProviderQuota(':memory:');
  const standardRouter = new SmartRouter([standard], quota);
  await research(standardRouter, 'deep_review');
  await assert.rejects(research(standardRouter, 'deep_review'), ResearchQuotaWait);
  assert.equal(calls, 1);

  const nvidiaRouter = new SmartRouter(profiles, quota);
  quota.update(profiles[0].quotaKey!, profiles[0].state, state => { state.tokensToday = 271_000; });
  await assert.rejects(research(nvidiaRouter, 'deep_review'), ResearchQuotaWait);
  await research(nvidiaRouter, 'deep_synthesize');
  assert.equal(calls, 2);
});
