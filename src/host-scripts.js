import { spawn as nodeSpawn } from 'node:child_process';
import { readdir as nodeReaddir, readFile as nodeReadFile, writeFile as nodeWriteFile, unlink as nodeUnlink, mkdir as nodeMkdir, rename as nodeRename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const invalid = (message, statusCode = 409) => Object.assign(Error(message), { statusCode });
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ignore = () => {};

// Best-effort guard against the single most common catastrophic accident, not
// a security boundary: it only catches `rm --no-preserve-root ... /` written
// plainly, and is trivially bypassed (a variable, a different tool, base64...)
// by anyone who can already call this endpoint.
function wipesRootFilesystem(content) {
  return content.split(/[\n;&|]+/).some(segment => {
    const tokens = segment.trim().split(/\s+/);
    return tokens.some(token => token === 'rm' || token.endsWith('/rm'))
      && tokens.includes('--no-preserve-root')
      && tokens.includes('/');
  });
}

function waitForSpawn(child) {
  return new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
}

// Runs a one-off script with the agent's own privileges, on the host rather
// than in a container, the same way QuotaTools runs individual quota tools:
// through nsenter into the host's PID 1 mount namespace and root when the
// agent itself runs in another one (VOLUME_QUOTA_HOST_ROOT's companion flag).
export class HostScriptRunner {
  constructor(options = {}) {
    Object.assign(this, { root: process.env.HOST_EXEC_ROOT || '/', spawn: nodeSpawn, writeFile: nodeWriteFile, unlink: nodeUnlink }, options);
    this.enabled = options.enabled ?? Boolean(process.env.HOST_EXEC_ROOT);
  }
  guard() {
    if (!this.enabled) throw invalid('Host script execution is disabled; set HOST_EXEC_ROOT to enable it', 503);
    if (!['/', '/proc/1/root'].includes(this.root)) throw invalid('HOST_EXEC_ROOT must be / or /proc/1/root', 503);
  }
  validateEnv(env) {
    if (env === undefined) return {};
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw invalid('data.env must be an object of string values', 400);
    for (const [key, value] of Object.entries(env)) if (!envNamePattern.test(key) || typeof value !== 'string') throw invalid('data.env keys must be valid environment variable names with string values', 400);
    return env;
  }
  async exec(content, env) {
    this.guard();
    if (typeof content !== 'string' || !content.trim()) throw invalid('data.content must be a non-empty script', 400);
    if (wipesRootFilesystem(content)) throw invalid('data.content must not wipe the root filesystem (rm --no-preserve-root on /)', 400);
    const variables = this.validateEnv(env);
    const host = this.root !== '/';
    const file = path.join(host ? path.join(this.root, 'tmp') : os.tmpdir(), `script-${randomUUID()}.sh`);
    // Default to /bin/sh when the script has no shebang of its own, so plain
    // scripts keep working now that we exec the file instead of wrapping it.
    const source = content.startsWith('#!') ? content : `#!/bin/sh\n${content}`;
    await this.writeFile(file, source, { mode: 0o700 });
    const hostFile = host ? file.slice(this.root.length) : file;
    // Executed directly (not via `sh <file>`) so the kernel reads the script's
    // own shebang and picks whatever interpreter it asks for (sh, bash, python...).
    const command = host ? 'nsenter' : file;
    // --wdns (not --wd): --wd opens its directory before switching namespaces, as a
    // "tunnel" into the agent's own mount namespace — after the chroot below, that
    // directory isn't reachable from the host's namespace, and the new process's
    // getcwd() fails. --wdns resolves "/" after the namespace switch and chroot.
    const args = host ? ['--target', '1', '--mount', '--root=/proc/1/root', '--wdns=/', '--', hostFile] : [];
    // detached: true makes this process the leader of its own process group, so
    // killing it can also reach whatever it forks (e.g. the interpreter it execs
    // into, in turn forking a `sleep` or similar) — see the kill wrapper below.
    const child = this.spawn(command, args, { env: { ...process.env, ...variables, LC_ALL: 'C', LANG: 'C' }, detached: true });
    try { await waitForSpawn(child); }
    catch (error) {
      await this.unlink(file).catch(ignore);
      if (host && error.code === 'ENOENT') throw invalid('The agent is missing nsenter. Rebuild the agent image to enable host script execution.', 503);
      throw invalid(`Unable to start host script: ${error.message}`, 503);
    }
    // A later, unrelated error on the same child (e.g. the host process dying)
    // must not crash the agent: Node throws on an 'error' event with no listener.
    child.on('error', ignore);
    child.once('close', () => { this.unlink(file).catch(ignore); });
    // A bare child.kill() only signals the directly spawned process (nsenter, which
    // execve()s into the script's own interpreter at the same pid) — any process that
    // interpreter then forks (e.g. `sleep` as an external command) is not in its signal
    // path and survives as an orphan once the interpreter dies. Signal the whole process
    // group instead (negative pid), falling back to the direct kill if the group is
    // already gone or this isn't a real child process (e.g. a test double).
    if (typeof child.kill === 'function') {
      const directKill = child.kill.bind(child);
      child.kill = (signal) => {
        try { process.kill(-child.pid, signal || 'SIGTERM'); }
        catch { directKill(signal); }
      };
    }
    return child;
  }
  async capabilities() {
    if (!this.enabled) return { available: false, reason: 'Host script execution is disabled; set HOST_EXEC_ROOT to enable it' };
    try {
      this.guard();
      if (this.root !== '/') { const probe = this.spawn('nsenter', ['--version'], { env: process.env }); await waitForSpawn(probe); probe.on('error', ignore); }
      return { available: true, reason: 'Host script execution is enabled' };
    } catch (error) {
      if (error.code === 'ENOENT') return { available: false, reason: 'The agent is missing nsenter. Rebuild the agent image to enable host script execution.' };
      return { available: false, reason: error.message };
    }
  }
}

function validateScriptFields({ name, content }, { partial = false } = {}) {
  const changes = {};
  if (!partial || name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw invalid('data.name must be a non-empty string up to 200 characters', 400);
    changes.name = name.trim();
  }
  if (!partial || content !== undefined) {
    if (typeof content !== 'string' || !content.trim()) throw invalid('data.content must be a non-empty script', 400);
    if (wipesRootFilesystem(content)) throw invalid('data.content must not wipe the root filesystem (rm --no-preserve-root on /)', 400);
    changes.content = content;
  }
  return changes;
}

// Stores reusable scripts as one JSON file per id under DATAPATH, the same
// way volume backups keep one metadata file per backup (see Volumes.backup
// in volumes.js). Running a stored script is just handing its content to
// HostScriptRunner.exec, same as an ad hoc run.
export class HostScriptLibrary {
  constructor(options = {}) {
    Object.assign(this, { readdir: nodeReaddir, readFile: nodeReadFile, writeFile: nodeWriteFile, unlink: nodeUnlink, mkdir: nodeMkdir, rename: nodeRename }, options);
    this.directory = options.directory || path.join(process.env.DATAPATH || '/data', 'host-scripts');
  }
  file(id) { return path.join(this.directory, `${id}.json`); }
  async list() {
    let files;
    try { files = await this.readdir(this.directory); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const scripts = [];
    for (const name of files.filter(entry => entry.endsWith('.json') && idPattern.test(entry.slice(0, -5)))) {
      try { const { content: _content, ...metadata } = JSON.parse(await this.readFile(path.join(this.directory, name), 'utf8')); scripts.push(metadata); }
      catch { /* skip a file that disappeared or failed to parse between readdir and readFile */ }
    }
    return scripts.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  async get(id) {
    if (!idPattern.test(id)) throw invalid('Script not found', 404);
    try { return JSON.parse(await this.readFile(this.file(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw invalid('Script not found', 404); throw error; }
  }
  async create(data) {
    const { name, content } = validateScriptFields(data || {});
    await this.mkdir(this.directory, { recursive: true });
    const created_at = new Date().toISOString();
    const script = { id: randomUUID(), name, content, created_at, updated_at: created_at };
    await this.writeFile(this.file(script.id), JSON.stringify(script), { mode: 0o600 });
    return script;
  }
  async update(id, data) {
    const existing = await this.get(id);
    const changes = validateScriptFields(data || {}, { partial: true });
    const script = { ...existing, ...changes, updated_at: new Date().toISOString() };
    await this.writeFile(`${this.file(id)}.tmp`, JSON.stringify(script), { mode: 0o600 });
    await this.rename(`${this.file(id)}.tmp`, this.file(id));
    return script;
  }
  async remove(id) {
    await this.get(id);
    await this.unlink(this.file(id));
    return {};
  }
}
