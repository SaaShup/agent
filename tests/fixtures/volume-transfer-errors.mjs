import { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';

let failUnlink = false;
mock.module('node:fs/promises', { namedExports: {
  ...fs,
  unlink: async filename => { if (failUnlink) throw Error('unlink failed'); return fs.unlink(filename); },
} });
const { Volumes } = await import('../../src/volumes.js');
const directory = await fs.mkdtemp(path.join(tmpdir(), 'transfer-errors-'));
try {
  const manager = new Volumes({ listVolumes: async () => ({ Volumes: [{ Name: 'data' }] }), listContainers: async () => [] }, {});
  manager.backupDirectory = () => directory;
  manager.helper = async () => ({
    getArchive: async () => Readable.from((async function* () { throw Error('archive error'); })()),
    remove: async () => { throw Error('remove failed'); },
    putArchive: (stream, options, cb) => { stream.resume(); stream.on('end', () => cb()); },
  });
  failUnlink = true;
  await assert.rejects(manager.backup('data'), /archive error/);
  const id = '00000000-0000-0000-0000-000000000001';
  await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify({ expires: '2000-01-01' }));
  await assert.rejects(manager.backupMetadata(id), { statusCode: 410 });
  manager.helperExec = async () => Buffer.from('EMPTY');
  manager.fetchArchive = async () => Readable.from([gzipSync('content')]);
  assert.deepEqual(await manager.restore('data', 'http://example.test'), { name: 'data', restored: true });
  manager.docker.listVolumes = async () => ({});
  manager.docker.createVolume = async () => {};
  assert.deepEqual(await manager.restore('data', 'http://example.test'), { name: 'data', restored: true });
} finally { await fs.rm(directory, { recursive: true, force: true }); }
