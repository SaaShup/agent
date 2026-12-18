import { Terminal } from '/vendor/xterm.js';
// Authorize style sheets created by trusted application modules, including
// terminal components that obtain the document through ownerDocument.
const styleNonce = document.querySelector('meta[name="style-nonce"]').content;
const createElement = document.createElement.bind(document);
document.createElement = (name, options) => {
  const element = createElement(name, options);
  if (name.toLowerCase() === 'style') element.nonce = styleNonce;
  return element;
};
const $ = selector => document.querySelector(selector);
const types = ['containers', 'images', 'networks', 'volumes', 'registries'];
const state = {}; const sockets = new Set(); const logStreams = new Set(); let noticeTimer;
function node(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }
async function api(path, method = 'GET', data) {
  const res = await fetch(path, { method, headers: data ? { 'Content-Type': 'application/json' } : {}, body: data ? JSON.stringify(data) : undefined });
  if (!res.ok) { let msg; try { msg = (await res.json()).message; } catch {} throw Error(msg || `HTTP ${res.status}`); }
  const text = await res.text(); try { return JSON.parse(text); } catch { return text; }
}
function error(e) { $('#error').textContent = e.message; $('#error').hidden = false; }
let latestVolumeBackup = '';
function notify(title, text = 'Operation ongoing. Waiting for the agent…') { clearTimeout(noticeTimer); $('#modalNotificationTitle').textContent = title; $('#modalNotificationContent').textContent = text; $('#modalNotification').hidden = false; }
function hideNotification() { clearTimeout(noticeTimer); $('#modalNotification').hidden = true; }
function dismiss(delay = 1200) { clearTimeout(noticeTimer); noticeTimer = setTimeout(hideNotification, delay); }
$('#close-notification').onclick = hideNotification;
$('#tls-certificate-panel').hidden = location.protocol !== 'https:';
$('#download-certificate').onclick = async event => {
  event.preventDefault();
  try {
    const certificate = await api('/api/tls/certificate');
    const url = URL.createObjectURL(new Blob([certificate], { type: 'application/x-pem-file' }));
    const link = node('a'); link.href = url; link.download = 'paashup-agent.crt';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) { error(e); }
};
const buttonStyles = {
  start: ['M8 5l11 7-11 7z', 'positive'], unpause: ['M8 5l11 7-11 7z', 'positive'],
  stop: ['M6 6h12v12H6z', 'warning'], pause: ['M8 5v14M16 5v14', 'warning'],
  kill: ['M5 5l14 14M19 5L5 19', 'danger'], remove: ['M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7', 'danger'],
  restart: ['M20 7v5h-5M20 12a8 8 0 1 0-2 6', 'accent'], recreate: ['M20 7v5h-5M20 12a8 8 0 1 0-2 6', 'accent'],
  refresh: ['M20 7v5h-5M20 12a8 8 0 1 0-2 6', 'neutral'],
  rename: ['M4 16l12-12 4 4L8 20H4zM13 7l4 4', 'accent'],
  inspect: ['M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14M15 15l6 6', 'neutral'],
  configuration: ['M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6', 'accent'],
  logs: ['M5 5h14M5 10h14M5 15h9M5 20h9', 'neutral'],
  stats: ['M5 20V10M12 20V4M19 20v-7', 'neutral'],
  exec: ['M4 6l6 6-6 6M13 18h7', 'neutral'], terminal: ['M4 6l6 6-6 6M13 18h7', 'neutral'],
  create: ['M12 4v16M4 12h16', 'positive'], pull: ['M12 3v12M7 10l5 5 5-5M4 17v4h16v-4', 'accent'],
  download: ['M12 3v12M7 10l5 5 5-5M4 17v4h16v-4', 'accent'],
  save: ['M5 3h12l4 4v14H3V3h2M7 3v6h10V3M7 21v-8h10v8', 'positive'],
  disconnect: ['M8 3v5M16 3v5M5 8h14v3a7 7 0 0 1-14 0V8M12 18v3', 'danger'],
  discover: ['M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14M15 15l6 6', 'accent'],
  submit: ['M5 12l4 4L19 6', 'positive'], cancel: ['M6 6l12 12M18 6L6 18', 'neutral'],
  run: ['M8 5l11 7-11 7z', 'positive'], open: ['M4 6l6 6-6 6M13 18h7', 'accent'],
  close: ['M6 6l12 12M18 6L6 18', 'neutral'],
  fullscreen: ['M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5', 'neutral'],
  prune: ['M4 7h16M8 7V4h8v3M6 7l1 14h10l1-14M10 11v6M14 11v6', 'danger'],
  backup: ['M5 3h14v18H5zM8 7h8M8 11h8M8 15h5', 'accent'],
  restore: ['M20 7v5h-5M20 12a8 8 0 1 0-2 6', 'positive'],
};
function decorateButton(e, text) {
  const key = text === 'Edit configuration' ? 'configuration' : text.toLowerCase().split(' ')[0];
  const style = buttonStyles[key]; if (!style) return;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false'); svg.classList.add('button-icon');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', style[0]); svg.append(path);
  e.prepend(svg); e.classList.add(`action-${style[1]}`);
}
function viewToolbar(view, closeView, name) {
  const toolbar = node('div', undefined, 'view-toolbar');
  const fullscreen = button('Fullscreen', async () => { if (document.fullscreenElement === view) await document.exitFullscreen(); else await view.requestFullscreen(); });
  fullscreen.lastChild.remove();
  fullscreen.setAttribute('aria-label', `Fullscreen ${name}`);
  fullscreen.title = `Fullscreen ${name}`;
  view.addEventListener('fullscreenchange', () => {
    const expanded = document.fullscreenElement === view;
    fullscreen.setAttribute('aria-label', `${expanded ? 'Exit fullscreen' : 'Fullscreen'} ${name}`);
    fullscreen.title = `${expanded ? 'Exit fullscreen' : 'Fullscreen'} ${name}`;
    fullscreen.setAttribute('aria-pressed', String(expanded));
  });
  const close = button(`Close ${name}`, closeView);
  close.lastChild.remove(); close.setAttribute('aria-label', `Close ${name}`); close.title = `Close ${name}`;
  toolbar.append(fullscreen, close); return toolbar;
}
function button(text, action, cls) { const e = node('button', text, cls); e.type = 'button'; decorateButton(e, text); e.addEventListener('click', () => Promise.resolve().then(action).catch(error)); return e; }
async function waitFor(test) { for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 500)); if (await test()) return; } throw Error('The operation did not finish within 15 seconds. Check the agent logs.'); }
function navigate() {
  const id = location.hash.slice(1) || 'info';
  if (id !== 'containers') { for (const controller of logStreams) controller.abort(); logStreams.clear(); }
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== id;
  for (const a of document.querySelectorAll('nav a')) { if (a.hash === `#${id}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  const descriptions = { info: 'A clear view of your host, workloads, and resources.', containers: 'Manage workloads and inspect their configuration, activity, and access.', images: 'Explore local images, their registries, and the workloads using them.', networks: 'Manage the connections between your workloads.', volumes: 'Keep track of persistent storage and the workloads using it.', registries: 'See where your images come from and what is available locally.', 'ssh-keys': 'Manage public keys authorized to access this host.', 'host-scripts': 'Run a script directly on the Docker host with the agent’s own privileges.', settings: 'Connect this host to your management platform.' };
  $('#page-description').textContent = descriptions[id];
  $('#page-title').textContent = id === 'info' ? 'Overview' : id === 'ssh-keys' ? 'Host SSH keys' : id === 'host-scripts' ? 'Host scripts' : id.charAt(0).toUpperCase() + id.slice(1);
  if (id === 'ssh-keys' && state.sshKeysEnabled) sshWork(loadSsh);
  if (id === 'settings') loadAccess().catch(error);
}
function details(data) { const pre = node('pre', JSON.stringify(data, null, 2)); pre.setAttribute('aria-label', 'Inspection details'); return pre; }
function isAgent(c) { return Boolean(state.agentContainerId && c.Id.startsWith(state.agentContainerId)); }
function configuration(c) {
  const config = c.Config || {}, host = c.HostConfig || {}, network = c.NetworkSettings || {};
  const view = node('div', undefined, 'container-configuration');
  view.append(node('h4', 'Container configuration'));
  const format = value => value === undefined || value === null || value === '' ? '—' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  const section = (title, entries, open = false) => {
    const group = node('details', undefined, 'config-group'); group.open = open;
    const list = node('dl');
    for (const [label, value] of entries) list.append(node('dt', label), node('dd', format(value)));
    group.append(node('summary', title), entries.length ? list : node('p', 'None configured'));
    view.append(group);
  };
  section('Runtime', [['Image', config.Image], ['Image ID', c.Image], ['Hostname', config.Hostname], ['Entrypoint', config.Entrypoint], ['Command', config.Cmd], ['User', config.User || 'Image default'], ['Working directory', config.WorkingDir], ['Restart policy', host.RestartPolicy?.Name || 'no'], ['Maximum restart attempts', host.RestartPolicy?.MaximumRetryCount]], true);
  section('Environment', (config.Env || []).map(entry => { const i = entry.indexOf('='); return i < 0 ? [entry, ''] : [entry.slice(0, i), entry.slice(i + 1)]; }));
  const ports = { ...config.ExposedPorts, ...host.PortBindings, ...network.Ports };
  section('Ports', Object.entries(ports).map(([port, bindings]) => [port, bindings?.length ? bindings.map(b => `${b.HostIp || '0.0.0.0'}:${b.HostPort}`).join(', ') : 'Not published']));
  section('Mounts', (c.Mounts || []).map(m => [m.Destination, `${m.Type}: ${m.Name || m.Source || '—'} → ${m.Destination} (${m.RW ? 'read/write' : 'read-only'})`]));
  section('Networks', [['Network mode', host.NetworkMode], ...Object.entries(network.Networks || {}).map(([name, n]) => [name, { address: n.IPAddress, ipv6: n.GlobalIPv6Address, gateway: n.Gateway, aliases: n.Aliases }])]);
  section('Labels', Object.entries(config.Labels || {}));
  section('Resources', [['Memory limit (bytes)', host.Memory || 'Unlimited'], ['Memory reservation (bytes)', host.MemoryReservation || 'None'], ['Memory and swap (bytes)', host.MemorySwap], ['CPUs', host.NanoCpus ? host.NanoCpus / 1e9 : 'No fixed limit'], ['CPU shares', host.CpuShares], ['CPU quota', host.CpuQuota], ['CPU period', host.CpuPeriod], ['CPU set', host.CpusetCpus], ['Process limit', host.PidsLimit]]);
  section('Security', [['Privileged', host.Privileged || false], ['Read-only root filesystem', host.ReadonlyRootfs || false], ['Supplementary groups', host.GroupAdd?.length ? host.GroupAdd.join(', ') : 'None'], ['Added capabilities', host.CapAdd], ['Dropped capabilities', host.CapDrop], ['Security options', host.SecurityOpt], ['Devices', host.Devices], ['PID mode', host.PidMode], ['Extra hosts', host.ExtraHosts], ['Sysctls', host.Sysctls]]);
  section('Logging', [['Driver', host.LogConfig?.Type || 'Default'], ...Object.entries(host.LogConfig?.Config || {})]);
  section('Health check', Object.entries(config.Healthcheck || {}));
  view.append(node('p', isAgent(c) ? 'You can edit and copy this configuration. Applying it requires a separate process.' : 'Edit supported settings in the recreation editor. Applying changes recreates the container.', 'config-hint'), button('Edit configuration', () => edit('containers', 'PUT', { ...pluginData(c), operation: 'recreate' })));
  return view;
}
async function operation(c, op) {
  notify(`Operation ${op}`);
  const data = { ContainerID: c.Id, name: c.Name.replace(/^\//, ''), operation: op, image: { name: c.Config.Image } };
  if (op === 'rename') { const name = prompt('New container name', data.name); if (!name) { dismiss(); return; } data.name = name; }
  await api('/api/engine/containers', 'PUT', { data });
  await waitFor(async () => { const list = await api('/api/containers'); const current = list.find(x => x.Id === c.Id); if (op === 'rename') return current?.Name === `/${data.name}`; return current?.State.Status === ({ start: 'running', restart: 'running', stop: 'exited', kill: 'exited', pause: 'paused', unpause: 'running' }[op]); });
  await refresh(); dismiss();
}
function containerCard(c) {
  const card = node('article', undefined, 'card'); card.dataset.name = c.Name;
  card.append(node('h3', c.Name.replace(/^\//, '')), node('p', c.Config.Image, 'meta'), node('span', c.State.Status, `badge ${c.State.Status}`));
  const health = c.State.Running ? c.State.Health?.Status : undefined;
  if (health) card.append(node('span', health, `badge health-${health}`));
  const actions = node('div', undefined, 'actions');
  for (const op of ['start','stop','restart','kill','pause','unpause','rename']) { const b = button(op, () => operation(c, op)); b.dataset.action = op; actions.append(b); }
  actions.append(button('Remove', async () => { if (!confirm(`Remove ${c.Name}?`)) return; notify('Delete container'); await api('/api/engine/containers', 'DELETE', { data: { ContainerID: c.Id, name: c.Name } }); await waitFor(async () => !(await api('/api/containers')).some(x => x.Id === c.Id)); await refresh(); dismiss(); }, 'danger'));
  if (!isAgent(c)) actions.append(button('Recreate', () => edit('containers', 'PUT', { ...pluginData(c), operation: 'recreate' })));
  card.append(actions);
  const tabs = node('div', undefined, 'tabs'), pane = node('div', undefined, 'pane');
  let logController;
  const stopLogs = () => { if (logController) { logController.abort(); logStreams.delete(logController); logController = undefined; } };
  const show = (...elements) => { pane.replaceChildren(...elements); };
  const tab = (label, action) => {
    const b = button(label, async () => { stopLogs(); for (const other of tabs.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === b)); await action(); });
    b.setAttribute('aria-pressed', 'false'); return b;
  };
  tabs.append(tab('Configuration', () => show(configuration(c))), tab('Inspect', () => show(details(c))), tab('Logs', () => {
    const pre = node('pre', ''); pre.setAttribute('aria-label', 'Container logs');
    const status = node('p', 'Connecting to logs…'); status.setAttribute('role', 'status');
    const controller = new AbortController(); logController = controller; logStreams.add(controller);
    const logView = node('div', undefined, 'log-view');
    const toolbar = viewToolbar(logView, () => { stopLogs(); show(); for (const b of tabs.querySelectorAll('button')) b.setAttribute('aria-pressed', 'false'); }, 'logs');
    const logContent = node('div', undefined, 'log-content'); logContent.append(toolbar, pre);
    logView.append(status, logContent); show(logView);
    (async () => {
      try {
        const response = await fetch(`/api/engine/containers/${encodeURIComponent(c.Id)}/logs/stream`, { signal: controller.signal });
        if (!response.ok) { let message; try { message = (await response.json()).message; } catch {} throw Error(message || `HTTP ${response.status}`); }
        status.textContent = 'Live logs';
        const reader = response.body.getReader(), decoder = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read();
          const text = decoder.decode(value, { stream: !done });
          const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
          pre.textContent = (pre.textContent + text).slice(-1024 * 1024);
          if (atBottom) pre.scrollTop = pre.scrollHeight;
          if (done) break;
        }
        status.textContent = 'Log stream ended';
      } catch (e) { if (!controller.signal.aborted) status.textContent = `Log stream failed: ${e.message}`; }
      finally { logStreams.delete(controller); }
    })();
  }), tab('Stats', async () => show(details(await api(`/api/engine/containers/${c.Id}/stats`)))));
  const execBtn = tab('Exec', () => {
    const input = node('input'); input.placeholder = 'echo hello'; input.setAttribute('aria-label', 'Command');
    const pre = node('pre', 'Command output');
    const run = button('Run command', async () => { const data = await api(`/api/engine/containers/${c.Id}/exec`, 'PUT', { cmd: ['/bin/sh', '-c', input.value] }); pre.textContent = data.stdout.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ''); });
    show(input, run, pre);
  }); execBtn.dataset.tab = 'exec';
  const termBtn = tab('Terminal', () => {
    const select = node('select'); select.setAttribute('aria-label', 'Shell'); for (const shell of ['/bin/sh','/bin/bash']) { const option = node('option', shell); option.value = shell; select.append(option); }
    const screen = node('div', '', 'terminal-screen'); screen.tabIndex = 0; screen.setAttribute('aria-label', 'Interactive terminal');
    const terminalView = node('div', undefined, 'terminal-view');
    let terminalSocket;
    const toolbar = viewToolbar(terminalView, () => { terminalSocket?.close(); show(); for (const b of tabs.querySelectorAll('button')) b.setAttribute('aria-pressed', 'false'); }, 'terminal');
    const open = button('Open terminal', async () => {
      const data = await api(`/api/engine/containers/${c.Id}/ws`, 'POST');
      const url = new URL(data.path, location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; url.searchParams.set('tty', 'true'); url.searchParams.append('command', select.value);
      const ws = new WebSocket(url); terminalSocket = ws; sockets.add(ws); ws.binaryType = 'arraybuffer'; open.disabled = true;
      screen.replaceChildren();
      const term = new Terminal({ cursorBlink: true, screenReaderMode: true, documentOverride: document, rows: 24, cols: 80, fontSize: 13, theme: { background: '#142b38', foreground: '#d5f1e8' } });
      term.open(screen); screen.onclick = () => term.focus();
      const send = (code, data = new Uint8Array()) => { if (ws.readyState === 1) ws.send(new Uint8Array([code, ...data])); };
      const resize = () => { const cols = Math.max(20, Math.floor((screen.clientWidth - 24) / 8)); const rows = document.fullscreenElement === terminalView ? Math.max(5, Math.floor((screen.clientHeight - 60) / 16)) : 24; term.resize(cols, rows); const size = new Uint8Array(4); const view = new DataView(size.buffer); view.setUint16(0, rows, true); view.setUint16(2, cols, true); send(50, size); };
      const observer = new ResizeObserver(resize); observer.observe(screen);
      term.onData(data => send(0, new TextEncoder().encode(data)));
      ws.onmessage = e => { const data = new Uint8Array(e.data); if ([1,2,202].includes(data[0])) term.write(data.slice(1)); if (data[0] === 100) { resize(); term.focus(); } };
      ws.onerror = () => error(Error('Terminal connection failed')); ws.onclose = () => { observer.disconnect(); sockets.delete(ws); open.disabled = false; term.writeln('\r\n[Session closed]'); };

    });
    terminalView.append(toolbar, screen);
    show(select, open, terminalView);
  }); termBtn.dataset.tab = 'terminal'; tabs.append(execBtn, termBtn); card.append(tabs, pane); return card;
}
function pluginData(c) { return { ContainerID: c.Id, name: c.Name.replace(/^\//, ''), image: { ImageID: c.Image }, hostname: c.Config.Hostname, env: (c.Config.Env || []).map(x => ({ var_name: x.split('=')[0], value: x.slice(x.indexOf('=') + 1) })), labels: Object.entries(c.Config.Labels || {}).map(([key,value]) => ({key,value})), cmd: c.Config.Cmd, cap_add: c.HostConfig.CapAdd, group_add: c.HostConfig.GroupAdd || [], cap_drop: c.HostConfig.CapDrop, restart_policy: c.HostConfig.RestartPolicy?.Name || 'no', memory_limit: c.HostConfig.Memory || 0, cpu_limit: (c.HostConfig.NanoCpus || 0) / 1e9, network_settings: Object.entries(c.NetworkSettings.Networks || {}).map(([name,n]) => ({network:{name,NetworkID:n.NetworkID}})), mounts: (c.Mounts || []).filter(x=>x.Type==='volume').map(x=>({source:x.Destination,volume:{name:x.Name},read_only:!x.RW})), binds: (c.Mounts || []).filter(x=>x.Type==='bind').map(x=>({host_path:x.Source,container_path:x.Destination,read_only:!x.RW})), ports: Object.entries(c.HostConfig.PortBindings || {}).map(([k,v])=>({private_port:k.split('/')[0],type:k.split('/')[1],public_port:Number(v?.[0]?.HostPort||0)})), log_driver:c.HostConfig.LogConfig?.Type, log_driver_options:Object.entries(c.HostConfig.LogConfig?.Config||{}).map(([option_name,value])=>({option_name,value})), sysctls:Object.entries(c.HostConfig.Sysctls||{}).map(([key,value])=>({key,value})), pid_mode:c.HostConfig.PidMode, secOpt:c.HostConfig.SecurityOpt, extra_hosts:c.HostConfig.ExtraHosts, devices:(c.HostConfig.Devices||[]).map(x=>({host_path:x.PathOnHost,container_path:x.PathInContainer})) }; }
function storageSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unavailable';
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
}
function resourceCard(type, r) {
  if (type === 'containers') return containerCard(r);
  const card = node('article', undefined, 'card'); const name = r.Name || r.name || r.RepoTags?.[0] || r.Id;
  card.append(node('h3', name), node('p', r.Driver || r.serveraddress || `${Math.round((r.Size || 0)/1048576)} MB`, 'meta'));
  if (type === 'networks' && r.IPAM?.Config?.[0]?.Subnet) card.append(node('p', `Subnet: ${r.IPAM.Config[0].Subnet}`, 'meta'));
  if (type === 'images') {
    const references = [...(r.RepoTags || []), ...(r.RepoDigests || [])].filter(ref => !ref.startsWith('<none>'));
    const registries = [...new Set(references.map(ref => {
      const host = ref.split('/')[0];
      return ref.includes('/') && /[.:]|localhost/.test(host) ? host : 'dockerhub';
    }))];
    card.append(node('p', `${registries.length > 1 ? 'Registries' : 'Registry'}: ${registries.join(', ') || 'Unknown'}`, 'meta image-registry'));
  }
  if (type === 'registries') {
    const images = r.images || [];
    const attached = node('div', undefined, 'resource-usage registry-images');
    const count = node('span', images.length, 'badge usage-count');
    count.setAttribute('aria-label', `${images.length} ${images.length === 1 ? 'image' : 'images'}`);
    attached.append(node('strong', 'Images'), count);
    if (images.length) {
      const list = node('ul');
      for (const image of images) list.append(node('li', image));
      attached.append(list);
    } else attached.append(node('p', 'No images'));
    card.append(attached);
  }
  if (type === 'images' || type === 'volumes') {
    const containers = (state.containers || []).filter(c => type === 'images'
      ? c.Image === r.Id
      : c.Mounts?.some(m => m.Type === 'volume' && m.Name === r.Name));
    const usedBy = node('div', undefined, 'resource-usage');
    const count = node('span', containers.length, 'badge usage-count');
    count.setAttribute('aria-label', `${containers.length} ${containers.length === 1 ? 'container' : 'containers'}`);
    usedBy.append(node('strong', 'Used by'), count);
    if (containers.length) {
      const list = node('ul');
      for (const c of containers) list.append(node('li', `${c.Name.replace(/^\//, '')} (${c.State.Status})`));
      usedBy.append(list);
    } else usedBy.append(node('p', 'No containers'));
    card.append(usedBy);
  }
  const actions = node('div', undefined, 'actions');
  actions.append(button('Inspect', () => { const pre = card.querySelector('pre'); if (pre) pre.remove(); else card.append(details(r)); }));
  if (type === 'volumes') {
    const used = Number.isFinite(r.usage_bytes) && r.usage_bytes >= 0 ? r.usage_bytes : r.UsageData?.Size;
    const unlimited = r.max_size === 0 || r.max_size === undefined && r.Driver === 'local' && (!r.Options || !Object.keys(r.Options).length);
    const size = r.max_size > 0 ? storageSize(r.max_size * 1048576) : unlimited ? 'Unlimited' : 'Not reported';
    const storage = node('dl', undefined, 'volume-storage');
    storage.append(node('dt', 'Used'), node('dd', storageSize(used), 'volume-used'), node('dt', 'Size'), node('dd', size, 'volume-size'));
    card.append(storage);
    if (r.max_size > 0 && Number.isFinite(used) && used >= 0) {
      const capacity = r.max_size * 1048576;
      const bar = node('progress'); bar.max = capacity; bar.value = Math.min(used, capacity); bar.setAttribute('aria-label', `Storage used for ${name}`);
      card.append(bar, node('p', `${(used / capacity * 100).toFixed(1)}% used`, 'meta'));
    }
    if (r.project_id && state.volumeQuotasAvailable) actions.append(button('Change limit', () => edit('volumes', 'PUT', { name: r.Name, driver: 'local', max_size: r.max_size })));
    actions.append(button('Browse files', () => openVolumeBrowser(r.Name)));
    actions.append(button('Backup', async () => {
      if (!confirm(`Create a one-hour backup of volume ${r.Name}? Running containers remain active; files changing during backup may produce an inconsistent archive.`)) return;
      notify('Creating volume backup');
      const result = await api('/api/engine/volumes/backup', 'POST', { data: { name: r.Name } });
      latestVolumeBackup = result.url;
      window.prompt('Backup ready for one hour. Copy the URL, or choose Restore on a destination volume.', result.url);
      dismiss();
    }));
    actions.append(button('Restore', () => openVolumeRestore(r.Name)));
  }
  if (type === 'images') actions.append(button('Pull', async () => { const index = name.lastIndexOf(':'); notify('Pulling image'); await api('/api/engine/images','POST',{data:{name:name.slice(0,index),version:name.slice(index+1),force:true}}); dismiss(); }));
  if (type !== 'registries') actions.append(button('Remove', async () => { if (!confirm(`Remove ${name}?`)) return; notify(type === 'images' ? 'Delete image' : `Delete ${type}`); await api(`/api/engine/${type}`, 'DELETE', { data: { name, ImageID: r.Id } }); await waitFor(async () => { const list = await api(`/api/${type}`); return !(list.Volumes || list).some(x => type === 'images' ? x.Id === r.Id : x.Name === name); }); await refresh(); dismiss(); }, 'danger'));
  card.append(actions); return card;
}
function formatUptime(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  const seconds = Math.floor(value), days = Math.floor(seconds / 86400);
  return `${days ? `${days}d ` : ''}${Math.floor(seconds / 3600) % 24}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}
function renderContainers() { for (const controller of logStreams) controller.abort(); logStreams.clear(); const filter = $('#container-search').value.toLowerCase(); $('#containers-list').replaceChildren(...(state.containers || []).filter(c => `${c.Name} ${c.Config.Image}`.toLowerCase().includes(filter)).map(containerCard)); }
async function refresh() {
  $('main').setAttribute('aria-busy', 'true'); $('#error').hidden = true;
  try {
    const info = await api('/info');
    state.volumeQuotasAvailable = info.volumeQuotas?.available === true;
    state.volumeCapacity = info.volumeQuotas?.capacity;
    $('#info-list').replaceChildren();
    $('#host-cpus').textContent = `CPUs: ${Number.isFinite(info.dockerInfo?.NCPU) && info.dockerInfo.NCPU > 0 ? info.dockerInfo.NCPU : '—'}`;
    $('#host-memory').textContent = `Memory: ${Number.isFinite(info.dockerInfo?.MemTotal) && info.dockerInfo.MemTotal > 0 ? storageSize(info.dockerInfo.MemTotal) : '—'}`;
    for (const [label,value] of Object.entries({ 'Agent Version': info.version, 'Volume quotas': info.volumeQuotas?.available ? 'Available — ext4 project quotas' : 'Unavailable', 'Engine API': info.docker?.ApiVersion, 'Engine Version': info.docker?.Version, 'Host': info.dockerInfo?.Name, 'Host type': info.hostType || 'unknown', 'Product name': info.productName, 'System uptime': formatUptime(info.uptime?.system), 'Agent uptime': formatUptime(info.uptime?.agent), 'Operating system': info.dockerInfo?.OperatingSystem, 'Architecture': info.docker?.Arch, 'Management URL': info.config?.netbox_url || 'Not connected' })) $('#info-list').append(node('dt',label),node('dd',value || '—'));
    state.agentContainerId = info.containerId;
    state.sshKeysEnabled = info.sshKeysEnabled;
    $('#ssh-reload').hidden = !state.sshKeysEnabled;
    if (!state.sshKeysEnabled) { $('#ssh_num').textContent = '0'; $('#ssh-status').textContent = 'Host SSH key management is disabled.'; $('#ssh-management').hidden = true; }
    else await sshWork(loadSsh);
    state.hostScriptsAvailable = info.hostScripts?.available === true;
    $('#host-scripts-status').textContent = info.hostScripts?.reason || (state.hostScriptsAvailable ? 'Host script execution is enabled.' : 'Host script execution is disabled.');
    $('#host-scripts-management').hidden = !state.hostScriptsAvailable;
    $('#host-scripts-output').hidden = !state.hostScriptsAvailable;
    if (state.hostScriptsAvailable) await hostScriptsWork(loadHostScripts);
    const results = await Promise.all([api('/system/usage'), ...types.map(t => api(`/api/${t}`))]); const usage = results[0];
    types.forEach((type, i) => { const data = results[i+1]; state[type] = data.Volumes || data; });
    types.forEach(type => { $(`#${type}_num`).textContent = state[type].length; $(`#${type}-count`).textContent = state[type].length; $(`#${type}-list`).replaceChildren(...state[type].map(r => resourceCard(type,r))); });
    renderContainers(); $('#connection').textContent = info.docker === 'error' ? 'Engine unavailable' : `Engine ${info.docker.Version} · Management ${info.configured === 'ok' ? 'connected' : 'not configured'}`;

    $('#summary').replaceChildren(...types.slice(0,4).map(t => { const box = node('article'); box.append(node('span', t.toUpperCase()),node('strong',state[t].length)); return box; }));
    const values = { Images: usage.images.size, Containers: usage.containers.size_rootfs, Volumes: usage.volumes, 'Build cache': usage.build_cache }; const total = Math.max(1,...Object.values(values));
    $('#system-usage-chart').replaceChildren();
    for (const [label,value] of Object.entries(values)) { const row = node('div',undefined,'usage-row'); const span = node('span', label); span.append(node('b',`${(value/1048576).toFixed(1)} MB`)); const bar = node('progress'); bar.max = total; bar.value = Math.max(0,value); bar.setAttribute('aria-label',label); row.append(span,bar); $('#system-usage-chart').append(row); }
  } catch(e) { error(e); } finally { $('main').setAttribute('aria-busy', 'false'); }
}
let editType, editMethod;
function edit(type, method = 'POST', data) {
  const self = type === 'containers' && method === 'PUT' && isAgent({ Id: data.ContainerID });
  $('#resource-form button[type=submit]').hidden = self;
  $('#copy-resource').hidden = !self;
  editType = type; editMethod = method; $('#resource-title').textContent = `${method === 'PUT' ? (type === 'volumes' ? 'Update' : 'Recreate') : type === 'images' ? 'Pull' : 'Create'} ${type}`;
  const templates = { containers: {name:'my-container',state:'none',memory_limit:0,cpu_limit:0,image:{name:'nginx',version:'alpine'},healthcheck:{test:['CMD-SHELL','curl -f http://localhost/ || exit 1'],interval:30,timeout:30,retries:3,start_period:0}}, images:{name:'nginx',version:'alpine',size:0,ImageID:null}, networks:{name:'my-network',driver:'bridge',subnet:'172.30.0.0/16',state:'creating'}, volumes:{name:'my-volume',driver:'local',max_size:0} };
  $('#volume-limit-label').hidden = type !== 'volumes';
  $('#volume-name-label').hidden = type !== 'volumes';
  $('#volume-type-label').hidden = type !== 'volumes';
  $('#volume-type').disabled = type !== 'volumes';
  $('#volume-type').value = data?.driver || 'local';
  $('#volume-name').disabled = type !== 'volumes';
  $('#volume-name').readOnly = method === 'PUT';
  $('#volume-name').value = data?.name || 'my-volume';
  $('#resource-data-label').hidden = type === 'volumes';
  $('#resource-data').disabled = type === 'volumes';
  $('#volume-limit').disabled = !state.volumeQuotasAvailable;
  $('#volume-limit option[data-custom]')?.remove();
  if (data?.max_size && ![1024, 5120, 10240].includes(data.max_size)) {
    const option = node('option', `${data.max_size} MiB`);
    option.value = String(data.max_size); option.dataset.custom = 'true'; $('#volume-limit').append(option);
  }
  const allocation = state.volumeCapacity?.volumes.find(v => v.name === data?.name);
  const maximum = state.volumeCapacity ? state.volumeCapacity.available_bytes + (allocation ? Math.max(allocation.limit_bytes, allocation.usage_bytes) : 0) : 0;
  for (const option of $('#volume-limit').options) option.disabled = Number(option.value) > 0 && (Number(option.value) * 1048576 > maximum || allocation && Number(option.value) * 1048576 < allocation.usage_bytes);
  $('#volume-limit').value = String(data?.max_size || 0);
  $('#resource-data').value = JSON.stringify(data || templates[type],null,2); $('#resource-hint').textContent = type === 'volumes' ? state.volumeQuotasAvailable ? `Available for this volume: ${storageSize(maximum)}. Limits include capacity already assigned to this volume. Unlimited volumes do not reserve space.` : 'Volume quotas are unavailable. Volumes can only be created with Unlimited storage.' : method === 'PUT' ? 'Review the configuration. Submitting recreates the container to apply changes.' : 'Review the resource configuration before submitting.'; if (self) $('#resource-hint').textContent = 'Edit and copy this configuration. The agent cannot apply it to its own container; a separate process must recreate it.'; $('#resource-dialog').showModal();
}
$('#copy-resource').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#resource-data').value); notify('Configuration copied'); } catch (e) { error(e); } });
for (const b of document.querySelectorAll('[data-create]')) b.addEventListener('click',()=>edit(b.dataset.create));
const pruneDescriptions = {
  containers: 'Delete all stopped containers matching the filters. Their writable layers will be lost; attached volumes are retained.',
  images: 'Delete dangling images that are not referenced by any container. Optionally include unused tagged images.',
  volumes: 'Delete unused anonymous volumes and their data. Optionally include unused named volumes.',
  networks: 'Delete unused custom networks. Built-in networks and networks attached to containers are retained.',
  'build-cache': 'Delete unused build cache on this engine. This does not prune separate remote builders.',
};
let pruneType, pruneBusy = false;
for (const b of document.querySelectorAll('[data-prune]')) b.addEventListener('click', () => {
  pruneType = b.dataset.prune;
  $('#prune-form').reset(); $('#prune-error').hidden = true;
  $('#prune-title').textContent = `Prune ${pruneType.replace('-', ' ')}`;
  $('#prune-description').textContent = pruneDescriptions[pruneType];
  $('#prune-all-label').hidden = !['images', 'volumes', 'build-cache'].includes(pruneType);
  $('#prune-all-text').textContent = ({ images: 'Include all unused images, including tagged images', volumes: 'Include unused named volumes and their data', 'build-cache': 'Include all types of unused build cache' })[pruneType] || '';
  $('#prune-until-label').hidden = pruneType === 'volumes';
  $('#prune-label-label').hidden = pruneType === 'build-cache';
  $('#prune-storage-label').hidden = pruneType !== 'build-cache';
  $('#prune-dialog').showModal();
});
$('#cancel-prune').onclick = () => $('#prune-dialog').close();
$('#prune-dialog').addEventListener('cancel', e => { if (pruneBusy) e.preventDefault(); });
$('#prune-form').onsubmit = async e => {
  e.preventDefault(); if (pruneBusy) return;
  const options = {}, filters = {};
  if (['images', 'volumes', 'build-cache'].includes(pruneType)) options.all = $('#prune-all').checked;
  if (pruneType !== 'volumes' && $('#prune-until').value.trim()) filters.until = [$('#prune-until').value.trim()];
  if (pruneType !== 'build-cache' && $('#prune-label').value.trim()) filters.label = [$('#prune-label').value.trim()];
  if (pruneType === 'build-cache' && $('#prune-storage').value !== '') options.keep_storage = Number($('#prune-storage').value);
  options.filters = filters;
  pruneBusy = true; $('#prune-error').hidden = true; $('#confirm-prune').disabled = true; $('#cancel-prune').disabled = true;
  try {
    const report = await api(`/api/engine/${pruneType}/prune`, 'POST', { data: options });
    $('#prune-dialog').close();
    const records = report[({ containers: 'ContainersDeleted', images: 'ImagesDeleted', volumes: 'VolumesDeleted', networks: 'NetworksDeleted', 'build-cache': 'CachesDeleted' })[pruneType]] || [];
    notify('Prune complete', `${records.length} deletion records · ${((report.SpaceReclaimed || 0) / 1048576).toFixed(1)} MB reclaimed`);
    dismiss(5000);
    await refresh();
  } catch (e) { $('#prune-error').textContent = e.message; $('#prune-error').hidden = false; }
  finally { pruneBusy = false; $('#confirm-prune').disabled = false; $('#cancel-prune').disabled = false; }
};
$('#cancel-resource').onclick = () => $('#resource-dialog').close();
$('#resource-form').onsubmit = async e => { e.preventDefault(); try { const data = editType === 'volumes' ? { name: $('#volume-name').value, driver: $('#volume-type').value, max_size: state.volumeQuotasAvailable ? Number($('#volume-limit').value) : 0 } : JSON.parse($('#resource-data').value); await api(`/api/engine/${editType}`,editMethod,{data}); $('#resource-dialog').close(); if (editType === 'volumes') { await refresh(); notify('Volume updated'); } else notify('Request accepted','The agent is processing the request. Refresh to check the result.'); dismiss(); } catch(e) { error(e); } };
function renderAccess(result) {
  state.accessCurrentIp = result.current_ip;
  $('#access-current-ip').textContent = `Your current IP: ${result.current_ip} · PaaShup registration IP: ${result.manager_ip || 'Not learned'}`;
  $('#ip-filtering').checked = result.enabled;
  $('#allowed-ips').value = result.allowed_ips.join('\n');
}
async function loadAccess() { renderAccess(await api('/admin/access-control')); }
$('#allow-current-ip').onclick = () => {
  const entries = $('#allowed-ips').value.split(/[\s,]+/).filter(Boolean);
  if (state.accessCurrentIp && !entries.includes(state.accessCurrentIp)) entries.push(state.accessCurrentIp);
  $('#allowed-ips').value = entries.join('\n');
};
$('#access-control-form').onsubmit = async event => {
  event.preventDefault(); $('#access-message').hidden = true;
  try {
    const result = await api('/admin/access-control', 'PUT', {
      enabled: $('#ip-filtering').checked,
      allowed_ips: $('#allowed-ips').value.split(/[\s,]+/).filter(Boolean),
    });
    renderAccess(result); $('#access-message').textContent = 'Access rules saved.'; $('#access-message').hidden = false;
  } catch (e) { $('#access-message').textContent = e.message; $('#access-message').hidden = false; }
};
$('#settings-form').onsubmit = async e => { e.preventDefault(); try { await api('/api/engine/endpoint?' + new URLSearchParams(new FormData(e.target))); notify('Connection saved'); dismiss(); } catch(e) { error(e); } };
$('#disconnect').onclick = async () => { try { if (confirm('Disconnect this agent from the management server?')) { await api('/api/engine/endpoint','DELETE'); await waitFor(async () => { const config = await api('/admin/config'); return !config.netbox_url && !config.netbox_token && !config.id; }); await loadAccess(); await refresh(); } } catch(e) { error(e); } };
$('#sync-registries').onclick = async () => { try { await api('/api/engine/registries'); notify('Registry discovery requested'); dismiss(); } catch(e) { error(e); } };
let sshRevision, sshBusy = false;
let hostScriptController, editingScriptId, hostScriptsBusy = false;
function sshFailure(e) { $('#ssh-error').textContent = e.message; $('#ssh-error').hidden = false; }
async function loadSsh() {
  let result;
  try { result = await api('/api/ssh-keys'); }
  catch (e) { $('#ssh_num').textContent = '—'; sshRevision = undefined; $('#ssh-management').hidden = true; $('#ssh-keys-list').replaceChildren(); $('#ssh-status').textContent = 'Unable to load host SSH keys.'; throw e; }
  sshRevision = result.revision; $('#ssh_num').textContent = result.keys.length; $('#ssh-management').hidden = false;
  $('#ssh-status').textContent = `Host account: ${result.account} · ${result.keys.length} public keys`;
  $('#ssh-keys-list').replaceChildren(...result.keys.map(key => {
    const card = node('article', undefined, 'card');
    card.append(node('h3', key.comment || 'Public key'), node('p', key.type), node('p', key.fingerprint, 'meta'));
    if (key.options) card.append(node('p', `Restrictions: ${key.options}`));
    card.append(button('Remove key', () => changeSsh('DELETE', { id: key.id }, `Remove SSH key ${key.fingerprint}?`), 'danger'));
    return card;
  }));
}
async function sshWork(work) {
  if (sshBusy) return;
  sshBusy = true; $('#ssh-error').hidden = true;
  for (const b of document.querySelectorAll('#ssh-keys button')) b.disabled = true;
  try { await work(); } catch (e) { sshFailure(e); }
  finally { sshBusy = false; for (const b of document.querySelectorAll('#ssh-keys button')) b.disabled = false; }
}
async function changeSsh(method, data, question) {
  if (!confirm(question)) return;
  await sshWork(async () => {
    const result = await api('/api/ssh-keys', method, { ...data, revision: sshRevision });
    $('#ssh-public-key').value = ''; await loadSsh();
    notify('SSH keys updated', `Backup saved: ${result.backup}`); dismiss();
  });
}
$('#ssh-add-form').onsubmit = e => { e.preventDefault(); changeSsh('POST', { publicKey: $('#ssh-public-key').value.trim() }, 'Authorize this public key for SSH access to the host account?'); };
$('#ssh-reload').onclick = () => sshWork(loadSsh);
$('#container-search').oninput = renderContainers;
for (const b of document.querySelectorAll('button')) decorateButton(b, b.textContent.trim());
window.addEventListener('hashchange',navigate); window.addEventListener('beforeunload',()=>{ for(const ws of sockets) ws.close(); for (const controller of logStreams) controller.abort(); }); navigate(); await refresh();
let browsingVolume = '', browseSequence = 0, currentFilePath = '';
function openVolumeBrowser(name) {
  browsingVolume = name;
  $('#volume-browser-title').textContent = `Files in ${name}`;
  $('#volume-browser-dialog').showModal();
  return browseVolume('');
}
async function downloadVolumeFile(path) {
  try {
    const res = await fetch(`/api/volumes/${encodeURIComponent(browsingVolume)}/file?path=${encodeURIComponent(path)}`);
    if (!res.ok) { let msg; try { msg = (await res.json()).message; } catch {} throw Error(msg || `HTTP ${res.status}`); }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = node('a'); link.href = url; link.download = path.split('/').pop();
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) { error(e); }
}
async function browseVolume(path) {
  const sequence = ++browseSequence, list = $('#volume-browser-list'), content = $('#volume-browser-content'), download = $('#volume-browser-download-current');
  $('#volume-browser-path').textContent = '/' + path;
  list.replaceChildren(node('p', 'Loading…')); content.hidden = true; download.hidden = true;
  try {
    const data = await api(`/api/volumes/${encodeURIComponent(browsingVolume)}/browse?path=${encodeURIComponent(path)}`);
    if (sequence !== browseSequence) return;
    list.replaceChildren();
    if (path) list.append(button('← Parent folder', () => browseVolume(path.split('/').slice(0, -1).join('/'))));
    if (data.type === 'file') { content.textContent = data.content; content.hidden = false; currentFilePath = path; download.hidden = false; return; }
    if (!data.entries.length) list.append(node('p', 'This folder is empty.'));
    for (const entry of data.entries) {
      const child = path ? `${path}/${entry.name}` : entry.name;
      if (entry.type === 'directory' || entry.type === 'file') {
        const row = node('div', undefined, 'volume-browser-row');
        row.append(button(`${entry.type === 'directory' ? '📁' : '📄'} ${entry.name}`, () => browseVolume(child), 'volume-browser-entry'));
        if (entry.type === 'file') row.append(button('Download', () => downloadVolumeFile(child), 'volume-browser-download'));
        list.append(row);
      } else list.append(node('p', `${entry.name} (${entry.type}; cannot be opened)`, 'meta'));
    }
    if (data.truncated) list.append(node('p', 'Showing the first 1,000 entries.', 'meta'));
  } catch (e) {
    if (sequence !== browseSequence) return;
    list.replaceChildren(node('p', e.message, 'volume-browser-error'));
    if (path) list.append(button('Download instead', () => downloadVolumeFile(path)));
  }
}
$('#volume-browser-download-current').onclick = () => downloadVolumeFile(currentFilePath);
$('#close-volume-browser').onclick = () => { browseSequence++; $('#volume-browser-dialog').close(); };
function openVolumeRestore(name) {
  $('#volume-restore-name').value = name;
  $('#volume-restore-url').value = latestVolumeBackup;
  $('#volume-restore-username').value = '';
  $('#volume-restore-password').value = '';
  $('#volume-restore-error').hidden = true;
  $('#volume-restore-dialog').showModal();
}
$('#cancel-volume-restore').onclick = () => $('#volume-restore-dialog').close();
$('#volume-restore-form').onsubmit = async e => {
  e.preventDefault(); $('#volume-restore-error').hidden = true;
  try {
    const data = {
      name: $('#volume-restore-name').value,
      source_url: $('#volume-restore-url').value,
      ...(($('#volume-restore-username').value || $('#volume-restore-password').value) ? {
        source_username: $('#volume-restore-username').value,
        source_password: $('#volume-restore-password').value,
      } : {}),
    };
    notify('Restoring volume');
    await api('/api/engine/volumes/restore', 'POST', { data });
    $('#volume-restore-dialog').close();
    await refresh();
    notify('Volume restored'); dismiss();
  } catch (e) { $('#volume-restore-error').textContent = e.message; $('#volume-restore-error').hidden = false; }
};
function hostScriptFailure(e) { $('#host-scripts-error').textContent = e.message; $('#host-scripts-error').hidden = false; }
async function hostScriptsWork(work) {
  if (hostScriptsBusy) return;
  hostScriptsBusy = true; $('#host-scripts-error').hidden = true;
  for (const b of document.querySelectorAll('#host-scripts-list button')) b.disabled = true;
  try { await work(); } catch (e) { hostScriptFailure(e); }
  finally { hostScriptsBusy = false; for (const b of document.querySelectorAll('#host-scripts-list button')) b.disabled = false; }
}
function syncHostScriptFormMode() {
  $('#host-scripts-save').textContent = editingScriptId ? 'Update script' : 'Save script';
  $('#host-scripts-new').hidden = !editingScriptId;
}
async function loadHostScriptForm(id) {
  const script = await api(`/api/engine/host/scripts/${encodeURIComponent(id)}`);
  editingScriptId = script.id;
  $('#host-scripts-name').value = script.name; $('#host-scripts-content').value = script.content;
  syncHostScriptFormMode();
}
function newHostScriptForm() {
  editingScriptId = undefined;
  $('#host-scripts-name').value = ''; $('#host-scripts-content').value = ''; $('#host-scripts-env').value = '';
  syncHostScriptFormMode();
}
async function loadHostScripts() {
  const scripts = await api('/api/engine/host/scripts');
  $('#host-scripts-list').replaceChildren(...scripts.map(script => {
    const card = node('article', undefined, 'card');
    card.append(node('h3', script.name), node('p', `Updated ${new Date(script.updated_at).toLocaleString()}`, 'meta'));
    const actions = node('div', undefined, 'actions');
    actions.append(
      button('Load', () => hostScriptsWork(() => loadHostScriptForm(script.id))),
      button('Run', () => hostScriptsWork(async () => {
        await runScriptStream(`/api/engine/host/scripts/${encodeURIComponent(script.id)}/exec`, { env: readHostScriptEnv() });
      })),
      button('Delete', () => hostScriptsWork(async () => {
        if (!confirm(`Delete the saved script "${script.name}"?`)) return;
        await api(`/api/engine/host/scripts/${encodeURIComponent(script.id)}`, 'DELETE');
        if (editingScriptId === script.id) newHostScriptForm();
        await loadHostScripts();
      }), 'danger'),
    );
    card.append(actions);
    return card;
  }));
}
async function runScriptStream(url, data) {
  const output = $('#host-scripts-output');
  output.textContent = '';
  const controller = new AbortController(); hostScriptController = controller;
  $('#host-scripts-run').disabled = true; $('#host-scripts-stop').disabled = false;
  try {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data }), signal: controller.signal });
    if (!response.ok) { let message; try { message = (await response.json()).message; } catch {} throw Error(message || `HTTP ${response.status}`); }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (!line) continue;
        const chunk = JSON.parse(line);
        output.textContent += 'exitCode' in chunk ? `\n[exit code ${chunk.exitCode}]\n` : chunk.data;
      }
      if (done) break;
    }
  } catch (e) { if (!controller.signal.aborted) hostScriptFailure(e); }
  finally { if (hostScriptController === controller) hostScriptController = undefined; $('#host-scripts-run').disabled = !state.hostScriptsAvailable; $('#host-scripts-stop').disabled = true; }
}
$('#host-scripts-stop').onclick = () => hostScriptController?.abort();
$('#host-scripts-new').onclick = newHostScriptForm;
$('#host-scripts-save').onclick = () => hostScriptsWork(async () => {
  const name = $('#host-scripts-name').value.trim();
  if (!name) throw Error('A name is required to save a script.');
  const data = { name, content: $('#host-scripts-content').value };
  const script = editingScriptId ? await api(`/api/engine/host/scripts/${encodeURIComponent(editingScriptId)}`, 'PATCH', { data }) : await api('/api/engine/host/scripts', 'POST', { data });
  editingScriptId = script.id;
  syncHostScriptFormMode();
  await loadHostScripts();
  notify('Script saved'); dismiss();
});
function readHostScriptEnv() {
  const raw = $('#host-scripts-env').value.trim();
  if (!raw) return undefined;
  try { return JSON.parse(raw); }
  catch { throw Error('Environment variables must be valid JSON.'); }
}
$('#host-scripts-form').onsubmit = async event => {
  event.preventDefault();
  $('#host-scripts-error').hidden = true;
  let env;
  try { env = readHostScriptEnv(); }
  catch (e) { hostScriptFailure(e); return; }
  await runScriptStream('/api/engine/host/scripts/exec', { content: $('#host-scripts-content').value, env });
};
