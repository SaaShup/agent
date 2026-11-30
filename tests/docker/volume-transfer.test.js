// Run against an isolated Docker daemon: VOLUME_TRANSFER_DOCKER_TEST=1 VOLUME_TRANSFER_TEST_IMAGE=<agent-image> node --test tests/docker/volume-transfer.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import Docker from 'dockerode';
import { Agent } from '../../src/agent.js';
import { Store } from '../../src/config.js';
import { createServer } from '../../src/server.js';

test('real Docker same-agent backup and restore preserves files and keeps source running', { skip: process.env.VOLUME_TRANSFER_DOCKER_TEST !== '1' }, async t => {
  const image = process.env.VOLUME_TRANSFER_TEST_IMAGE;
  assert.ok(image, 'Set VOLUME_TRANSFER_TEST_IMAGE to a locally built agent image');
  const directory = await mkdtemp(path.join(tmpdir(), 'docker-volume-transfer-'));
  const previous = { HOSTNAME: process.env.HOSTNAME, DATAPATH: process.env.DATAPATH, API_USERNAME: process.env.API_USERNAME, API_PASSWORD: process.env.API_PASSWORD };
  Object.assign(process.env, { HOSTNAME: 'volume-transfer-test-self', DATAPATH: directory, API_USERNAME: 'test-agent', API_PASSWORD: 'test-password' });
  const docker = new Docker();
  const proxy = new Proxy(docker, { get(target, key) { if (key === 'getContainer') return id => id === 'volume-transfer-test-self' ? { inspect: async () => ({ Config: { Image: image } }) } : target.getContainer(id); const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; } });
  const suffix = randomUUID(), source = `test-transfer-source-${suffix}`, destination = `test-transfer-dest-${suffix}`;
  let agent, server, attached;
  t.after(async () => {
    if (server) { server.closeTerminals(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (agent) await agent.close();
    if (attached) await attached.remove({ force: true, v: true }).catch(() => {});
    for (const name of [source, destination]) await docker.getVolume(name).remove().catch(error => { if (error.statusCode !== 404) throw error; });
    await rm(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  await docker.createVolume({ Name: source });
  const store = await new Store(directory).load();
  agent = new Agent(proxy, store, { journal: async () => {} });
  attached = await agent.volumeManager.helper(source);
  await agent.volumeManager.helperExec(attached, "mkdir -p /source/nested && printf 'real volume data\\n' > /source/nested/data.txt && printf 'root file\\n' > /source/root.txt");
  server = createServer(agent); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const authorization = 'Basic ' + Buffer.from('test-agent:test-password').toString('base64');
  const post = (route, data) => fetch(base + route, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ data }) });
  const response = await post('/api/engine/volumes/backup', { name: source });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await attached.inspect()).State.Running, true);
  const { url } = await response.json();
  assert.equal((await fetch(url)).status, 401);
  const missing = await post('/api/engine/volumes/restore', { name: destination, source_url: url });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { message: 'Destination volume not found' });
  await docker.createVolume({ Name: destination });
  const restore = await post('/api/engine/volumes/restore', { name: destination, source_url: url, source_username: 'test-agent', source_password: 'test-password' });
  assert.equal(restore.status, 200, await restore.clone().text());
  const check = await agent.volumeManager.helper(destination);
  try {
    assert.equal((await agent.volumeManager.helperExec(check, 'cat /source/nested/data.txt')).toString(), 'real volume data\n');
    assert.equal((await agent.volumeManager.helperExec(check, 'cat /source/root.txt')).toString(), 'root file\n');
    await assert.rejects(agent.volumeManager.restore(destination, url, 'test-agent', 'test-password'), { statusCode: 409 });
  } finally { await check.remove({ force: true, v: true }); }
});
