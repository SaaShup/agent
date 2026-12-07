import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Volumes } from '../../src/volumes.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('transfer cleanup tolerates filesystem and helper removal failures', () => {
  const fixture = fileURLToPath(new URL('../fixtures/volume-transfer-errors.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--no-warnings', fixture], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('volume transfer leaves the source running, transfers archive and rejects unsafe destinations', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-transfer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const actions = []; let running = true, empty = true, extracted;
  const attached = { inspect: async () => ({ Id: 'other', State: { Running: running }, Mounts: [{ Type: 'volume', Name: 'source' }] }), stop: async () => { actions.push('stop'); running = false; }, start: async () => { actions.push('start'); running = true; } };
  const docker = { listVolumes: async () => ({ Volumes: [{ Name: 'source' }, { Name: 'destination' }] }), listContainers: async () => [{ Id: 'other' }], getContainer: () => attached };
  const manager = new Volumes(docker, {});
  manager.backupDirectory = () => directory;
  manager.helper = async name => ({ getArchive: async options => { assert.equal(options.path, '/source/.'); actions.push('archive'); return Readable.from([Buffer.from('tar content')]); }, putArchive: (stream, options, cb) => { const chunks = []; stream.on('data', chunk => chunks.push(chunk)); stream.on('end', () => { extracted = Buffer.concat(chunks).toString(); cb(); }); stream.on('error', cb); }, remove: async () => actions.push('remove') });
  manager.helperExec = async () => Buffer.from(empty ? 'EMPTY' : 'NOT_EMPTY');
  manager.fetchArchive = async () => Readable.from([gzipSync('tar content')]);
  const backup = await manager.backup('source');
  assert.equal(new Date(backup.created_at).toISOString(), backup.created_at);
  assert.equal(Date.parse(backup.expires) - Date.parse(backup.created_at), 3600000);
  assert.deepEqual(actions, ['archive', 'remove']);
  assert.equal(running, true);
  const metadata = await manager.downloadBackup(backup.backup_id);
  assert.equal(metadata.id, backup.backup_id);
  assert.equal(metadata.created_at, backup.created_at);
  assert.equal(gunzipSync(await readFile(metadata.filename)).toString(), 'tar content');
  assert.deepEqual(await manager.restore('destination', 'http://example.test/backup'), { name: 'destination', restored: true });
  assert.equal(extracted, 'tar content');
  empty = false;
  await assert.rejects(manager.restore('destination', 'http://example.test/backup'), { statusCode: 409 });
  await assert.rejects(manager.restore('source', 'http://example.test/backup'), { statusCode: 409 });
  metadata.expires = new Date(0).toISOString();
  await writeFile(path.join(directory, `${backup.backup_id}.json`), JSON.stringify(metadata));
  await manager.cleanupBackups();
  await assert.rejects(readFile(metadata.filename), { code: 'ENOENT' });
});

test('transfer helpers mask the image data volume and clean up if startup fails', async () => {
  const previousHostname = process.env.HOSTNAME;
  process.env.HOSTNAME = 'agent-test';
  let options, removed;
  const docker = {
    getContainer: () => ({ inspect: async () => ({ Config: { Image: 'agent-image' } }) }),
    createContainer: async input => { options = input; return { start: async () => { throw Error('start failed'); }, remove: async input => { removed = input; } }; },
  };
  try {
    const manager = new Volumes(docker, {});
    await assert.rejects(manager.helper('source'), /start failed/);
    assert.deepEqual(options.HostConfig.Tmpfs, { '/data': 'size=1m' });
    assert.deepEqual(options.HostConfig.Mounts, [{ Type: 'volume', Source: 'source', Target: '/source', ReadOnly: false }]);
    assert.deepEqual(removed, { force: true, v: true });
  } finally {
    if (previousHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = previousHostname;
  }
});

test('transfer helper starts and executes commands, reporting failures', async () => {
  const previousHostname = process.env.HOSTNAME;
  process.env.HOSTNAME = 'agent-test';
  let exitCode = 0, output = 'EMPTY', command;
  const container = {
    start: async () => {},
    exec: async options => {
      command = options;
      return { start: async () => Readable.from([Buffer.from(output)]), inspect: async () => ({ ExitCode: exitCode }) };
    },
  };
  const manager = new Volumes({
    getContainer: () => ({ inspect: async () => ({ Config: { Image: 'agent-image' } }) }),
    createContainer: async () => container,
  }, {});
  try {
    assert.equal(await manager.helper('source'), container);
    assert.equal((await manager.helperExec(container, 'check')).toString(), 'EMPTY');
    assert.deepEqual(command.Cmd, ['/bin/sh', '-c', 'check']);
    exitCode = 1;
    await assert.rejects(manager.helperExec(container, 'check'), /Volume helper command failed: EMPTY/);
    output = '';
    await assert.rejects(manager.helperExec(container, 'check'), /unknown error/);
  } finally {
    if (previousHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = previousHostname;
  }
});

test('restore rejects an absent destination and cleans its helper after download and archive failures', async () => {
  const created = [], removed = [];
  let exists = false;
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: exists ? [{ Name: 'new-volume' }] : [] }), listContainers: async () => [], createVolume: async input => created.push(input) }, {});
  manager.helper = async () => ({ remove: async options => removed.push(options), putArchive: (stream, options, callback) => { stream.resume(); stream.once('end', () => callback()); stream.once('error', callback); } });
  manager.helperExec = async () => Buffer.from('EMPTY');
  manager.fetchArchive = async () => Readable.from([gzipSync('valid tar bytes')]);
  await assert.rejects(manager.restore('new-volume', 'http://source.test'), { statusCode: 404, message: 'Destination volume not found' });
  assert.deepEqual(created, []);
  assert.deepEqual(removed, []);
  exists = true;
  assert.deepEqual(await manager.restore('new-volume', 'http://source.test'), { name: 'new-volume', restored: true });
  manager.fetchArchive = async () => { throw Error('download interrupted'); };
  await assert.rejects(manager.restore('new-volume', 'http://source.test'), /download interrupted/);
  manager.fetchArchive = async () => Readable.from(['not a gzip archive']);
  await assert.rejects(manager.restore('new-volume', 'http://source.test'));
  assert.deepEqual(removed, Array(3).fill({ force: true, v: true }));
});

test('failed backup removes its partial archive and helper', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'failed-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'source' }] }) }, {});
  manager.backupDirectory = () => directory;
  let removed = false;
  manager.helper = async () => ({ getArchive: async () => Readable.from((async function* () { yield 'partial'; throw Error('archive interrupted'); })()), remove: async () => { removed = true; } });
  await assert.rejects(manager.backup('source'), /archive interrupted/);
  assert.equal(removed, true);
  assert.deepEqual(await (await import('node:fs/promises')).readdir(directory), []);
});

test('helper and browser reject failures and always clean up', async () => {
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }), getContainer: () => ({ inspect: async () => { throw Error('unavailable'); } }) }, {});
  await assert.rejects(manager.helper('data'), { statusCode: 503 });
  await assert.rejects(manager.backup('missing'), { statusCode: 404 });
  await assert.rejects(manager.browse('missing'), { statusCode: 404 });
  let output = 'bad json', exitCode = 0, removed = 0;
  manager.helper = async () => ({
    exec: async () => ({ start: async () => Readable.from([Buffer.from(output)]), inspect: async () => ({ ExitCode: exitCode }) }),
    remove: async () => { removed++; throw Error('cleanup failed'); },
  });
  await assert.rejects(manager.browse('data'), { statusCode: 502 });
  output = JSON.stringify({ error: 'denied' });
  await assert.rejects(manager.browse('data'), /denied/);
  output = '{}'; exitCode = 1;
  await assert.rejects(manager.browse('data'), /Unable to read/);
  output = 'x'.repeat(3 * 1024 * 1024 + 1);
  await assert.rejects(manager.browse('data'), { statusCode: 413 });
  assert.equal(removed, 4);
  await assert.rejects(manager.downloadFile('missing', 'file'), { statusCode: 404 });
  output = 'file contents'; exitCode = 0;
  const downloaded = await manager.downloadFile('data', 'file');
  assert.equal(downloaded.filename, 'file');
  assert.equal((await readFile(downloaded.filePath)).toString(), 'file contents');
  await rm(downloaded.filePath, { force: true });
  output = JSON.stringify({ error: 'denied' }); exitCode = 1;
  await assert.rejects(manager.downloadFile('data', 'file'), /denied/);
  assert.equal(removed, 6);
});

test('backup cleanup handles invalid metadata and missing backup directories', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'backup-cleanup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new Volumes({}, {});
  manager.backupDirectory = () => directory;
  const errors = [];
  manager.writeError = message => errors.push(message);
  await writeFile(path.join(directory, '00000000-0000-0000-0000-000000000000.json'), 'invalid');
  await manager.cleanupBackups();
  assert.equal(errors.length, 1);
  await writeFile(path.join(directory, '00000000-0000-0000-0000-000000000000.json'), JSON.stringify({ expires: '2999-01-01' }));
  await manager.cleanupBackups();
  manager.backupMetadata = async () => { throw Object.assign(Error('gone'), { statusCode: 404 }); };
  await manager.cleanupBackups();
  assert.equal(errors.length, 1);
  manager.backupMetadata = async () => { throw Object.assign(Error('expired'), { statusCode: 410 }); };
  await manager.cleanupBackups();
  assert.equal(errors.length, 1);
  manager.backupDirectory = () => path.join(directory, 'missing');
  await manager.cleanupBackups();
  manager.backupDirectory = () => path.join(directory, '00000000-0000-0000-0000-000000000000.json');
  await assert.rejects(manager.cleanupBackups(), { code: 'ENOTDIR' });
});

test('archive downloads validate inputs and report HTTP and connection errors', async t => {
  const http = await import('node:http');
  const server = http.createServer((request, response) => { response.writeHead(Number(request.url.slice(1))); response.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const manager = new Volumes({}, {});
  await assert.rejects(manager.fetchArchive('file:///tmp/file'), { statusCode: 400 });
  await assert.rejects(manager.fetchArchive(url, 'user'), { statusCode: 400 });
  await assert.rejects(manager.fetchArchive('https://example.test/', 'user'), { statusCode: 400 });
  for (const status of [401, 403, 500]) await assert.rejects(manager.fetchArchive(`${url}/${status}`), { statusCode: status === 500 ? 502 : status });
  await assert.rejects(manager.fetchArchive('http://127.0.0.1:1/'));
});

test('helper failure cases and empty Docker responses are handled', async () => {
  const hostname = process.env.HOSTNAME;
  const manager = new Volumes({ listVolumes: async () => ({}), listContainers: async () => [{ Id: 'one' }], getContainer: () => ({ inspect: async () => ({}) }) }, {});
  try {
    process.env.HOSTNAME = 'test-host';
    await assert.rejects(manager.helper('data'), { statusCode: 503 });
    manager.docker.getContainer = () => ({ inspect: async () => { throw Error('inspect failed'); } });
    await assert.rejects(manager.helper('data'), { statusCode: 503 });
    manager.docker.getContainer = () => ({ inspect: async () => ({}) });
    await assert.rejects(manager.browse('data'), { statusCode: 404 });
    await assert.rejects(manager.backup('data'), { statusCode: 404 });
    assert.deepEqual(await manager.volumeAttachedContainers('data'), []);
    manager.docker.createContainer = async () => ({ start: async () => { throw Error('start'); }, remove: async () => { throw Error('remove'); } });
    manager.docker.getContainer = () => ({ inspect: async () => ({ Config: { Image: 'image' } }) });
    await assert.rejects(manager.helper('data'), /start/);
    const fake = { exec: async () => ({ start: async () => (async function* () { yield 'plain text'; })(), inspect: async () => ({ ExitCode: 0 }) }) };
    assert.equal((await manager.helperExec(fake, 'check')).toString(), 'plain text');
  } finally {
    if (hostname === undefined) delete process.env.HOSTNAME; else process.env.HOSTNAME = hostname;
  }
});

test('backup metadata validation and cleanup tolerate expired or missing archives', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'metadata-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new Volumes({}, {});
  manager.backupDirectory = () => directory;
  await assert.rejects(manager.backupMetadata('../invalid'), { statusCode: 400 });
  await assert.rejects(manager.backupMetadata('missing'), { statusCode: 404 });
  const id = '00000000-0000-0000-0000-000000000001';
  await writeFile(path.join(directory, `${id}.json`), JSON.stringify({ expires: '2000-01-01' }));
  await assert.rejects(manager.backupMetadata(id), { statusCode: 410 });
  await writeFile(path.join(directory, `${id}.json`), JSON.stringify({ expires: '2000-01-01' }));
  await manager.cleanupBackups();
});

test('scheduled and startup backup cleanup errors are reported', async () => {
  const originalInterval = globalThis.setInterval;
  const originalCleanup = Volumes.prototype.cleanupBackups;
  const originalError = console.error;
  const messages = [];
  let tick;
  globalThis.setInterval = callback => { tick = callback; return { unref() {} }; };
  Volumes.prototype.cleanupBackups = async () => { throw Error('cleanup failed'); };
  console.error = message => messages.push(JSON.parse(message));
  try {
    new Volumes({}, {});
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(messages.length, 2);
    assert.ok(messages.every(message => message.msg === 'cleanup failed'));
  } finally {
    globalThis.setInterval = originalInterval;
    Volumes.prototype.cleanupBackups = originalCleanup;
    console.error = originalError;
  }
});

test('archive request timeout destroys the request', async () => {
  const http = (await import('node:http')).default;
  const original = http.request;
  let timeout, onError;
  http.request = () => ({
    setTimeout: (delay, callback) => { assert.equal(delay, 30000); timeout = callback; },
    on: (event, callback) => { if (event === 'error') onError = callback; },
    end: () => timeout(),
    destroy: error => onError(error),
  });
  try {
    await assert.rejects(new Volumes({}, {}).fetchArchive('http://example.test/'), /timed out/);
  } finally { http.request = original; }
});
