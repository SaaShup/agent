import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from '../../src/server.js';

const authorization = 'Basic ' + Buffer.from('admin:saashup').toString('base64');
const frame = text => { const data = Buffer.from(text); const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(data.length, 4); return Buffer.concat([header, data]); };

test('log stream follows Docker output, decodes split frames, and closes on disconnect', async t => {
  const streams = []; const options = [];
  const container = { inspect: async () => ({ Config: { Tty: false } }), logs: async opts => { options.push(opts); const stream = new PassThrough(); streams.push(stream); return stream; } };
  const server = createServer({ docker: { getContainer: () => container }, store: {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/engine/containers/abc/logs/stream`;
  assert.equal((await fetch(url)).status, 401);
  const controller = new AbortController();
  const response = await fetch(url, { headers: { authorization }, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.deepEqual(options[0], { stdout: true, stderr: true, timestamps: true, tail: 50, follow: true });
  const bytes = Buffer.concat([frame('hello '), frame('world')]);
  streams[0].write(bytes.subarray(0, 3)); streams[0].write(bytes.subarray(3));
  const reader = response.body.getReader(); let output = '';
  while (output.length < 11) output += new TextDecoder().decode((await reader.read()).value);
  assert.equal(output, 'hello world');
  const closed = new Promise(resolve => streams[0].once('close', resolve)); controller.abort(); await closed;
  container.inspect = async () => ({ Config: { Tty: true } });
  const tty = await fetch(url, { headers: { authorization } });
  streams[1].end('plain tty');
  assert.equal(await tty.text(), 'plain tty');
  const denied = await fetch(url, { method: 'POST', headers: { authorization } });
  assert.equal(denied.status, 405); assert.equal(denied.headers.get('allow'), 'GET');

  container.inspect = async () => ({ Config: { Tty: false } });
  const completed = await fetch(url, { headers: { authorization } });
  streams[2].end(Buffer.concat([frame(''), frame('complete')]));
  assert.equal(await completed.text(), 'complete');
  container.inspect = async () => ({});
  for (const invalid of [Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([1, 0, 0]), Buffer.from([1, 0, 0, 0, 0, 0, 0, 2, 65])]) {
    const response = await fetch(url, { headers: { authorization } });
    streams.at(-1).end(invalid);
    await assert.rejects(response.text());
  }
  let release;
  container.logs = () => new Promise(resolve => { release = resolve; });
  const abort = new AbortController();
  const responseClosed = new Promise(resolve => server.once('request', (req, res) => res.once('close', resolve)));
  const pending = fetch(url, { headers: { authorization }, signal: abort.signal });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  abort.abort(); await assert.rejects(pending); await responseClosed;
  const lateStream = new PassThrough();
  const lateClosed = new Promise(resolve => lateStream.once('close', resolve));
  release(lateStream); await lateClosed;
  assert.equal(lateStream.destroyed, true);
});
