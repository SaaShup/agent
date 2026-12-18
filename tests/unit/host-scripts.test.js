import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HostScriptRunner, HostScriptLibrary } from '../../src/host-scripts.js';

async function withLibrary(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-host-scripts-'));
  try { await fn(new HostScriptLibrary({ directory })); } finally { await rm(directory, { recursive: true, force: true }); }
}

function fakeChild() { const child = new EventEmitter(); setImmediate(() => child.emit('spawn')); return child; }
const fakeFs = { writeFile: async () => {}, unlink: async () => {} };

test('direct mode execs the written script file itself, with no sh wrapper', async () => {
  const calls = [];
  const writes = [];
  const runner = new HostScriptRunner({ writeFile: async (file, source) => { writes.push(source); }, unlink: fakeFs.unlink, enabled: true, root: '/', spawn: (command, args, options) => { calls.push({ command, args, options }); return fakeChild(); } });
  const child = await runner.exec('echo hi', { FOO: 'bar' });
  assert.match(calls[0].command, /script-.*\.sh$/);
  assert.deepEqual(calls[0].args, []);
  assert.equal(writes[0], '#!/bin/sh\necho hi');
  assert.equal(calls[0].options.env.FOO, 'bar');
  assert.equal(calls[0].options.env.LC_ALL, 'C');
  child.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
});

test('a script with its own shebang is written as-is, unmodified', async () => {
  const writes = [];
  const runner = new HostScriptRunner({ writeFile: async (file, source) => { writes.push(source); }, unlink: fakeFs.unlink, enabled: true, root: '/', spawn: () => fakeChild() });
  const child = await runner.exec('#!/usr/bin/env python3\nprint("hi")');
  assert.equal(writes[0], '#!/usr/bin/env python3\nprint("hi")');
  child.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
});

test('host mode enters the host mount namespace and root via nsenter, then execs the script directly', async () => {
  const calls = [];
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/proc/1/root', spawn: (command, args, options) => { calls.push({ command, args, options }); return fakeChild(); } });
  const child = await runner.exec('echo hi');
  assert.equal(calls[0].command, 'nsenter');
  assert.deepEqual(calls[0].args.slice(0, 5), ['--target', '1', '--mount', '--root=/proc/1/root', '--wdns=/']);
  assert.equal(calls[0].args[5], '--');
  assert.match(calls[0].args[6], /^\/tmp\/script-.*\.sh$/);
  assert.equal(calls[0].args.length, 7);
  child.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
});

test('disabled by default and rejects an unsupported root', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, spawn: () => fakeChild() });
  await assert.rejects(runner.exec('echo hi'), { statusCode: 503 });
  const bad = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/elsewhere', spawn: () => fakeChild() });
  await assert.rejects(bad.exec('echo hi'), { statusCode: 503 });
});

test('validates script content and env variables', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => fakeChild() });
  await assert.rejects(runner.exec(''), { statusCode: 400 });
  await assert.rejects(runner.exec('   '), { statusCode: 400 });
  await assert.rejects(runner.exec(42), { statusCode: 400 });
  await assert.rejects(runner.exec('echo hi', 'nope'), { statusCode: 400 });
  await assert.rejects(runner.exec('echo hi', ['nope']), { statusCode: 400 });
  await assert.rejects(runner.exec('echo hi', { '1bad': 'x' }), { statusCode: 400 });
  await assert.rejects(runner.exec('echo hi', { GOOD: 1 }), { statusCode: 400 });
  const child = await runner.exec('echo hi', { GOOD: 'x' });
  child.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
});

test('rejects a script that wipes the root filesystem, in common forms', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => fakeChild() });
  await assert.rejects(runner.exec('rm -rf --no-preserve-root /'), { statusCode: 400 });
  await assert.rejects(runner.exec('rm --no-preserve-root -rf /'), { statusCode: 400 });
  await assert.rejects(runner.exec('echo hi; rm -rf --no-preserve-root /'), { statusCode: 400 });
  await assert.rejects(runner.exec('sudo rm -rf --no-preserve-root /'), { statusCode: 400 });
  await assert.rejects(runner.exec('rm -rf --no-preserve-root /\n'), { statusCode: 400 });
});

test('does not reject legitimate rm usage that is not a root wipe', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => fakeChild() });
  const safeScripts = ['rm -rf /tmp/foo', 'rm --no-preserve-root /tmp/foo', 'echo "rm -rf --no-preserve-root /"', 'rm -rf /var/log/*'];
  for (const script of safeScripts) {
    const child = await runner.exec(script);
    child.emit('close', 0);
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('kill signals the whole process group, not just the directly spawned process', async () => {
  const originalKill = process.kill;
  const groupCalls = [];
  const directCalls = [];
  process.kill = (pid, signal) => { groupCalls.push([pid, signal]); };
  try {
    const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.kill = signal => { directCalls.push(signal); };
      setImmediate(() => child.emit('spawn'));
      return child;
    } });
    const child = await runner.exec('echo hi');
    child.kill();
    child.kill('SIGKILL');
    assert.deepEqual(groupCalls, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']]);
    assert.deepEqual(directCalls, []);
    child.emit('close', 0);
    await new Promise(resolve => setImmediate(resolve));
  } finally { process.kill = originalKill; }
});

test('kill falls back to signaling the process directly if the process group is already gone', async () => {
  const originalKill = process.kill;
  process.kill = () => { throw Object.assign(Error('ESRCH'), { code: 'ESRCH' }); };
  try {
    const directCalls = [];
    const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => {
      const child = new EventEmitter();
      child.pid = 4343;
      child.kill = signal => { directCalls.push(signal); };
      setImmediate(() => child.emit('spawn'));
      return child;
    } });
    const child = await runner.exec('echo hi');
    child.kill('SIGTERM');
    assert.deepEqual(directCalls, ['SIGTERM']);
    child.emit('close', 0);
    await new Promise(resolve => setImmediate(resolve));
  } finally { process.kill = originalKill; }
});

test('missing nsenter surfaces a clear rebuild message and cleans up the script file', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/proc/1/root', spawn: () => { const child = new EventEmitter(); setImmediate(() => child.emit('error', Object.assign(Error('spawn nsenter ENOENT'), { code: 'ENOENT' }))); return child; } });
  await assert.rejects(runner.exec('echo hi'), error => error.statusCode === 503 && /Rebuild the agent image/.test(error.message));
});

test('other spawn failures are reported without suggesting a rebuild', async () => {
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => { const child = new EventEmitter(); setImmediate(() => child.emit('error', Error('boom'))); return child; } });
  await assert.rejects(runner.exec('echo hi'), error => error.statusCode === 503 && /Unable to start host script: boom/.test(error.message));
});

test('a later error on an already-started child does not crash the process, and cleanup tolerates a failed unlink', async () => {
  const runner = new HostScriptRunner({ writeFile: async () => {}, unlink: async () => { throw Error('busy'); }, enabled: true, root: '/', spawn: () => fakeChild() });
  const child = await runner.exec('echo hi');
  child.emit('error', Error('late failure'));
  child.emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));
});

test('a failed unlink after a missing nsenter still reports the rebuild message', async () => {
  const runner = new HostScriptRunner({ writeFile: async () => {}, unlink: async () => { throw Error('busy'); }, enabled: true, root: '/proc/1/root', spawn: () => { const child = new EventEmitter(); setImmediate(() => child.emit('error', Object.assign(Error('spawn nsenter ENOENT'), { code: 'ENOENT' }))); return child; } });
  await assert.rejects(runner.exec('echo hi'), error => error.statusCode === 503 && /Rebuild the agent image/.test(error.message));
});

test('capabilities swallows a benign error on the diagnostic probe after it starts', async () => {
  let probe;
  const runner = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/proc/1/root', spawn: () => { probe = new EventEmitter(); setImmediate(() => probe.emit('spawn')); return probe; } });
  assert.deepEqual(await runner.capabilities(), { available: true, reason: 'Host script execution is enabled' });
  probe.emit('error', Error('late probe failure'));
});

test('capabilities reports disabled, host-mode nsenter checks, and failures', async () => {
  assert.deepEqual(await new HostScriptRunner().capabilities(), { available: false, reason: 'Host script execution is disabled; set HOST_EXEC_ROOT to enable it' });
  const ok = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/proc/1/root', spawn: () => fakeChild() });
  assert.deepEqual(await ok.capabilities(), { available: true, reason: 'Host script execution is enabled' });
  const direct = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/', spawn: () => fakeChild() });
  assert.deepEqual(await direct.capabilities(), { available: true, reason: 'Host script execution is enabled' });
  const missing = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/proc/1/root', spawn: () => { const child = new EventEmitter(); setImmediate(() => child.emit('error', Object.assign(Error('nope'), { code: 'ENOENT' }))); return child; } });
  assert.deepEqual(await missing.capabilities(), { available: false, reason: 'The agent is missing nsenter. Rebuild the agent image to enable host script execution.' });
  const badRoot = new HostScriptRunner({ ...fakeFs, enabled: true, root: '/elsewhere', spawn: () => fakeChild() });
  assert.deepEqual(await badRoot.capabilities(), { available: false, reason: 'HOST_EXEC_ROOT must be / or /proc/1/root' });
});

test('library lists nothing when its directory does not exist yet', () => withLibrary(async library => {
  library.directory = path.join(library.directory, 'not-created-yet');
  assert.deepEqual(await library.list(), []);
}));

test('library creates a script, returns it, and lists it with its metadata', () => withLibrary(async library => {
  const script = await library.create({ name: '  Say hello  ', content: 'echo hi' });
  assert.match(script.id, /^[0-9a-f-]{36}$/);
  assert.equal(script.name, 'Say hello');
  assert.equal(script.content, 'echo hi');
  assert.equal(script.created_at, script.updated_at);
  await new Promise(resolve => setTimeout(resolve, 2));
  const second = await library.create({ name: 'Second script', content: 'echo second' });
  const list = await library.list();
  assert.equal(list.length, 2);
  assert.deepEqual(list.map(s => s.id), [script.id, second.id]);
  assert.equal(list[0].name, 'Say hello');
  assert.equal(list[0].content, undefined);
}));

test('library rejects invalid names and content on create', () => withLibrary(async library => {
  await assert.rejects(library.create({ name: '', content: 'echo hi' }), { statusCode: 400 });
  await assert.rejects(library.create({ name: '   ', content: 'echo hi' }), { statusCode: 400 });
  await assert.rejects(library.create({ name: 'x'.repeat(201), content: 'echo hi' }), { statusCode: 400 });
  await assert.rejects(library.create({ name: 'ok', content: '' }), { statusCode: 400 });
  await assert.rejects(library.create({ name: 'ok', content: 'rm -rf --no-preserve-root /' }), { statusCode: 400 });
  await assert.rejects(library.create(), { statusCode: 400 });
}));

test('library get returns 404 for a malformed id and for a well-formed but missing one', () => withLibrary(async library => {
  await assert.rejects(library.get('not-a-uuid'), { statusCode: 404 });
  await assert.rejects(library.get('00000000-0000-0000-0000-000000000000'), { statusCode: 404 });
}));

test('library updates name and/or content independently, bumping updated_at', () => withLibrary(async library => {
  const script = await library.create({ name: 'first', content: 'echo first' });
  await new Promise(resolve => setTimeout(resolve, 2));
  const renamed = await library.update(script.id, { name: 'second' });
  assert.equal(renamed.name, 'second');
  assert.equal(renamed.content, 'echo first');
  assert.notEqual(renamed.updated_at, script.created_at);
  const recontented = await library.update(script.id, { content: 'echo second' });
  assert.equal(recontented.name, 'second');
  assert.equal(recontented.content, 'echo second');
  assert.deepEqual(await library.get(script.id), recontented);
}));

test('library update rejects invalid fields and a missing script', () => withLibrary(async library => {
  const script = await library.create({ name: 'ok', content: 'echo hi' });
  await assert.rejects(library.update(script.id, { name: '' }), { statusCode: 400 });
  await assert.rejects(library.update(script.id, { content: 'rm -rf --no-preserve-root /' }), { statusCode: 400 });
  await assert.rejects(library.update('00000000-0000-0000-0000-000000000000', { name: 'x' }), { statusCode: 404 });
  assert.deepEqual(await library.update(script.id, {}), { ...script, updated_at: (await library.get(script.id)).updated_at });
}));

test('library removes a script and 404s on a repeat delete', () => withLibrary(async library => {
  const script = await library.create({ name: 'ok', content: 'echo hi' });
  assert.deepEqual(await library.remove(script.id), {});
  await assert.rejects(library.get(script.id), { statusCode: 404 });
  await assert.rejects(library.remove(script.id), { statusCode: 404 });
}));

test('library list ignores files that are not valid script entries', () => withLibrary(async library => {
  await library.create({ name: 'kept', content: 'echo hi' });
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(library.directory, { recursive: true });
  await writeFile(path.join(library.directory, 'not-a-script.json'), '{}');
  await writeFile(path.join(library.directory, '11111111-1111-1111-1111-111111111111.json'), 'not json');
  const list = await library.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'kept');
}));

test('library propagates a non-ENOENT error from listing the directory', () => withLibrary(async library => {
  library.readdir = async () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); };
  await assert.rejects(library.list(), { code: 'EACCES' });
}));

test('library propagates a non-ENOENT error reading a script file', () => withLibrary(async library => {
  const script = await library.create({ name: 'ok', content: 'echo hi' });
  library.readFile = async () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); };
  await assert.rejects(library.get(script.id), { code: 'EACCES' });
}));

test('library update called with no data leaves name and content unchanged', () => withLibrary(async library => {
  const script = await library.create({ name: 'ok', content: 'echo hi' });
  const updated = await library.update(script.id);
  assert.equal(updated.name, 'ok');
  assert.equal(updated.content, 'echo hi');
}));
