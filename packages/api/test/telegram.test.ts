import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramService } from '../src/services/TelegramService.js';

test('TelegramService - Configuration and State', () => {
  const unconfigured = new TelegramService({ botToken: '' });
  assert.equal(unconfigured.isConfigured(), false);
  assert.equal(unconfigured.hasDefaultChat(), false);

  const configured = new TelegramService({
    botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
    defaultChatId: 987654321,
  });
  assert.equal(configured.isConfigured(), true);
  assert.equal(configured.hasDefaultChat(), true);
  assert.equal(configured.getDefaultChatId(), 987654321);
});

test('TelegramService - Message Delivery & Chunking', async (t) => {
  const requests: { url: string; body: any }[] = [];
  const originalFetch = globalThis.fetch;

  // Mock global fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    requests.push({ url, body });

    if (url.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { id: 123456, is_bot: true, first_name: 'JarvisBot', username: 'jarvis_test_bot' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/sendMessage')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: requests.length + 100 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ ok: false, description: 'Not found' }), { status: 404 });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const service = new TelegramService({
    botToken: 'fake-token-123',
    defaultChatId: 999888,
  });

  await t.test('getMe retrieves bot identity', async () => {
    const res = await service.getMe();
    assert.equal(res.ok, true);
    assert.equal(res.result?.username, 'jarvis_test_bot');
  });

  await t.test('sendMessage delivers to default chat ID', async () => {
    requests.length = 0;
    const res = await service.sendMessage('Hello from JARVIS');
    assert.equal(res.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.chat_id, 999888);
    assert.equal(requests[0].body.text, 'Hello from JARVIS');
  });

  await t.test('sendMessage chunks messages longer than 4000 characters', async () => {
    requests.length = 0;
    const longText = 'A'.repeat(3000) + '\n\n' + 'B'.repeat(3000);
    const res = await service.sendMessage(longText);
    assert.equal(res.ok, true);
    assert.equal(requests.length, 2);
    assert.ok(requests[0].body.text.length <= 4000);
    assert.ok(requests[1].body.text.length <= 4000);
  });

  await t.test('sendNotification formats title and body', async () => {
    requests.length = 0;
    const res = await service.sendNotification('System Alert', 'Core temperatures nominal', { priority: 'urgent' });
    assert.equal(res.ok, true);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].body.text.includes('🚨 *System Alert*'));
    assert.equal(requests[0].body.parse_mode, 'Markdown');
  });

  await t.test('processUpdates enforces chat ID allowlist and advances offset', async () => {
    const handled: Array<{ chatId: number; text: string }> = [];
    const nextOffset = await service.processUpdates(
      [
        {
          update_id: 10,
          message: { message_id: 1, chat: { id: 111111, type: 'private' }, date: 0, text: 'Unauthorized' },
        },
        {
          update_id: 11,
          message: { message_id: 2, chat: { id: 999888, type: 'private' }, date: 0, text: '  Hello JARVIS  ' },
        },
      ],
      async (msg) => {
        handled.push({ chatId: msg.chatId, text: msg.text });
      }
    );

    assert.equal(nextOffset, 12);
    assert.deepEqual(handled, [{ chatId: 999888, text: 'Hello JARVIS' }]);
  });

  await t.test('startPolling fails closed when defaultChatId is missing', () => {
    const noChat = new TelegramService({ botToken: 'fake-token-123' });
    const stop = noChat.startPolling(async () => {});
    assert.equal(typeof stop, 'function');
    stop();
  });
});
