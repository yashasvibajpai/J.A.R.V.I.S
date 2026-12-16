import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { readResearchPdf } from './ResearchSourceReader.js';

export interface MailCheck {
  tool: 'read_shared' | 'mailbox_tests';
  target: string;
  ok: boolean;
  detail: string;
  exitCode?: number;
}

/** Bounded v1 artifact reads (Markdown and PDF) and one fixed project test suite. No mail-provided shell command. */
export async function runMailboxChecks(body: string, sharedDir: string, repoRoot?: string): Promise<MailCheck[]> {
  const checks: MailCheck[] = [];
  const names = new Set(Array.from(body.matchAll(/(?:^|[\s`(])shared\/([\w.-]+\.(?:md|pdf))\b/gi), m => m[1]));
  for (const name of [...names].slice(0, 3)) {
    if (name.includes('..')) continue;
    const target = 'shared/' + name;
    const isPdf = name.toLowerCase().endsWith('.pdf');
    const maxBytes = isPdf ? 10_000_000 : 256_000;
    try {
      const dir = await realpath(sharedDir);
      if (dir !== join(await realpath(dirname(sharedDir)), 'shared')) throw new Error('Shared directory is outside the mailbox');
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > maxBytes) {
          throw new Error(`Expected a regular document under ${isPdf ? '10 MB' : '256 KB'}`);
        }
        const bytes = await file.readFile();
        const hash = createHash('sha256').update(bytes).digest('hex');
        const text = isPdf
          ? (await readResearchPdf(bytes, AbortSignal.timeout(55_000))).replace(/\f/g, '\n\n--- Page Break ---\n\n').trim()
          : bytes.toString('utf8');
        checks.push({ tool: 'read_shared', target, ok: true, detail: 'SHA256 ' + hash + '\n' + text.slice(0, isPdf ? 6000 : 4000) });
      } finally { await file.close(); }
    } catch (error) {
      checks.push({ tool: 'read_shared', target, ok: false, detail: String(error) });
    }
  }

  if (repoRoot && /^Check:\s*mailbox-tests\s*$/im.test(body)) {
    const target = 'mailbox-tests';
    const files = ['friday-mailbox', 'boss-queue', 'context-builder'].map(n => 'test/' + n + '.test.ts');
    try {
      const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG };
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', ...files], {
        cwd: join(repoRoot, 'packages/api'), env, timeout: 90_000, maxBuffer: 256_000,
      });
      checks.push({ tool: 'mailbox_tests', target, ok: true, exitCode: 0, detail: stdout.slice(-1500) });
    } catch (error) {
      const e = error as { code?: number; stdout?: string; message: string };
      checks.push({ tool: 'mailbox_tests', target, ok: false, exitCode: typeof e.code === 'number' ? e.code : undefined, detail: (e.stdout || e.message).slice(-1500) });
    }
  }
  return checks;
}
