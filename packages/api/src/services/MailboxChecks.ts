import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';

export interface MailCheck {
  tool: 'read_shared' | 'mailbox_tests';
  target: string;
  ok: boolean;
  detail: string;
  exitCode?: number;
}

/** Bounded v1 artifact reads and one fixed project test suite. No mail-provided shell command. */
export async function runMailboxChecks(body: string, sharedDir: string, repoRoot?: string): Promise<MailCheck[]> {
  const checks: MailCheck[] = [];
  const names = new Set(Array.from(body.matchAll(/(?:^|[\s`(])shared\/([\w-]+\.md)\b/g), m => m[1]));
  for (const name of [...names].slice(0, 3)) {
    const target = 'shared/' + name;
    try {
      const dir = await realpath(sharedDir);
      if (dir !== join(await realpath(dirname(sharedDir)), 'shared')) throw new Error('Shared directory is outside the mailbox');
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 256_000) throw new Error('Expected a regular document under 256 KB');
        const bytes = await file.readFile();
        checks.push({ tool: 'read_shared', target, ok: true, detail: 'SHA256 ' + createHash('sha256').update(bytes).digest('hex') + '\n' + bytes.toString('utf8').slice(0, 4000) });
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
