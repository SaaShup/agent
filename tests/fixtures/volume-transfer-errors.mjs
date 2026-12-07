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
function frame(streamType, data) { const header = Buffer.alloc(8); header[0] = streamType; header.writeUInt32BE(data.length, 4); return Buffer.concat([header, data]); }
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
  await assert.rejects(manager.restore('data', 'http://example.test'), { statusCode: 404 });
  manager.docker.listVolumes = async () => ({ Volumes: [{ Name: 'data' }] });
  failUnlink = true;
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => Readable.from((async function* () { throw Error('stream broke'); })()),
      inspect: async () => ({ ExitCode: 0 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(manager.downloadFile('data', 'file'), /stream broke/);
  manager.helper = async () => ({
    exec: async () => ({
      start: async () => Readable.from([frame(2, Buffer.from(JSON.stringify({ error: 'denied' })))]),
      inspect: async () => ({ ExitCode: 1 }),
    }),
    remove: async () => {},
  });
  await assert.rejects(manager.downloadFile('data', 'file'), /denied/);
  failUnlink = false;
} finally { await fs.rm(directory, { recursive: true, force: true }); }
