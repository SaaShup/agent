import { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';

let scenario = 'escape';
mock.module('node:fs/promises', { namedExports: {
  ...fs,
  realpath: async target => scenario === 'escape' && target === '/root/file' ? '/outside/file' : target,
  lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 0 }),
  open: async () => ({ read: async () => ({ bytesRead: 1024 * 1024 + 1 }), close: async () => {} }),
} });
const { browseFiles } = await import('../../src/volume-browser.js');
await assert.rejects(browseFiles('/root', 'file'), /outside the volume/);
scenario = 'growing';
await assert.rejects(browseFiles('/root', 'file'), /preview limit/);
