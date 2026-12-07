const escape = value => String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
export async function metrics(agent) {
  let containers = [], up = 1;
  try { containers = await agent.docker.listContainers({ all: true }); } catch { up = 0; }
  let output = '';
  for (const state of ['running', 'exited', 'stopped']) {
    const name = `agent_container_${state}`;
    output += `# HELP ${name} Show if a container is ${state === 'running' ? 'running' : 'exited'}\n# TYPE ${name} gauge\n`;
    for (const c of containers.filter(c => c.State === state)) {
      // Exit code is stable once a container has stopped, unlike elapsed time, so it's safe to
      // label without growing the series; strip the "... ago" suffix that would otherwise do that.
      const health = /\((healthy|unhealthy|health: starting)\)/.exec(c.Status || '');
      const status = state === 'exited' ? (/^Exited \(\d+\)/.exec(c.Status || '')?.[0] ?? c.State) : c.State + (health ? ` ${health[0]}` : '');
      output += `${name}{name="${escape(c.Names?.[0] || '')}", state="${escape(c.State)}", status="${escape(status)}"} 1\n`;
    }
    output += '\n';
  }
  let volumes = [];
  try { volumes = (await agent.volumeManager.list()).Volumes || []; } catch { /* Docker unreachable; container metrics already report `up` */ }
  output += '# HELP agent_volume_usage_bytes Disk space used by a Docker volume\n# TYPE agent_volume_usage_bytes gauge\n';
  for (const v of volumes) {
    const usage = v.usage_bytes ?? v.UsageData?.Size;
    if (typeof usage === 'number' && usage >= 0) output += `agent_volume_usage_bytes{name="${escape(v.Name)}"} ${usage}\n`;
  }
  output += '\n# HELP agent_volume_limit_bytes Configured quota limit for a Docker volume (0 means unlimited)\n# TYPE agent_volume_limit_bytes gauge\n';
  for (const v of volumes) if (typeof v.max_size === 'number') output += `agent_volume_limit_bytes{name="${escape(v.Name)}"} ${v.max_size * 1048576}\n`;
  output += '\n';
  return output + `# HELP agent_docker_daemon Show if the connection to the daemon is working\n# TYPE agent_docker_daemon gauge\nagent_docker_daemon{socket="/var/run/docker.socket"} ${up}\n\n# HELP agent_netbox_error_response Show the netbox error response counter\n# TYPE agent_netbox_error_response counter\nagent_netbox_error_response{} ${agent.netbox.errors}\n`;
}
