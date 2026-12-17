import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HostScriptRunner } from '../../src/host-scripts.js';

function fakeChild() { const child = new EventEmitter(); setImmediate(() => child.emit('spawn')); return child; }
const fakeFs = { writeFile: async () => {}, unlink: async () => {} };

test('direct mode execs the written script file itself, with no sh wrapper', async () => {
  const calls = [];
  const writes = [];
  const runner = new HostScriptRunner({ writeFile: async (file, source) => { writes.push(source); }, unlink: fakeFs.unlink, enabled: true, root: '/', spawn: (command, args, options) => { calls.push({ command, args, options }); return fakeChild(); } });
  const child = await runner.exec('echo hi', { FOO: 'bar' });
  assert.match(calls[0].command, /paashup-script-.*\.sh$/);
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
  assert.match(calls[0].args[6], /^\/tmp\/paashup-script-.*\.sh$/);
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
