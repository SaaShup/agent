// Executed inside the read-only volume helper, never on the agent's host.
import { lstat, readdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function browseFiles(root, requested = '') {
  root = await realpath(root);
  if (requested.startsWith('/') || requested.includes('\0') || requested.split('/').some(part => part === '..' || part === '.')) throw Error('Invalid path');
  let target = root;
  for (const part of requested.split('/').filter(Boolean)) {
    target = path.join(target, part);
    if ((await lstat(target)).isSymbolicLink()) throw Error('Symbolic links cannot be opened');
  }
  const resolved = await realpath(target);
  if (resolved !== root && !resolved.startsWith(root + '/')) throw Error('Path is outside the volume');
  const info = await lstat(target);
  if (info.isDirectory()) {
    const all = await readdir(target, { withFileTypes: true });
    all.sort((a, b) => a.name.localeCompare(b.name));
    return { type: 'directory', entries: all.slice(0, 1000).map(entry => ({ name: entry.name, type: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })), truncated: all.length > 1000 };
  } else if (info.isFile()) {
    if (info.size > 1024 * 1024) throw Error('File exceeds the 1 MiB preview limit');
    const file = await open(target, 'r');
    try {
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 1024 * 1024) throw Error('File exceeds the 1 MiB preview limit');
      const content = buffer.subarray(0, bytesRead);
      if (content.includes(0)) throw Error('Binary files cannot be previewed');
      return { type: 'file', content: content.toString('utf8') };
    } finally { await file.close(); }
  } else throw Error('Only regular files and directories can be opened');
}

export async function runBrowser(root, requested) {
  try { console.log(JSON.stringify(await browseFiles(root, requested || ''))); }
  catch (error) { console.log(JSON.stringify({ error: error.code === 'ENOENT' ? 'File or directory not found' : error.message })); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBrowser('/source', process.argv[2]);
}
