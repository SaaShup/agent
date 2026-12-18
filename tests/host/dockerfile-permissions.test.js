import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, cp, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../..');

test('the agent image stays readable by the non-root node user even when the build context is not world-readable', { timeout: 120000 }, async t => {
  if (process.platform !== 'linux') return t.skip('Requires a Linux Docker host');
  try { await run('docker', ['version']); }
  catch { return t.skip('Docker is not available'); }

  const context = await mkdtemp(path.join(tmpdir(), 'agent-dockerfile-perms-'));
  t.after(() => rm(context, { recursive: true, force: true }));
  for (const entry of ['Dockerfile', 'package.json', 'package-lock.json', 'src', 'public', 'entrypoint.sh']) {
    await cp(path.join(repoRoot, entry), path.join(context, entry), { recursive: true });
  }
  await chmod(path.join(context, 'package.json'), 0o600);

  const tag = `agent-dockerfile-perms-test-${randomUUID()}`;
  t.after(() => run('docker', ['rmi', '-f', tag]).catch(() => {}));
  await run('docker', ['build', '--no-cache', '-t', tag, context], { maxBuffer: 16 * 1024 * 1024 });

  const { stdout } = await run('docker', ['run', '--rm', '--entrypoint', 'sh', tag, '-c', 'cat /app/package.json >/dev/null && echo READABLE']);
  assert.match(stdout, /READABLE/);
});
