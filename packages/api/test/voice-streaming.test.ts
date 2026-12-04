import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { SpeechTextProcessor, sanitizeForSpeech } from '../src/voice/SpeechTextProcessor.js';
import { VoiceboxClient } from '../src/voice/VoiceboxClient.js';
import { CliAudioPlayer } from '../src/voice/CliAudioPlayer.js';
import { CliVoiceSession } from '../src/voice/CliVoiceSession.js';

test('sanitizeForSpeech strips markdown, links, URLs, and bullet prefixes', () => {
  const input = '## Update\n- Check **this** [report](https://example.com/a) at https://foo.bar/baz and `status`.';
  assert.equal(sanitizeForSpeech(input), 'Update Check this report at and status.');
});

test('SpeechTextProcessor drops split <think> and fenced tool/code blocks while keeping prose', () => {
  const proc = new SpeechTextProcessor({ firstChunkMinChars: 20, minChunkChars: 20 });
  const tokens = [
    '<thi',
    'nk>Internal chain of thought that must stay silent.</thi',
    'nk>Good afternoon, sir. ',
    'I am compiling your report now.\n``',
    '`pdf_create\n{"filename":"report.pdf","content":"# Hi"}\n``',
    '`\nHere is a snippet:\n```ts\nconst x = 1;\n```\nEverything is ready for review.',
  ];

  const chunks: string[] = [];
  for (const tok of tokens) {
    chunks.push(...proc.push(tok));
  }
  chunks.push(...proc.flush());

  const joined = chunks.join(' ');
  assert.doesNotMatch(joined, /Internal chain of thought/);
  assert.doesNotMatch(joined, /pdf_create|filename|const x/);
  assert.match(joined, /Good afternoon, sir\./);
  assert.match(joined, /I am compiling your report now\./);
  assert.match(joined, /Everything is ready for review\./);
});

test('SpeechTextProcessor avoids splitting decimals and abbreviations, and chunks long text', () => {
  const proc = new SpeechTextProcessor({
    firstChunkMinChars: 30,
    minChunkChars: 30,
    targetMaxChars: 90,
    hardMaxChars: 130,
  });

  const input =
    'Dr. Smith measured 3.14 volts during the initial run, and the telemetry stayed nominal across every subsystem without any drift whatsoever.';
  const chunks = [...proc.push(input), ...proc.flush()];

  assert.ok(chunks.length >= 2, `Expected long sentence to split into >= 2 chunks, got ${chunks.length}`);
  assert.ok(chunks[0].startsWith('Dr. Smith measured 3.14 volts'));
  for (const ch of chunks) {
    assert.ok(ch.length <= 135, `Chunk exceeded max length: ${ch.length}`);
  }
});

test('VoiceboxClient probes /openapi.json and falls back from /generate/stream 404 to fast polling', async () => {
  const calls: string[] = [];
  let audioPollCount = 0;

  const mockFetch: typeof fetch = async (url) => {
    const u = String(url);
    calls.push(u);

    if (u.endsWith('/openapi.json')) {
      return new Response(JSON.stringify({ paths: { '/generate/stream': {}, '/generate': {} } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/generate/stream')) {
      return new Response('Not Found', { status: 404 });
    }
    if (u.endsWith('/generate')) {
      return new Response(JSON.stringify({ id: 'gen-123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/audio/gen-123')) {
      audioPollCount++;
      if (audioPollCount < 2) {
        return new Response('pending', { status: 500 });
      }
      return new Response(new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const client = new VoiceboxClient({
    baseUrl: 'http://127.0.0.1:17493',
    profileId: 'prof-1',
    pollInitialMs: 5,
    pollMaxMs: 10,
    fetchImpl: mockFetch,
  });

  const caps = await client.probeCapabilities();
  assert.equal(caps.reachable, true);
  assert.equal(caps.strategy, 'generate-stream');

  const wav = await client.synthesize('Hello sir.');
  assert.equal(wav.length, 8);
  assert.equal(client.getStrategy(), 'generate-poll');
  assert.equal(audioPollCount, 2);
});

test('CliAudioPlayer enforces bounded concurrency, strict playback order, and temp cleanup', async () => {
  let inFlight = 0;
  let maxObservedInFlight = 0;
  const playedOrder: string[] = [];
  const createdFiles: string[] = [];

  const player = new CliAudioPlayer({
    maxConcurrentSynth: 1,
    synthesizer: async (text) => {
      inFlight++;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
      await new Promise((r) => setTimeout(r, text.includes('First') ? 25 : 5));
      inFlight--;
      return Buffer.from(`WAV:${text}`);
    },
    playFile: async (filePath) => {
      createdFiles.push(filePath);
      const { readFile } = await import('node:fs/promises');
      const data = await readFile(filePath, 'utf8');
      playedOrder.push(data);
    },
  });

  player.beginTurn();
  player.enqueue('First chunk.');
  player.enqueue('Second chunk.');
  player.enqueue('Third chunk.');
  await player.waitForIdle();

  assert.equal(maxObservedInFlight, 1);
  assert.deepEqual(playedOrder, ['WAV:First chunk.', 'WAV:Second chunk.', 'WAV:Third chunk.']);
  for (const filePath of createdFiles) {
    assert.equal(existsSync(filePath), false, `Temp file was not deleted: ${filePath}`);
  }
});

test('CliAudioPlayer stop() interrupts active playback and aborts queued synthesis', async () => {
  let aborted = false;
  let playbackStartedResolve!: () => void;
  const playbackStarted = new Promise<void>((r) => {
    playbackStartedResolve = r;
  });

  const player = new CliAudioPlayer({
    synthesizer: async (_text, signal) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return Buffer.from('RIFFtest');
    },
    playFile: async (_filePath, signal) => {
      playbackStartedResolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  });

  player.beginTurn();
  player.enqueue('Long sentence to interrupt mid-playback.');
  await playbackStarted;
  player.enqueue('Never synthesized second sentence.');
  player.stop();
  await player.waitForIdle();

  assert.equal(aborted, true);
  assert.equal(player.hasPendingWork(), false);
});

test('CliVoiceSession streams tokens to audio while skipping tool blocks', async () => {
  const spoken: string[] = [];
  const mockFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/openapi.json')) {
      return new Response(JSON.stringify({ paths: { '/generate': {} } }), { status: 200 });
    }
    if (u.endsWith('/generate')) {
      const body = JSON.parse(String(init?.body)) as { text: string };
      spoken.push(body.text);
      return new Response(JSON.stringify({ id: `gen-${spoken.length}` }), { status: 200 });
    }
    if (u.includes('/audio/')) {
      return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const voicebox = new VoiceboxClient({
    baseUrl: 'http://127.0.0.1:17493',
    profileId: 'prof-1',
    pollInitialMs: 1,
    fetchImpl: mockFetch,
  });

  const playedFiles: string[] = [];
  const player = new CliAudioPlayer({
    synthesizer: (text, signal) => voicebox.synthesize(text, { signal }),
    playFile: async (filePath) => {
      playedFiles.push(filePath);
    },
  });

  const session = new CliVoiceSession({ voicebox, player });
  await session.setEnabled(true);

  session.beginTurn();
  session.pushToken('Checking your notes now, sir. ');
  session.pushToken('```file_write\n{"path":"notes.md","content":"hello"}\n``` ');
  session.pushToken('All done!');
  session.endStream();
  await session.waitForPlayback();

  assert.equal(playedFiles.length >= 1, true);
  assert.doesNotMatch(spoken.join(' '), /file_write|notes\.md/);
  assert.match(spoken.join(' '), /Checking your notes now, sir\./);
  assert.match(spoken.join(' '), /All done!/);
});
