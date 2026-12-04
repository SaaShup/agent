import { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';

let scenario = 'escape';
mock.module('node:fs/promises', { namedExports: {
  ...fs,
  realpath: async target => scenario === 'escape' && target === '/root/file' ? '/outside/file' : target,
  lstat: async target => {
    if (scenario === 'listing' && target === '/root/gone.txt') throw Object.assign(Error('no such file'), { code: 'ENOENT' });
    if (scenario === 'listing' && target === '/root') return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, size: 0 };
    return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 0 };
  },
  readdir: async () => [{ name: 'gone.txt', isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }],
  open: async () => ({ read: async () => ({ bytesRead: 1024 * 1024 + 1 }), close: async () => {} }),
} });
const { browseFiles } = await import('../../src/volume-browser.js');
await assert.rejects(browseFiles('/root', 'file'), /outside the volume/);
scenario = 'growing';
await assert.rejects(browseFiles('/root', 'file'), /preview limit/);
scenario = 'listing';
assert.deepEqual(await browseFiles('/root'), { type: 'directory', entries: [{ name: 'gone.txt', type: 'file' }], truncated: false });
