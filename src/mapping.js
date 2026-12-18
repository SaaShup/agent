import { isIP } from 'node:net';
const pairs = (obj, key = 'key') => Object.entries(obj || {}).map(([k, value]) => ({ [key]: k, value }));
const object = (list, key) => Object.fromEntries((Array.isArray(list) ? list : []).map(x => [x[key], x.value]));
export function networkSubnet(subnet) {
  if (subnet === undefined) return undefined;
  if (typeof subnet !== 'string') throw Object.assign(new Error('subnet must be a CIDR range, e.g. 172.30.0.0/16'), { statusCode: 400 });
  const parts = subnet.trim().split('/');
  const [address, prefix] = parts;
  const family = isIP(address);
  if (!family || parts.length !== 2 || !/^\d+$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)) {
    throw Object.assign(new Error('subnet must be a valid CIDR range, e.g. 172.30.0.0/16'), { statusCode: 400 });
  }
  return `${address}/${Number(prefix)}`;
}
export function resourceLimits(d = {}) {
  const limits = {};
  if (d?.memory_limit !== undefined) {
    if (!Number.isSafeInteger(d.memory_limit) || (d.memory_limit !== 0 && d.memory_limit < 6 * 1024 * 1024)) {
      throw Object.assign(new Error('memory_limit must be 0 (unlimited) or a safe integer of at least 6291456 bytes'), { statusCode: 400 });
    }
    limits.Memory = d.memory_limit;
  }
  if (d?.cpu_limit !== undefined) {
    const nanoCpus = Math.round(d.cpu_limit * 1e9);
    if (typeof d.cpu_limit !== 'number' || !Number.isSafeInteger(nanoCpus) || d.cpu_limit < 0 || (d.cpu_limit > 0 && nanoCpus === 0)) {
      throw Object.assign(new Error('cpu_limit must be 0 (unlimited) or a positive number of CPU cores representable in safe integer nanocpus'), { statusCode: 400 });
    }
    limits.NanoCpus = nanoCpus;
  }
  return limits;
}
// Docker's HealthConfig durations are nanoseconds; paashup/the agent's own create
// payload carries them in seconds (what a human types), so each direction converts.
function healthcheckSeconds(ns, fallback) {
  return ns ? Math.round(ns / 1e9) : fallback;
}
// Reported for sync: the configured healthcheck, or null when none is set (Docker omits
// `Config.Healthcheck`, or sets a `Test: ["NONE"]` override disabling an image's own).
function reportedHealthcheck(cfg) {
  const hc = cfg.Healthcheck;
  if (!hc?.Test?.length || hc.Test[0] === 'NONE') return null;
  return { test: hc.Test, interval: healthcheckSeconds(hc.Interval, 30), timeout: healthcheckSeconds(hc.Timeout, 30), retries: hc.Retries || 3, start_period: healthcheckSeconds(hc.StartPeriod, 0) };
}
// Docker keeps State.Health.Status frozen at its last value once the container stops
// (e.g. "unhealthy" from right before it exited) instead of clearing it — reporting that
// while stopped would read as "still failing its healthcheck", which a healthcheck that
// isn't even running can't be. `docker ps` hides the health suffix the same way once a
// container isn't running, so mirror that here.
function reportedHealthStatus(state) {
  return state.Running ? state.Health?.Status || 'none' : 'none';
}
// Applied on create/recreate: `d.healthcheck.test` is already Docker's own Test array
// shape (e.g. ["CMD-SHELL", "curl -f http://localhost/"]), from the paashup container form.
function healthcheckConfig(healthcheck) {
  if (!healthcheck?.test?.length) return undefined;
  const ns = (seconds, fallback) => Math.round((Number(seconds) || fallback) * 1e9);
  return { Test: healthcheck.test, Interval: ns(healthcheck.interval, 30), Timeout: ns(healthcheck.timeout, 30), Retries: Number(healthcheck.retries) || 3, StartPeriod: ns(healthcheck.start_period, 0) };
}
export function supplementaryGroups(groups) {
  if (groups === undefined) return undefined;
  if (!Array.isArray(groups) || groups.some(group => typeof group !== 'string' || !group.trim() || group.includes('\0'))) {
    throw Object.assign(new Error('group_add must be an array of non-empty group names or IDs'), { statusCode: 400 });
  }
  return groups.map(group => group.trim());
}
export function containerRecord(c, host, id) {
  const cfg = c.Config || {}, hc = c.HostConfig || {}, ns = c.NetworkSettings || {}, state = c.State || {};
  const bindings = hc.PortBindings || ns.Ports || {};
  return { id, host, name: c.Name?.replace(/^\//, ''), hostname: cfg.Hostname, exitCode: state.ExitCode, state: state.Status, operation: 'none', status: state.Status === 'running' ? `running ${Math.ceil((Date.now() - Date.parse(state.StartedAt)) / 86400000)}d` : 'na', restart_policy: hc.RestartPolicy?.Name || 'no', memory_limit: hc.Memory || 0, cpu_limit: (hc.NanoCpus || 0) / 1e9, image: { host, ImageID: c.Image }, healthcheck: reportedHealthcheck(cfg), health_status: reportedHealthStatus(state), ContainerID: c.Id, cap_add: hc.CapAdd?.map(x => x.replace(/^CAP_/, '')) ?? hc.CapAdd, group_add: hc.GroupAdd ?? [], cap_drop: hc.CapDrop?.map(x => x.replace(/^CAP_/, '')) ?? hc.CapDrop, extra_hosts: hc.ExtraHosts, pid_mode: hc.PidMode, network_settings: Object.keys(ns.Networks || {}).map(name => ({ network: { host, name } })), ports: Object.entries(bindings).map(([key, value]) => ({ public_port: hc.PortBindings ? value?.[0]?.HostPort || 0 : -1, private_port: key.split('/')[0], type: key.split('/')[1] })), env: (cfg.Env || []).map(x => { const i = x.indexOf('='); return { var_name: i < 0 ? x : x.slice(0, i), value: i < 0 ? '' : x.slice(i + 1) }; }), labels: pairs(cfg.Labels), devices: hc.Devices?.map(x => ({ container_path: x.PathInContainer, host_path: x.PathOnHost })), mounts: (c.Mounts || []).filter(x => x.Type === 'volume').map(x => ({ source: x.Destination, volume: { name: x.Name, host }, read_only: !x.RW })), binds: (c.Mounts || []).filter(x => x.Type === 'bind').map(x => ({ host_path: x.Source, container_path: x.Destination, read_only: !x.RW })), log_driver: hc.LogConfig?.Type, log_driver_options: pairs(hc.LogConfig?.Config, 'option_name'), cmd: cfg.Cmd, secOpt: hc.SecurityOpt, sysctls: pairs(hc.Sysctls) };
}
export function createOptions(d, full = false) {
  const base = { name: d.name, Image: full ? d.image?.ImageID || `${d.image?.name}:${d.image?.version || 'latest'}` : `${d.image?.name}:${d.image?.version || 'latest'}`, Hostname: d.hostname, HostConfig: { CapAdd: d.cap_add, CapDrop: d.cap_drop, GroupAdd: supplementaryGroups(d.group_add), ...resourceLimits(d) } };
  if (!full) return base;
  const ports = (d.ports || []).filter(x => x.public_port !== -1);
  return { ...base, Env: (d.env || []).map(x => `${x.var_name}=${x.value}`), Labels: object(d.labels, 'key'), Cmd: d.cmd, Healthcheck: healthcheckConfig(d.healthcheck), ExposedPorts: Object.fromEntries(ports.map(x => [`${x.private_port}/${x.type}`, {}])), NetworkingConfig: { EndpointsConfig: Object.fromEntries((d.network_settings || []).slice(0, 1).map(x => [x.network.name, { NetworkID: x.network.NetworkID }])) }, HostConfig: { ...base.HostConfig, PidMode: d.pid_mode, ExtraHosts: d.extra_hosts, SecurityOpt: d.secOpt, PortBindings: Object.fromEntries(ports.map(x => [`${x.private_port}/${x.type}`, [{ HostIp: '', HostPort: String(x.public_port) }]])), Devices: (d.devices || []).map(x => ({ PathInContainer: x.container_path, PathOnHost: x.host_path, CgroupPermissions: 'rwm' })), Mounts: [...(d.mounts || []).map(x => ({ Target: x.source, Type: 'volume', Source: x.volume.name, ReadOnly: x.read_only })), ...(d.binds || []).map(x => ({ Target: x.container_path, Type: 'bind', Source: x.host_path, ReadOnly: x.read_only, BindOptions: { CreateMountpoint: true } }))], RestartPolicy: { Name: d.restart_policy || 'no' }, NetworkMode: (d.network_settings || []).some(x => x.network.driver === 'host') ? 'host' : undefined, LogConfig: { Type: d.log_driver || 'json-file', Config: object(d.log_driver_options, 'option_name') }, Sysctls: object(d.sysctls, 'key') } };
}
export function imageRecord(image, host, registries = []) {
  const ref = image.RepoTags?.[0] || image.RepoDigests?.[0] || image.Id;
  const index = ref.lastIndexOf(':'); const tagged = image.RepoTags?.length;
  return { host, name: tagged ? ref.slice(0, index) : ref.split('@')[0], registry: { id: registries.find(r => r.images?.includes(ref))?.id }, version: tagged ? ref.slice(index + 1) : ref.includes('@') ? ref.split('@')[1] : '<none>', size: Math.round(image.Size / 1048576), ImageID: image.Id, Digest: image.RepoDigests?.[0]?.split('@')[1] ?? null };
}
