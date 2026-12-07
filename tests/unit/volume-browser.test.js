import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browseFiles, runBrowser, runDownload } from '../../src/volume-browser.js';
import { Volumes } from '../../src/volumes.js';

test('browser command-line entry reports an error as JSON', () => {
  const script = fileURLToPath(new URL('../../src/volume-browser.js', import.meta.url));
  const result = spawnSync(process.execPath, [script, '../invalid'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(JSON.parse(result.stdout).error);
});

test('download command-line entry dispatches on the --download flag and reports a missing /source as JSON', () => {
  const script = fileURLToPath(new URL('../../src/volume-browser.js', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'hello.txt', '--download'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim(), JSON.stringify({ error: 'File or directory not found' }));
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
  await assert.rejects(browseFiles(root, '/etc/passwd'), /Invalid path/);
  await assert.rejects(browseFiles(root, 'folder/\0passwd'), /Invalid path/);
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

test('runDownload streams a regular file\'s raw bytes to stdout and rejects directories and traversal as JSON', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'volume-download-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'folder'));
  await writeFile(path.join(root, 'folder', 'hello.txt'), 'Hello download');
  const chunks = [], output = [];
  const originalWrite = process.stdout.write, originalLog = console.log, originalExitCode = process.exitCode;
  process.stdout.write = chunk => { chunks.push(Buffer.from(chunk)); return true; };
  console.log = value => output.push(JSON.parse(value));
  try {
    await runDownload(root, 'folder/hello.txt');
    assert.equal(Buffer.concat(chunks).toString(), 'Hello download');
    await runDownload(root);
    await runDownload(root, 'folder');
    await runDownload(root, '../invalid');
    assert.deepEqual(output, [
      { error: 'Only regular files can be downloaded' },
      { error: 'Only regular files can be downloaded' },
      { error: 'Invalid path' },
    ]);
    assert.equal(process.exitCode, 1);
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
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

function frame(stream, data) { const header = Buffer.alloc(8); header[0] = stream; header.writeUInt32BE(data.length, 4); return Buffer.concat([header, data]); }

test('downloadFile reports volume not found when listVolumes omits Volumes', async () => {
  const manager = new Volumes({ listVolumes: async () => ({}) }, {});
  await assert.rejects(manager.downloadFile('data', 'file'), { statusCode: 404 });
});

test('downloadFile validates the path, mounts the helper read-only, and streams the raw bytes', async () => {
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }) }, {});
  let args, removed = false;
  manager.helper = async (...input) => {
    args = input;
    return {
      exec: async () => ({
        start: async () => (await import('node:stream')).Readable.from([frame(1, Buffer.from('file bytes'))]),
        inspect: async () => ({ ExitCode: 0 }),
      }),
      remove: async () => { removed = true; },
    };
  };
  const result = await manager.downloadFile('data', 'folder/hello.txt');
  assert.equal(result.filename, 'hello.txt');
  assert.equal((await readFile(result.filePath)).toString(), 'file bytes');
  await rm(result.filePath, { force: true });
  assert.deepEqual(args, ['data', '/source', true]);
  assert.equal(removed, true);
  await assert.rejects(manager.downloadFile('data', ''), { statusCode: 400 });
  await assert.rejects(manager.downloadFile('data', '../secret'), { statusCode: 400 });
  await assert.rejects(manager.downloadFile('missing', 'file'), { statusCode: 404 });
});

test('downloadFile reassembles a frame split across chunks and continues into the next frame in the same chunk', async () => {
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }) }, {});
  const frame1 = frame(1, Buffer.from('ABCDEFGHIJKLMNOPQRSTUV'));
  const frame2 = frame(1, Buffer.from('XY'));
  const chunks = [frame1.subarray(0, 13), Buffer.concat([frame1.subarray(13), frame2])];
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => (await import('node:stream')).Readable.from(chunks),
      inspect: async () => ({ ExitCode: 0 }),
    }),
    remove: async () => {},
  });
  const result = await manager.downloadFile('data', 'split.txt');
  assert.equal((await readFile(result.filePath)).toString(), 'ABCDEFGHIJKLMNOPQRSTUVXY');
  await rm(result.filePath, { force: true });
});

test('downloadFile rejects oversized output and surfaces JSON or generic errors from a failed read', async () => {
  // downloadLimit is overridden to a tiny value so the oversized case doesn't need to push gigabytes through the test.
  const tinyLimitManager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }) }, {}, { downloadLimit: 10 });
  tinyLimitManager.helper = async () => ({
    exec: async () => ({
      start: async () => (await import('node:stream')).Readable.from([frame(1, Buffer.alloc(11, 65))]),
      inspect: async () => ({ ExitCode: 0 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(tinyLimitManager.downloadFile('data', 'big'), { statusCode: 413 });
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }) }, {});
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => (await import('node:stream')).Readable.from([frame(2, Buffer.from(JSON.stringify({ error: 'Only regular files can be downloaded' })))]),
      inspect: async () => ({ ExitCode: 1 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(manager.downloadFile('data', 'folder'), { statusCode: 400, message: 'Only regular files can be downloaded' });
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => (await import('node:stream')).Readable.from([frame(2, Buffer.from('not json'))]),
      inspect: async () => ({ ExitCode: 1 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(manager.downloadFile('data', 'folder'), { statusCode: 400, message: 'Unable to read volume contents' });
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => (await import('node:stream')).Readable.from([frame(2, Buffer.from(JSON.stringify({})))]),
      inspect: async () => ({ ExitCode: 1 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(manager.downloadFile('data', 'folder'), { statusCode: 400, message: 'Unable to read volume contents' });
});
