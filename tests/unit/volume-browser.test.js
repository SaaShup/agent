import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browseFiles, runBrowser } from '../../src/volume-browser.js';
import { Volumes } from '../../src/volumes.js';

test('browser command-line entry reports an error as JSON', () => {
  const script = fileURLToPath(new URL('../../src/volume-browser.js', import.meta.url));
  const result = spawnSync(process.execPath, [script, '../invalid'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(JSON.parse(result.stdout).error);
});

test('browser rejects files that escape or grow during inspection', () => {
  const fixture = fileURLToPath(new URL('../fixtures/volume-browser-races.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--no-warnings', fixture], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('browser command reports listings and errors as JSON', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'volume-browser-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = [];
  const originalLog = console.log, originalExitCode = process.exitCode;
  console.log = value => output.push(JSON.parse(value));
  try {
    await runBrowser(root);
    await runBrowser(root, 'missing');
    await runBrowser(root, '../invalid');
    assert.deepEqual(output, [
      { type: 'directory', entries: [], truncated: false },
      { error: 'File or directory not found' },
      { error: 'Invalid path' },
    ]);
    assert.equal(process.exitCode, 1);
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
});

test('volume browser lists folders and previews text, refusing traversal and symlinks', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'volume-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'folder'));
  await writeFile(path.join(root, 'folder', 'hello.txt'), 'Hello volume');
  await writeFile(path.join(root, 'binary'), Buffer.from([0, 1]));
  await symlink('/etc', path.join(root, 'link'));
  const listing = await browseFiles(root);
  assert.deepEqual(listing.entries.map(entry => [entry.name, entry.type]), [['binary', 'file'], ['folder', 'directory'], ['link', 'symlink']]);
  assert.deepEqual(await browseFiles(root, 'folder/hello.txt'), { type: 'file', content: 'Hello volume' });
  await assert.rejects(browseFiles(root, '../etc/passwd'), /Invalid path/);
  await assert.rejects(browseFiles(root, 'link/passwd'), /Symbolic links/);
  await assert.rejects(browseFiles(root, 'binary'), /Binary files/);
});

test('volume browser rejects oversized files and special files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'volume-browser-special-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'large'), Buffer.alloc(1024 * 1024 + 1, 65));
  const fifo = path.join(root, 'pipe');
  const result = spawnSync('mkfifo', [fifo]);
  assert.equal(result.status, 0);
  assert.deepEqual((await browseFiles(root)).entries.map(entry => [entry.name, entry.type]), [['large', 'file'], ['pipe', 'other']]);
  await assert.rejects(browseFiles(root, 'large'), /preview limit/);
  await assert.rejects(browseFiles(root, 'pipe'), /Only regular files/);
});

test('volume browser validates path and mounts the helper read-only', async () => {
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }) }, {});
  let args, removed = false;
  manager.helper = async (...input) => { args = input; return { exec: async () => ({ start: async () => { const text = Buffer.from(JSON.stringify({ type: 'directory', entries: [] })); const frame = Buffer.alloc(8); frame[0] = 1; frame.writeUInt32BE(text.length, 4); return (await import('node:stream')).Readable.from([Buffer.concat([frame, text])]); }, inspect: async () => ({ ExitCode: 0 }) }), remove: async () => { removed = true; } }; };
  assert.deepEqual(await manager.browse('data', ''), { type: 'directory', entries: [] });
  assert.deepEqual(args, ['data', '/source', true]);
  assert.equal(removed, true);
  await assert.rejects(manager.browse('data', '../secret'), { statusCode: 400 });
});
