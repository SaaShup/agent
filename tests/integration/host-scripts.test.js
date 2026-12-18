import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from '../../src/server.js';

const authorization = 'Basic ' + Buffer.from('admin:saashup').toString('base64');

function fakeChild() { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { child.killed = true; }; return child; }

async function lines(response) {
  const text = await response.text();
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('streams stdout, stderr, and the exit code as newline-delimited JSON', async t => {
  let child; const calls = [];
  const agent = { hostScriptExec: async (content, env) => { calls.push({ content, env }); child = fakeChild(); setImmediate(() => { child.stdout.write('hello\n'); child.stderr.write('oops\n'); child.emit('close', 0); }); return child; } };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/exec`;
  const response = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ data: { content: 'echo hello', env: { FOO: 'bar' } } }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.deepEqual(calls[0], { content: 'echo hello', env: { FOO: 'bar' } });
  assert.deepEqual(await lines(response), [{ stream: 'stdout', data: 'hello\n' }, { stream: 'stderr', data: 'oops\n' }, { exitCode: 0 }]);
});

test('reports exit code -1 when the script was killed by a signal rather than exiting', async t => {
  const agent = { hostScriptExec: async () => { const child = fakeChild(); setImmediate(() => child.emit('close', null)); return child; } };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/exec`;
  const response = await fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify({ data: { content: 'echo hi' } }) });
  assert.deepEqual(await lines(response), [{ exitCode: -1 }]);
});

test('kills the script when the client disconnects, rejects other methods, and surfaces runner errors', async t => {
  const agent = { hostScriptExec: async () => { const child = fakeChild(); return child; } };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/exec`;
  const denied = await fetch(url, { headers: { authorization } });
  assert.equal(denied.status, 405); assert.equal(denied.headers.get('allow'), 'POST');
  let release;
  agent.hostScriptExec = () => new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const closed = new Promise(resolve => server.once('request', (req, res) => res.once('close', resolve)));
  const pending = fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify({ data: { content: 'sleep 1' } }), signal: controller.signal });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  controller.abort(); await assert.rejects(pending); await closed;
  // The client disconnected while the script was still being spawned; the server must kill it once it arrives instead of leaking it.
  const spawned = fakeChild(); release(spawned);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spawned.killed, true);
  agent.hostScriptExec = async () => { throw Object.assign(Error('Host script execution is disabled; set HOST_EXEC_ROOT to enable it'), { statusCode: 503 }); };
  const disabled = await fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify({ data: { content: 'echo hi' } }) });
  assert.equal(disabled.status, 503);
  assert.match((await disabled.json()).message, /HOST_EXEC_ROOT/);
});

test('kills the script when the client disconnects mid-stream', async t => {
  let midStream;
  const agent = { hostScriptExec: async () => { midStream = fakeChild(); return midStream; } };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/exec`;
  const controller = new AbortController();
  const closed = new Promise(resolve => server.once('request', (req, res) => res.once('close', resolve)));
  const response = await fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify({ data: { content: 'sleep 1' } }), signal: controller.signal });
  midStream.stdout.write('still going\n');
  await response.body.getReader().read();
  controller.abort();
  await closed;
  assert.equal(midStream.killed, true);
  // Output and completion arriving after the client is already gone must not throw.
  midStream.stdout.write('late output\n');
  midStream.emit('close', 137);
  await new Promise(resolve => setImmediate(resolve));
});

test('lists and creates stored scripts, and rejects other methods', async t => {
  const calls = [];
  const agent = {
    hostScriptList: async () => { calls.push(['list']); return [{ id: '1', name: 'a' }]; },
    hostScriptCreate: async data => { calls.push(['create', data]); return { id: '1', ...data }; },
  };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts`;
  const listed = await fetch(url, { headers: { authorization } });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), [{ id: '1', name: 'a' }]);
  const created = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ data: { name: 'n', content: 'echo hi' } }) });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { id: '1', name: 'n', content: 'echo hi' });
  assert.deepEqual(calls, [['list'], ['create', { name: 'n', content: 'echo hi' }]]);
  const denied = await fetch(url, { method: 'DELETE', headers: { authorization } });
  assert.equal(denied.status, 405); assert.equal(denied.headers.get('allow'), 'GET, POST');
});

test('gets, updates and deletes a stored script by id, and rejects other methods', async t => {
  const calls = [];
  const agent = {
    hostScriptGet: async id => { calls.push(['get', id]); return { id, name: 'a', content: 'echo hi' }; },
    hostScriptUpdate: async (id, data) => { calls.push(['update', id, data]); return { id, ...data }; },
    hostScriptDelete: async id => { calls.push(['delete', id]); return {}; },
  };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/abc-123`;
  const got = await fetch(url, { headers: { authorization } });
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), { id: 'abc-123', name: 'a', content: 'echo hi' });
  const updated = await fetch(url, { method: 'PATCH', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ data: { name: 'b' } }) });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { id: 'abc-123', name: 'b' });
  const updatedNoData = await fetch(url, { method: 'PATCH', headers: { authorization } });
  assert.equal(updatedNoData.status, 200);
  const deleted = await fetch(url, { method: 'DELETE', headers: { authorization } });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), {});
  assert.deepEqual(calls, [['get', 'abc-123'], ['update', 'abc-123', { name: 'b' }], ['update', 'abc-123', {}], ['delete', 'abc-123']]);
  const denied = await fetch(url, { method: 'POST', headers: { authorization } });
  assert.equal(denied.status, 405); assert.equal(denied.headers.get('allow'), 'GET, PATCH, DELETE');
});

test('runs a stored script by id and streams its output like the ad hoc endpoint', async t => {
  let child; const calls = [];
  const agent = { hostScriptRun: async (id, env) => { calls.push({ id, env }); child = fakeChild(); setImmediate(() => { child.stdout.write('hi\n'); child.emit('close', 0); }); return child; } };
  const server = createServer(agent);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/host/scripts/abc-123/exec`;
  const denied = await fetch(url, { headers: { authorization } });
  assert.equal(denied.status, 405); assert.equal(denied.headers.get('allow'), 'POST');
  const response = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ data: { env: { A: '1' } } }) });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ id: 'abc-123', env: { A: '1' } }]);
  assert.deepEqual(await lines(response), [{ stream: 'stdout', data: 'hi\n' }, { exitCode: 0 }]);
});
