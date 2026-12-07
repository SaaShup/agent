import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, statfs, mkdir, stat, unlink, writeFile, readFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createGzip, createGunzip } from 'node:zlib';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { diskUsage, demux } from './docker.js';

export const projectLabel = 'com.saashup.quota.project';
const invalid = (message, statusCode = 409) => Object.assign(Error(message), { statusCode });
// Strips Docker's 8-byte exec multiplexing frame headers while streaming,
// so large file downloads never have to sit fully in memory (unlike demux(),
// which needs the whole buffer up front for the small, bounded exec outputs
// used elsewhere in this file).
function demuxStream() {
  let buffered = Buffer.alloc(0);
  return new Transform({
    transform(chunk, encoding, callback) {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      let offset = 0;
      while (offset + 8 <= buffered.length && buffered[offset] <= 2 && buffered.readUIntBE(offset + 1, 3) === 0) {
        const size = buffered.readUInt32BE(offset + 4);
        if (offset + 8 + size > buffered.length) break;
        this.push(buffered.subarray(offset + 8, offset + 8 + size));
        offset += size + 8;
      }
      buffered = buffered.subarray(offset);
      callback();
    },
    flush(callback) { if (buffered.length) this.push(buffered); callback(); },
  });
}
export function volumeInput(data = {}) {
  if (!data || typeof data !== 'object' || typeof data.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(data.name)) throw invalid('A valid Docker volume name is required (at least two characters)', 400);
  const max = data.max_size === undefined ? 0 : data.max_size;
  if (!Number.isSafeInteger(max) || max < 0 || max > Math.floor(Number.MAX_SAFE_INTEGER / 1048576)) throw invalid('max_size must be a non-negative integer in MiB; 0 means unlimited', 400);
  if (data.driver !== undefined && data.driver !== 'local') throw invalid('Managed volumes require the local Docker driver', 400);
  return { name: data.name, max_size: max };
}

export class Volumes {
  constructor(docker, store, options = {}) {
    Object.assign(this, { docker, store, root: process.env.VOLUME_QUOTA_HOST_ROOT || '/', readdir, statfs }, options);
    this.tools = options.tools || new QuotaTools(this.root);
    this.enabled = options.enabled ?? Boolean(process.env.VOLUME_QUOTA_HOST_ROOT);
    // Staged on disk, not buffered in RAM, so this only needs to guard against filling the disk.
    this.downloadLimit = options.downloadLimit ?? (Number(process.env.VOLUME_DOWNLOAD_LIMIT_GIB) || 5) * 1024 * 1024 * 1024;
    this.pending = Promise.resolve();
    this.backupCleanup = setInterval(() => this.cleanupBackups().catch(error => this.writeError(error.message)), 60000);
    this.backupCleanup.unref();
    this.cleanupBackups().catch(error => this.writeError(error.message));
  }
  async capabilities() {
    try {
      const root = await this.host();
      const directory = path.join(this.root, root, 'volumes');
      const device = await this.filesystem(directory);
      if ((await this.tools.run('id', ['-u'])).trim() !== '0') throw invalid('Root privileges are required for host volume quotas', 503);
      await this.tools.run('setquota', ['--version']);
      await this.tools.project(directory);
      await this.tools.quota(directory, 0);
      const capacity = await this.capacity(root);
      return { available: true, filesystem: 'ext4', device, capacity, reason: 'Ext4 project quotas are enabled and accessible' };
    } catch (error) { return { available: false, reason: error.message }; }
  }
  async host() {
    if (process.env.DOCKER_HOST && !['unix://', 'unix:///var/run/docker.sock'].includes(process.env.DOCKER_HOST)) throw invalid('Host quotas require the local /var/run/docker.sock Engine', 503);
    if (!['/', '/proc/1/root'].includes(this.root)) throw invalid('VOLUME_QUOTA_HOST_ROOT must be / or /proc/1/root', 503);
    const info = await this.docker.info();
    if (info.SecurityOptions?.some(x => x.includes('rootless'))) throw invalid('Rootless Docker does not support host project quotas', 503);
    if (!path.isAbsolute(info.DockerRootDir || '')) throw invalid('Docker did not provide a host data root', 503);
    return info.DockerRootDir;
  }
  async filesystem(directory) { return this.tools.filesystem(directory); }
  async capacity(root) {
    const directory = path.join(this.root, root, 'volumes');
    await this.filesystem(directory);
    const disk = await this.statfs(directory);
    const free_bytes = disk.bavail * disk.bsize;
    if (!Number.isSafeInteger(free_bytes) || free_bytes < 0) throw invalid('Unable to determine available volume storage', 503);
    const volumes = [];
    for (const volume of (await this.docker.listVolumes()).Volumes || []) {
      const record = this.store.volumeQuotas?.volumes[volume.Name];
      if (!record || volume.Labels?.[projectLabel] !== String(record.project)) continue;
      const quota = await this.tools.quota(directory, record.project);
      volumes.push({ name: volume.Name, limit_bytes: quota.max_size * 1048576, usage_bytes: quota.usage_bytes });
    }
    // Used blocks already reduce bavail; reserve only each quota's unused portion.
    const reserved_bytes = volumes.reduce((sum, v) => sum + Math.max(0, v.limit_bytes - v.usage_bytes), 0);
    return { free_bytes, reserved_bytes, available_bytes: Math.max(0, free_bytes - reserved_bytes), volumes };
  }
  async ensureCapacity(root, name, limit) {
    const capacity = await this.capacity(root);
    const current = capacity.volumes.find(v => v.name === name);
    const used = current?.usage_bytes || 0;
    const credit = current ? Math.max(0, current.limit_bytes - used) : 0;
    const available = Math.max(0, capacity.free_bytes - capacity.reserved_bytes + credit);
    if (Math.max(0, limit * 1048576 - used) > available) throw invalid(`Insufficient volume storage: at most ${Math.floor((available + used) / 1048576)} MiB can be assigned to this volume`);
  }
  location(volume, root) {
    const expected = path.join(root, 'volumes', volume.Name, '_data');
    if (volume.Driver !== 'local' || volume.Options && Object.keys(volume.Options).length || volume.Scope !== 'local' || volume.Mountpoint !== expected) throw invalid('Only ordinary local Docker named volumes are supported');
    return path.join(this.root, expected);
  }
  async identity(volume, root, record) {
    if (!record || volume.Labels?.[projectLabel] !== String(record.project)) throw invalid('Only volumes created by this agent can have their limit changed');
    const directory = this.location(volume, root);
    await this.filesystem(directory);
    const project = await this.tools.project(directory);
    if (project.id !== record.project || !project.inherit) throw invalid('Volume project identity is incomplete; do not attach it; administrator recovery required', 503);
    return directory;
  }
  async list() {
    const data = await this.docker.listVolumes();
    const volumes = data.Volumes || [];
    if (volumes.length) {
      const usage = await diskUsage(this.docker).catch(() => ({}));
      const sizes = new Map((usage.Volumes || []).map(volume => [volume.Name, volume.UsageData]));
      for (const volume of volumes) if (sizes.get(volume.Name)) volume.UsageData = sizes.get(volume.Name);
    }
    const managed = volumes.filter(v => this.store.volumeQuotas?.volumes[v.Name] && v.Labels?.[projectLabel] === String(this.store.volumeQuotas.volumes[v.Name].project));
    if (managed.length) {
      const root = await this.host();
      for (const volume of managed) {
        const record = this.store.volumeQuotas.volumes[volume.Name];
        const directory = await this.identity(volume, root, record);
        const quota = await this.tools.quota(directory, record.project);
        Object.assign(volume, { max_size: quota.max_size, usage_bytes: quota.usage_bytes, project_id: record.project });
      }
    }
    return { ...data, Volumes: volumes, Warnings: data.Warnings || null };
  }
  change(method, data) {
    // Serialize allocation and all quota mutations, including after failed operations.
    const work = this.pending.catch(() => {}).then(() => this.write(method, volumeInput(data)));
    this.pending = work;
    return work;
  }
  async write(method, input) {
    const { name, max_size: limit } = input;
    const existing = ((await this.docker.listVolumes()).Volumes || []).find(v => v.Name === name);
    if (method === 'POST' && existing) throw invalid('Volume already exists');
    const record = this.store.volumeQuotas?.volumes[name];
    if (method === 'DELETE' && !record) return this.docker.getVolume(name).remove();
    if (method === 'PUT' && existing && !record) {
      if (limit) throw invalid('Only volumes created by this agent can have their limit changed');
      return { name, max_size: 0 };
    }
    if (method === 'POST' && !limit && (!this.enabled || !(await this.capabilities()).available)) return this.docker.createVolume({ Name: name, Driver: 'local' });
    const root = await this.host();
    if (method === 'POST') {
      const directory = path.join(this.root, root, 'volumes');
      const device = await this.filesystem(directory);
      if (limit) await this.ensureCapacity(root, name, limit);
      const state = this.store.volumeQuotas;
      const project = state.next_project;
      if (!Number.isInteger(project) || project < 1000000 || project > 2147483647) throw invalid('Project ID allocation state is invalid or exhausted', 503);
      const current = await this.tools.quota(directory, project);
      if (current.max_size || current.soft || current.usage_bytes || current.inodes || current.inode_soft || current.inode_hard) throw invalid('Reserved project ID is already in use; check host allocation', 503);
      state.next_project++;
      state.volumes[name] = { project };
      await this.store.save(); // Never reuse IDs, even after a crash or external Docker prune.
      await this.docker.createVolume({ Name: name, Driver: 'local', Labels: { [projectLabel]: String(project) } });
      const volume = await this.docker.getVolume(name).inspect();
      if (volume.Labels?.[projectLabel] !== String(project)) throw invalid('Concurrent external creation detected; volume left untouched');
      try {
        const target = this.location(volume, root);
        if (await this.filesystem(target) !== device) throw invalid('Volume filesystem changed during creation', 503);
        if ((await this.readdir(target)).length) throw invalid('New volume is not empty; refusing quota assignment');
        await this.tools.quota(target, project, limit);
        await this.tools.project(target, project);
        return volume;
      } catch (error) {
        await this.docker.getVolume(name).remove(); // Never force removal of an attached volume.
        await this.tools.quota(directory, project, 0);
        throw error;
      }
    }
    if (!existing) throw invalid('Volume not found', 404);
    const directory = await this.identity(await this.docker.getVolume(name).inspect(), root, record);
    if (method === 'PUT') {
      const value = await this.tools.quota(directory, record.project);
      if (limit && value.usage_bytes > limit * 1048576) throw invalid('New limit is below current storage usage');
      if (limit && (!value.max_size || limit > value.max_size)) await this.ensureCapacity(root, name, limit);
      await this.tools.quota(directory, record.project, limit);
      return { name, max_size: limit };
    }
    await this.docker.getVolume(name).remove();
    await this.tools.quota(path.join(this.root, root, 'volumes'), record.project, 0);
    return {};
  }
  backupDirectory() { return path.join(process.env.DATAPATH || '/data', 'volume-backups'); }
  async cleanupBackups() {
    let files;
    try { files = await readdir(this.backupDirectory()); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const file of files.filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
      const id = file.slice(0, -5);
      try { await this.backupMetadata(id); } catch (error) { if (error.statusCode !== 410 && error.statusCode !== 404) this.writeError(error.message); }
    }
  }
  async volumeAttachedContainers(name) {
    const attached = [];
    for (const item of await this.docker.listContainers({ all: true })) {
      const container = this.docker.getContainer(item.Id);
      const inspect = await container.inspect();
      if ((inspect.Mounts || []).some(mount => mount.Type === 'volume' && mount.Name === name)) attached.push({ container, inspect });
    }
    return attached;
  }
  async helper(volumeName, target = '/source', readOnly = false) {
    let image;
    if (process.env.HOSTNAME) {
      try { image = (await this.docker.getContainer(process.env.HOSTNAME).inspect()).Config?.Image; } catch {}
    }
    if (!image) throw invalid('Unable to determine the agent image for volume transfer', 503);
    const container = await this.docker.createContainer({
      name: `saashup-volume-transfer-${randomUUID()}`,
      Image: image,
      User: '0',
      Entrypoint: ['/bin/sh', '-c'],
      Cmd: ['sleep 3600'],
      // The agent image declares VOLUME /data; mask it so Docker does not
      // create an unrelated anonymous volume for every transfer helper.
      HostConfig: { Tmpfs: { '/data': 'size=1m' }, Mounts: [{ Type: 'volume', Source: volumeName, Target: target, ReadOnly: readOnly }] },
    });
    try { await container.start(); }
    catch (error) { await container.remove({ force: true, v: true }).catch(() => {}); throw error; }
    return container;
  }
  async helperExec(container, command) {
    const exec = await container.exec({ Cmd: ['/bin/sh', '-c', command], AttachStdout: true, AttachStderr: true, Tty: false });
    const stream = await exec.start({ Detach: false, Tty: false });
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const result = await exec.inspect();
    const output = demux(Buffer.concat(chunks));
    if (result.ExitCode !== 0) throw invalid(`Volume helper command failed: ${output.toString('utf8').trim() || 'unknown error'}`, 500);
    return output;
  }
  async browse(name, requested = '') {
    const input = volumeInput({ name });
    if (typeof requested !== 'string' || requested.length > 4096 || requested.startsWith('/') || requested.includes('\0') || requested.split('/').some(part => part === '..' || part === '.')) throw invalid('Invalid volume path', 400);
    if (!((await this.docker.listVolumes()).Volumes || []).some(volume => volume.Name === input.name)) throw invalid('Volume not found', 404);
    const helper = await this.helper(input.name, '/source', true);
    try {
      const exec = await helper.exec({ Cmd: ['node', '/app/src/volume-browser.js', requested], AttachStdout: true, AttachStderr: true, Tty: false });
      const stream = await exec.start({ Detach: false, Tty: false });
      const chunks = []; let size = 0;
      for await (const chunk of stream) { size += chunk.length; if (size > 3 * 1024 * 1024) { stream.destroy(); throw invalid('Browser output is too large', 413); } chunks.push(chunk); }
      let result;
      try { result = JSON.parse(demux(Buffer.concat(chunks)).toString('utf8')); } catch { throw invalid('Unable to read volume contents', 502); }
      if ((await exec.inspect()).ExitCode !== 0 || result.error) throw invalid(result.error || 'Unable to read volume contents', 400);
      return result;
    } finally { await helper.remove({ force: true, v: true }).catch(() => {}); }
  }
  async downloadFile(name, requested = '') {
    const input = volumeInput({ name });
    if (typeof requested !== 'string' || !requested || requested.length > 4096 || requested.startsWith('/') || requested.includes('\0') || requested.split('/').some(part => part === '..' || part === '.')) throw invalid('Invalid volume path', 400);
    if (!((await this.docker.listVolumes()).Volumes || []).some(volume => volume.Name === input.name)) throw invalid('Volume not found', 404);
    const helper = await this.helper(input.name, '/source', true);
    const tmpFile = path.join(os.tmpdir(), `volume-download-${randomUUID()}`);
    try {
      const exec = await helper.exec({ Cmd: ['node', '/app/src/volume-browser.js', requested, '--download'], AttachStdout: true, AttachStderr: true, Tty: false });
      const stream = await exec.start({ Detach: false, Tty: false });
      const limit = this.downloadLimit; let size = 0;
      const sizeGuard = new Transform({ transform(chunk, encoding, callback) { size += chunk.length; callback(size > limit ? invalid(`File is too large to download (limit ${limit / (1024 * 1024 * 1024)} GiB)`, 413) : null, chunk); } });
      try { await pipeline(stream, demuxStream(), sizeGuard, createWriteStream(tmpFile)); }
      catch (error) { await unlink(tmpFile).catch(() => {}); throw error; }
      if ((await exec.inspect()).ExitCode !== 0) {
        let message = 'Unable to read volume contents';
        try { message = JSON.parse(await readFile(tmpFile, 'utf8')).error || message; } catch { /* non-JSON stderr noise; keep the default message */ }
        await unlink(tmpFile).catch(() => {});
        throw invalid(message, 400);
      }
      return { filePath: tmpFile, filename: path.posix.basename(requested) };
    } finally { await helper.remove({ force: true, v: true }).catch(() => {}); }
  }
  async backup(name) {
    const input = volumeInput({ name });
    const volumes = ((await this.docker.listVolumes()).Volumes || []);
    if (!volumes.some(volume => volume.Name === input.name)) throw invalid('Volume not found', 404);
    await mkdir(this.backupDirectory(), { recursive: true });
    const id = randomUUID();
    const filename = path.join(this.backupDirectory(), `${id}.tar.gz`);
    const helper = await this.helper(input.name, '/source');
    try {
      const archive = await helper.getArchive({ path: '/source/.' });
      try { await pipeline(archive, createGzip({ level: 6 }), createWriteStream(filename, { mode: 0o600 })); } catch (error) { await unlink(filename).catch(() => {}); throw error; }
      const info = await stat(filename);
      const created = Date.now();
      const created_at = new Date(created).toISOString();
      const expires = new Date(created + 60 * 60 * 1000).toISOString();
      await writeFile(path.join(this.backupDirectory(), `${id}.json`), JSON.stringify({ id, name: input.name, filename, size: info.size, created_at, expires }), { mode: 0o600 });
      return { backup_id: id, created_at, name: input.name, size: info.size, expires, download_path: `/api/volumes/backups/${encodeURIComponent(id)}/download` };
    } finally { await helper.remove({ force: true, v: true }).catch(() => {}); }
  }
  writeError(message) { console.error(JSON.stringify({ name: 'agent-volume-backup', level: 'error', msg: message })); }
  async backupMetadata(id) {
    if (!/^[-a-zA-Z0-9]+$/.test(id)) throw invalid('Invalid backup id', 400);
    let metadata;
    try { metadata = JSON.parse(await readFile(path.join(this.backupDirectory(), `${id}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw invalid('Backup not found', 404); throw error; }
    metadata.filename = path.join(this.backupDirectory(), `${id}.tar.gz`);
    if (Date.parse(metadata.expires) <= Date.now()) {
      await Promise.all([unlink(metadata.filename).catch(() => {}), unlink(path.join(this.backupDirectory(), `${id}.json`)).catch(() => {})]);
      throw invalid('Backup has expired', 410);
    }
    return metadata;
  }
  async downloadBackup(id) { return this.backupMetadata(id); }
  fetchArchive(url, username, password) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return reject(invalid('source_url must use HTTP or HTTPS', 400));
      const client = parsed.protocol === 'https:' ? https : http;
      const headers = {};
      if (username !== undefined || password !== undefined) {
        if (typeof username !== 'string' || typeof password !== 'string') return reject(invalid('source_username and source_password must be strings', 400));
        headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      }
      const request = client.request(parsed, { method: 'GET', headers, rejectUnauthorized: !process.env.DISABLE_SSL_CHECK }, response => {
        if (response.statusCode !== 200) { response.resume(); return reject(invalid(`Source archive download failed with HTTP ${response.statusCode}`, response.statusCode === 401 || response.statusCode === 403 ? response.statusCode : 502)); }
        resolve(response);
      });
      request.setTimeout(30000, () => request.destroy(new Error('Source archive download timed out')));
      request.on('error', error => reject(error));
      request.end();
    });
  }
  async restore(name, sourceUrl, username, password) {
    const input = volumeInput({ name });
    const existing = ((await this.docker.listVolumes()).Volumes || []).find(volume => volume.Name === input.name);
    if (!existing) throw invalid('Destination volume not found', 404);
    const attached = await this.volumeAttachedContainers(input.name);
    if (attached.some(item => item.inspect.State?.Running)) throw invalid('Destination volume is attached to a running container; stop it before restore', 409);
    const helper = await this.helper(input.name, '/destination');
    try {
      const empty = await this.helperExec(helper, 'if test -z "$(ls -A /destination)"; then echo EMPTY; else echo NOT_EMPTY; fi');
      if (empty.toString('utf8').trim() !== 'EMPTY') throw invalid('Destination volume is not empty', 409);
      const response = await this.fetchArchive(sourceUrl, username, password);
      const gunzip = createGunzip();
      const upload = new Promise((resolve, reject) => helper.putArchive(gunzip, { path: '/destination', noOverwriteDirNonDir: 'true' }, error => error ? reject(error) : resolve()));
      await Promise.all([pipeline(response, gunzip), upload]);
      return { name: input.name, restored: true };
    } finally { await helper.remove({ force: true, v: true }).catch(() => {}); }
  }
}

const execute = promisify(execFile);
export class QuotaTools {
  constructor(root = '/', run = execute) { this.root = root; this.execute = run; this.mounts = new Map(); }
  hostPath(directory) { return this.root === '/' ? directory : directory.slice(this.root.length); }
  async run(tool, args) {
    const host = this.root !== '/';
    try {
      const { stdout, stderr } = await this.execute(host ? 'nsenter' : tool, host ? ['--target', '1', '--mount', '--root=/proc/1/root', '--wd=/', '--', tool, ...args] : args, { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
      if (stderr.trim()) throw Error(stderr.trim());
      return stdout;
    } catch (error) {
      const detail = error.stderr?.trim() || error.message;
      if (host && error.code === 'ENOENT') throw invalid('The agent is missing nsenter. Rebuild the agent image to enable host quota access.', 503);
      if (error.code === 'ENOENT' || /failed to execute.*(?:No such file or directory|not found)/i.test(detail)) {
        const packages = { findmnt: 'util-linux', lsblk: 'util-linux', setquota: 'quota', repquota: 'quota', chattr: 'e2fsprogs', lsattr: 'e2fsprogs', id: 'coreutils' };
        throw invalid(`Host tool ${tool} is missing. On Debian/Ubuntu, run on the Docker host: sudo apt-get install ${packages[tool]}`, 503);
      }
      if (error.code === 'EACCES' || error.code === 'EPERM' || /permission denied|operation not permitted/i.test(detail)) throw invalid('The agent lacks permission to access host quotas. Enable quota host access with root and host namespace privileges.', 503);
      if (tool === 'findmnt' && !error.stderr?.trim()) throw invalid(`Cannot access Docker volume storage at ${args[2]}. Enable quota host access and verify the Docker data root.`, 503);
      throw invalid(`Host ${tool} failed: ${detail}`, 503);
    }
  }
  async filesystem(directory) {
    const output = await this.run('findmnt', ['--json', '--target', this.hostPath(directory), '--output', 'FSTYPE,SOURCE,OPTIONS,TARGET']);
    const mount = JSON.parse(output).filesystems?.[0];
    if (!mount || mount.fstype !== 'ext4' || !mount.options.split(',').includes('prjquota') || !mount.source.startsWith('/dev/') || mount.source.includes('[')) throw invalid('Docker volumes must reside on real ext4 mounted with prjquota', 503);
    const devices = (await this.run('lsblk', ['--inverse', '--noheadings', '--raw', '--output', 'TYPE', '--', mount.source])).trim().split(/\s+/);
    if (!devices[0] || devices.includes('loop')) throw invalid('Loopback filesystems are unsupported; a real ext4 block device is required', 503);
    this.mounts.set(directory, mount);
    return mount.source;
  }
  async project(directory, id) {
    const target = this.hostPath(directory);
    if (id !== undefined) await this.run('chattr', ['-p', String(id), '+P', '--', target]);
    const result = (await this.run('lsattr', ['-d', '-p', '--', target])).trim().match(/^(\d+)\s+([a-zA-Z-]+)\s+/);
    if (!result) throw invalid('Unable to read ext4 project identity from lsattr', 503);
    const project = { id: Number(result[1]), inherit: result[2].includes('P') };
    if (id !== undefined && (project.id !== id || !project.inherit)) throw invalid('chattr did not apply the requested project identity and inheritance', 503);
    return project;
  }
  async quota(directory, id, limit) {
    await this.filesystem(directory);
    const mountpoint = this.mounts.get(directory).target;
    if (limit !== undefined) {
      await this.run('setquota', ['-P', String(id), '0', String(limit * 1024), '0', '0', '--', mountpoint]);
      return;
    }
    const output = await this.run('repquota', ['-P', '-n', '-v', '-O', 'csv', '--', mountpoint]);
    if (!output.startsWith('Project,BlockStatus,FileStatus,BlockUsed,')) throw invalid('Unable to read project quotas from repquota', 503);
    const row = output.trim().split('\n').slice(1).map(line => line.split(',')).find(fields => fields[0] === `#${id}`);
    if (!row) return { max_size: 0, soft: 0, usage_bytes: 0, inodes: 0, inode_soft: 0, inode_hard: 0 };
    const values = [3, 4, 5, 7, 8, 9].map(index => row[index]);
    if (values.some(value => !/^\d+$/.test(value))) throw invalid('Invalid numeric project quota report', 503);
    const [used, soft, hard, inodes, inode_soft, inode_hard] = values.map(Number);
    return { max_size: hard / 1024, soft, usage_bytes: used * 1024, inodes, inode_soft, inode_hard };
  }
}
