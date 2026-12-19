import http from 'node:http';
import https from 'node:https';
import { randomBytes, X509Certificate } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Transform, pipeline } from 'node:stream';
import { authenticated, sameOrigin } from './auth.js';
import { collect } from './docker.js';
import { networkSubnet, resourceLimits, supplementaryGroups } from './mapping.js';
import { metrics } from './metrics.js';
import { terminals } from './terminal.js';
import { hostSshKeys } from './host-ssh.js';
import { AccessControl } from './access-control.js';
const assets = { '/theme.js': ['theme.js', 'text/javascript'], '/saashup-logo.svg': ['saashup-logo.svg', 'image/svg+xml'], '/vendor/swagger-ui-bundle.js': ['../node_modules/swagger-ui-dist/swagger-ui-bundle.js', 'text/javascript'], '/vendor/swagger-ui.css': ['../node_modules/swagger-ui-dist/swagger-ui.css', 'text/css'], '/doc.css': ['doc.css', 'text/css'], '/vendor/xterm.js': ['../node_modules/@xterm/xterm/lib/xterm.mjs', 'text/javascript'], '/vendor/xterm.css': ['../node_modules/@xterm/xterm/css/xterm.css', 'text/css'], '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/doc': ['doc.html', 'text/html'], '/doc.js': ['doc.js', 'text/javascript'], '/openapi': ['openapi.yml', 'application/yaml'], '/openapi.yml': ['openapi.yml', 'application/yaml'], '/openapi.json': ['openapi.json', 'application/json'] };
function send(res, status, body, type = 'application/json') { if (res.destroyed || res.writableEnded) return; res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` }); res.end(type === 'application/json' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body); }
const MIME_TYPES = { '.txt': 'text/plain', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.csv': 'text/csv', '.xml': 'application/xml', '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.yml': 'application/yaml', '.yaml': 'application/yaml' };
function mimeType(filename) { const ext = /\.[^./\\]+$/.exec(filename || '')?.[0].toLowerCase(); return (ext && MIME_TYPES[ext]) || 'application/octet-stream'; }
// Lets peers on the agent's own Docker networks (e.g. a monitoring stack scraping metrics) keep access across a disconnect/re-register cycle, which otherwise wipes the ACL down to just the manager IP.
async function attachedSubnets(docker) {
  if (!process.env.HOSTNAME) return [];
  try {
    const self = await docker.getContainer(process.env.HOSTNAME).inspect();
    const ids = new Set(Object.values(self.NetworkSettings?.Networks || {}).map(n => n.NetworkID).filter(Boolean));
    if (!ids.size) return [];
    const networks = await docker.listNetworks();
    return networks.filter(n => ids.has(n.Id)).map(n => n.IPAM?.Config?.[0]?.Subnet).filter(Boolean);
  } catch { return []; }
}
// Streams a spawned script's stdout/stderr/exit code to the client as NDJSON,
// shared by the ad hoc and stored-script run routes.
async function streamScriptRun(res, child) {
  if (res.destroyed) { child.kill(); return; }
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const write = line => { if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`); };
  res.on('close', () => { if (!res.writableEnded) child.kill(); });
  child.stdout.on('data', chunk => write({ stream: 'stdout', data: chunk.toString('utf8') }));
  child.stderr.on('data', chunk => write({ stream: 'stderr', data: chunk.toString('utf8') }));
  await new Promise(resolve => child.once('close', code => { write({ exitCode: code ?? -1 }); res.end(); resolve(); }));
}
async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw Object.assign(new Error('Request body too large'), { statusCode: 413 }); chunks.push(chunk); }
  if (!size) return {};
  try { const data = JSON.parse(Buffer.concat(chunks)); if (data === null || Array.isArray(data) || typeof data !== 'object') throw Error(); return data; }
  catch { throw Object.assign(new Error('Invalid JSON object'), { statusCode: 400 }); }
}
export function createServer(agent, tlsOptions) {
  const access = new AccessControl(agent.store || { save: async () => {} });
  let terminal;
  const server = (tlsOptions ? https : http).createServer({ ...tlsOptions, requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    const styleNonce = randomBytes(18).toString('base64');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`);
    try {
      if (!access.allowed(req)) return send(res, 403, { message: 'Your IP address is not allowed' });
      const url = new URL(req.url, 'http://localhost'); const route = url.pathname;
      if (route === '/doc') res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy') + "; style-src-attr 'unsafe-inline'; img-src 'self' data:");
      if (!await authenticated(req)) { res.setHeader('WWW-Authenticate', 'Basic realm="Paashup Agent", charset="UTF-8"'); return send(res, 401, { message: 'Unauthorized' }); }
      if (!access.allowed(req)) return send(res, 403, { message: 'Your IP address is not allowed' });
      if ((req.method !== 'GET' && req.method !== 'HEAD' || route.startsWith('/api/engine/')) && !sameOrigin(req)) return send(res, 403, { message: 'Cross-origin request rejected' });
      if (route === '/admin/access-control') {
        if (req.method === 'GET') return send(res, 200, access.status(req));
        if (req.method === 'PUT') {
          const input = await body(req);
          if (!access.allowed(req)) return send(res, 403, { message: 'Your IP address is not allowed' });
          const result = await access.update(input, req);
          terminal.recheck();
          return send(res, 200, result);
        }
        res.setHeader('Allow', 'GET, PUT'); return send(res, 405, { message: 'Method not allowed' });
      }
      if (route === '/api/tls/certificate') {
        if (!tlsOptions) return send(res, 404, { message: 'HTTPS is not enabled' });
        if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD'); return send(res, 405, { message: 'Method not allowed' }); }
        res.setHeader('Content-Disposition', 'attachment; filename="paashup-agent.crt"');
        return send(res, 200, req.method === 'HEAD' ? '' : new X509Certificate(tlsOptions.ca).toString(), 'application/x-pem-file');
      }
      if (route === '/api/ssh-keys') {
        if (!['GET', 'POST', 'DELETE'].includes(req.method)) { res.setHeader('Allow', 'GET, POST, DELETE'); return send(res, 405, { message: 'Method not allowed' }); }
        const result = await hostSshKeys(req.method, req.method === 'GET' ? undefined : await body(req));
        if (req.method !== 'GET') console.info(JSON.stringify({ event: 'ssh-key-request', action: req.method, time: new Date().toISOString() }));
        return send(res, 200, result);
      }
      if (route === '/admin/config') {
        if (req.method === 'GET') return send(res, 200, agent.store.config);
        if (req.method === 'PATCH') {
          const config = await body(req);
          const keys = ['netbox_url', 'netbox_token', 'ui', 'id', 'endpoint'];
          if (config.netbox_url && !['http:', 'https:'].includes(new URL(config.netbox_url).protocol)) return send(res, 400, { message: 'Management URL must use HTTP or HTTPS' });
          for (const key of keys) if (Object.hasOwn(config, key)) agent.store.config[key] = config[key];
          if (process.env.NETBOX_URL) agent.store.config.netbox_url = process.env.NETBOX_URL;
          await agent.store.save(); return send(res, 200, agent.store.config);
        }
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && assets[route]) { const [name, type] = assets[route]; let data = req.method === 'HEAD' ? '' : await readFile(new URL(`../public/${name}`, import.meta.url)); if (route === '/' && req.method !== 'HEAD') data = data.toString().replace('<head>', `<head><meta name="style-nonce" content="${styleNonce}">`); return send(res, 200, data, type); }
      if (req.method === 'GET' && route === '/info') return send(res, 200, await agent.info());
      if (req.method === 'GET' && route === '/system/usage') return send(res, 200, await agent.usage());
      if (req.method === 'GET' && route === '/metrics') return send(res, 200, await metrics(agent), 'text/plain');
      if (req.method === 'GET' && route === '/api/containers') return send(res, 200, await agent.containers());
      if (req.method === 'GET' && route === '/api/images') return send(res, 200, await agent.docker.listImages({ digests: true }));
      if (req.method === 'GET' && route === '/api/volumes') return send(res, 200, await agent.volumes());
      if (req.method === 'GET' && route === '/api/networks') return send(res, 200, await agent.docker.listNetworks());
      if (req.method === 'GET' && route === '/api/registries') return send(res, 200, await agent.registries(false));
      const prune = route.match(/^\/api\/engine\/([^/]+)\/prune$/);
      if (prune) {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { message: 'Prune requires POST' }); }
        return send(res, 200, await agent.prune(prune[1], await body(req)));
      }
      const logStream = route.match(/^\/api\/engine\/containers\/([^/]+)\/logs\/stream$/);
      if (logStream) {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { message: 'Log streaming requires GET' }); }
        const container = agent.docker.getContainer(decodeURIComponent(logStream[1]));
        const info = await container.inspect();
        const stream = await container.logs({ stdout: true, stderr: true, timestamps: true, tail: 50, follow: true });
        if (res.destroyed) { stream.destroy(); return; }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        if (info.Config?.Tty) pipeline(stream, res, () => {});
        else {
          let header = Buffer.alloc(0), remaining = 0;
          const decode = new Transform({ transform(chunk, encoding, callback) {
            while (chunk.length) {
              if (!remaining) {
                const needed = 8 - header.length;
                header = Buffer.concat([header, chunk.subarray(0, needed)]); chunk = chunk.subarray(needed);
                if (header.length < 8) break;
                if (header[0] > 2 || header.readUIntBE(1, 3) !== 0) return callback(Error('Invalid Docker log frame'));
                remaining = header.readUInt32BE(4); header = Buffer.alloc(0);
                if (!remaining) continue;
              }
              const length = Math.min(remaining, chunk.length);
              this.push(chunk.subarray(0, length)); chunk = chunk.subarray(length); remaining -= length;
            }
            callback();
          }, flush(callback) { callback(header.length || remaining ? Error('Incomplete Docker log frame') : undefined); } });
          pipeline(stream, decode, res, () => {});
        }
        return;
      }
      const extra = route.match(/^\/api\/engine\/containers\/([^/]+)\/(exec|logs|stats|ws)$/);
      if (extra) {
        const id = decodeURIComponent(extra[1]), action = extra[2], c = agent.docker.getContainer(id);
        if (action === 'exec' && req.method === 'PUT') {
          const input = await body(req);
          // The legacy synchronous disabled-exec response is a 200 echo of
          // Docker's exec options; it never creates or starts an exec.
          if (process.env.DISABLE_EXEC) return send(res, 200, JSON.stringify({ AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: input.cmd }), 'text/plain');
          if (!Array.isArray(input.cmd) || input.cmd.length === 0 || input.cmd.some(x => typeof x !== 'string')) return send(res, 400, { message: 'cmd must be an array of strings' });
          const exec = await c.exec({ AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: input.cmd });
          return send(res, 200, JSON.stringify({ stdout: (await collect(await exec.start({ Detach: false, Tty: false }))).toString('utf8') }), 'text/plain');
        }
        if (action === 'logs' && req.method === 'GET') {
          const data = await collect(await c.logs({ stdout: true, stderr: true, timestamps: true, tail: 50 }));
          return data.length ? send(res, 200, data.subarray(8).toString('utf8'), 'text/plain') : send(res, 200, '{}', 'text/plain');
        }
        if (action === 'stats' && req.method === 'GET') return send(res, 200, await c.stats({ stream: false }));
        if (action === 'ws' && req.method === 'POST') {
          if (process.env.DISABLE_EXEC) return send(res, 403, { code: 403, message: 'Exec stream is disabled' });
          const containers = await agent.docker.listContainers({ all: true });
          if (!containers.some(c => c.Id === id && c.State === 'running')) return send(res, 404, { code: 404, message: 'Containers not found' });
          return send(res, 200, { path: terminal.allow(id) });
        }
      }
      const engine = route.match(/^\/api\/engine\/([^/]+)$/);
      if (engine && ['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) {
        if (agent.pruning) return send(res, 409, { message: 'Prune is in progress; retry when it finishes' });
        const type = engine[1]; const input = req.method === 'GET' ? {} : await body(req);
        // A prune can start while a streamed request body is being received.
        if (agent.pruning) return send(res, 409, { message: 'Prune is in progress; retry when it finishes' });
        if (req.method === 'GET' && type === 'endpoint' && url.searchParams.has('url')) {
          const value = process.env.NETBOX_URL || url.searchParams.get('url');
          if (value && !['http:', 'https:'].includes(new URL(value).protocol)) return send(res, 400, { message: 'Management URL must use HTTP or HTTPS' });
          await access.learn(req, await attachedSubnets(agent.docker));
          terminal.recheck();
          Object.assign(agent.store.config, { netbox_url: value, id: url.searchParams.get('id') || '', netbox_token: url.searchParams.get('token') || '', endpoint: url.searchParams.get('endpoint') || '' }); await agent.store.save();
        }
        let operationData = input.data;
        if (req.method === 'PUT' && type === 'containers' && input.data?.operation === 'recreate') {
          const target = await agent.recreationTarget(input.data.ContainerID);
          if (agent.isOwnContainer(target)) operationData = { ...input.data, ContainerID: target.Id, operation: 'stop' };
        }
        if (type === 'containers' && (req.method === 'POST' || (req.method === 'PUT' && operationData?.operation === 'recreate'))) { resourceLimits(operationData); supplementaryGroups(operationData?.group_add); }
        if (type === 'networks' && req.method === 'POST') networkSubnet(input.data?.subnet);
        // Volume errors must reach the caller before a volume can be attached.
        if (type === 'volumes' && req.method !== 'GET') { await agent.write(req.method, type, input.data); return send(res, 202, input); }
        // Preserve the original acknowledgment payload: body for writes, {} for reads.
        send(res, 202, input);
        agent.enqueue(`${type}:${input.data?.ContainerID || input.data?.name || ''}`, async () => {
          if (req.method !== 'GET') {
            await agent.write(req.method, type, operationData);
            if (req.method === 'DELETE' && type === 'endpoint') terminal.reset();
            else terminal.recheck();
            return;
          }
          if (type !== 'endpoint') return agent.sync(type);
          // Registration fans out to every inventory, as the legacy flow did.
          // One rejected inventory must not prevent the others from importing.
          for (const resource of ['endpoint', 'networks', 'volumes', 'images', 'containers']) {
            try { await agent.sync(resource); } catch (error) { agent.log(error); }
          }
        }); return;
      }
      const volumeBrowse = route.match(/^\/api\/volumes\/([^/]+)\/browse$/);
      if (volumeBrowse) {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { message: 'Volume browsing requires GET' }); }
        return send(res, 200, await agent.volumeBrowse(decodeURIComponent(volumeBrowse[1]), url.searchParams.get('path') || ''));
      }
      const volumeFile = route.match(/^\/api\/volumes\/([^/]+)\/file$/);
      if (volumeFile) {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { message: 'File download requires GET' }); }
        const { filePath, filename } = await agent.volumeDownloadFile(decodeURIComponent(volumeFile[1]), url.searchParams.get('path') || '');
        try {
          const { size } = await stat(filePath);
          res.writeHead(200, { 'Content-Type': mimeType(filename), 'Content-Length': size, 'Content-Disposition': `attachment; filename="${filename.replace(/["\r\n]/g, '')}"`, 'Cache-Control': 'no-store' });
          await new Promise((resolve, reject) => { const stream = createReadStream(filePath); stream.on('error', reject); stream.on('end', resolve); stream.pipe(res); });
        } finally { await unlink(filePath).catch(() => {}); }
        return;
      }
      const backupDownload = route.match(/^\/api\/volumes\/backups\/([^/]+)\/download$/);
      if (backupDownload) {
        if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { message: 'Backup download requires GET' }); }
        const metadata = await agent.volumeBackupMetadata(decodeURIComponent(backupDownload[1]));
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': metadata.size, 'Content-Disposition': `attachment; filename="${metadata.name}-${metadata.id}.tar.gz"`, 'Cache-Control': 'no-store' });
        await new Promise((resolve, reject) => { const stream = createReadStream(metadata.filename); stream.on('error', reject); stream.on('end', resolve); stream.pipe(res); });
        return;
      }
      if (route === '/api/engine/volumes/backup') {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { message: 'Volume backup requires POST' }); }
        const input = await body(req);
        if (!input.data || typeof input.data.name !== 'string') return send(res, 400, { message: 'data.name is required' });
        const result = await agent.volumeBackup(input.data.name);
        const forwarded = req.headers['x-forwarded-proto'];
        const forwardedProtocol = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
        const protocol = ['http', 'https'].includes(forwardedProtocol) ? forwardedProtocol : tlsOptions ? 'https' : 'http';
        const host = req.headers.host || `localhost:${req.socket.localPort || 1880}`;
        const url = new URL(result.download_path, `${protocol}://${host}`).toString();
        return send(res, 200, { url, backup_id: result.backup_id, created_at: result.created_at });
      }
      if (route === '/api/engine/host/scripts') {
        if (req.method === 'GET') return send(res, 200, await agent.hostScriptList());
        if (req.method === 'POST') { const input = await body(req); return send(res, 201, await agent.hostScriptCreate(input.data || {})); }
        res.setHeader('Allow', 'GET, POST'); return send(res, 405, { message: 'Method not allowed' });
      }
      if (route === '/api/engine/host/scripts/exec') {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { message: 'Host script execution requires POST' }); }
        const input = await body(req);
        return streamScriptRun(res, await agent.hostScriptExec(input.data?.content, input.data?.env));
      }
      const storedScriptExec = route.match(/^\/api\/engine\/host\/scripts\/([^/]+)\/exec$/);
      if (storedScriptExec) {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { message: 'Host script execution requires POST' }); }
        const input = await body(req);
        return streamScriptRun(res, await agent.hostScriptRun(decodeURIComponent(storedScriptExec[1]), input.data?.env));
      }
      const storedScript = route.match(/^\/api\/engine\/host\/scripts\/([^/]+)$/);
      if (storedScript) {
        const id = decodeURIComponent(storedScript[1]);
        if (req.method === 'GET') return send(res, 200, await agent.hostScriptGet(id));
        if (req.method === 'PATCH') { const input = await body(req); return send(res, 200, await agent.hostScriptUpdate(id, input.data || {})); }
        if (req.method === 'DELETE') { await agent.hostScriptDelete(id); return send(res, 200, {}); }
        res.setHeader('Allow', 'GET, PATCH, DELETE'); return send(res, 405, { message: 'Method not allowed' });
      }
      if (route === '/api/engine/volumes/restore') {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { message: 'Volume restore requires POST' }); }
        const input = await body(req);
        if (!input.data || typeof input.data.name !== 'string' || typeof input.data.source_url !== 'string') return send(res, 400, { message: 'data.name and data.source_url are required' });
        let sourceUrl;
        try { sourceUrl = new URL(input.data.source_url, `http://${req.headers.host || 'localhost'}`).toString(); }
        catch { return send(res, 400, { message: 'source_url must be a valid HTTP or HTTPS URL' }); }
        const result = await agent.volumeRestore(input.data.name, sourceUrl, input.data.source_username, input.data.source_password);
        return send(res, 200, result);
      }
      return send(res, 404, { message: 'Not found' });
    } catch (error) { const status = error.statusCode || 502; send(res, status >= 400 && status < 600 ? status : 500, { message: error.message }); }
  });
  terminal = terminals(server, agent.docker, req => access.allowed(req));
  server.on('close', () => terminal.close());
  server.closeTerminals = () => terminal.close();
  return server;
}
