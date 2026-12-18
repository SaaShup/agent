# Host-level script execution

The agent can run a script with its own privileges directly on the Docker
host, rather than inside a container, and stream its output back as it runs.

## Why not SSH

The host already has `host-ssh.js` to manage `authorized_keys`, so a caller
could in principle SSH in and run a script. That path depends on whichever
account the deployed key belongs to, and that account's privileges on a given
host are not guaranteed. The agent's own process, by contrast, has a
guaranteed, known level of access by construction: it is granted root and the
host's mount namespace explicitly, for exactly this purpose, the same way it
is already granted the Docker socket.

## How it works

This reuses the mechanism `QuotaTools` already uses for ext4 project quotas
(see [VOLUME-QUOTAS.md](VOLUME-QUOTAS.md)): `nsenter` into the host's PID 1
mount namespace and root. The script is written to a temporary file, made
executable, and run directly (not via `sh <file>`), so the kernel reads its
own shebang line and picks whatever interpreter it asks for (`sh`, `bash`,
`python3`...). A script with no shebang of its own gets `#!/bin/sh`
prepended, so plain scripts keep working as before:

- Agent runs unisolated (`HOST_EXEC_ROOT=/`, the default): the script runs
  directly with the agent's own privileges.
- Agent runs isolated (`HOST_EXEC_ROOT=/proc/1/root`): the script is written
  under the host's `/tmp` (reached through `/proc/1/root`) and run as
  `nsenter --target 1 --mount --root=/proc/1/root --wd=/ -- <path>`, so it
  sees the host's real filesystem, not the agent container's. Whichever
  interpreter the shebang names must be installed on that host, or the run
  fails with an executable-not-found error.

Host script execution is disabled unless `HOST_EXEC_ROOT` is set. `GET /info`
reports its availability under `hostScripts`, the same way `volumeQuotas`
reports quota availability.

The only content check performed is a best-effort rejection of scripts that
plainly wipe the root filesystem (`rm ... --no-preserve-root ... /`). This is
a guard against an obvious mistake, not a security boundary: it is trivially
bypassed (a variable, a different tool, `base64 -d`...) by anyone who can
already call this endpoint. The only real protection is restricting who can
reach it at all, via the existing Basic Auth and access control.

## Enable it

From the checkout:

```sh
npm run build:host-scripts
```

The equivalent Compose command is:

```sh
docker compose -f docker-compose.yml -f docker-compose.host-scripts.yml up -d --build
```

This override runs the agent itself as root, privileged, with the host PID
namespace, exactly like the quota override; it can be combined with
`docker-compose.quotas.yml` (both set their own environment variable, and
Compose merges them) if a deployment needs both capabilities. This grants the
agent host administration privileges; restrict its API credentials and
network access accordingly, as for quotas.

For an agent running directly on the host, set `HOST_EXEC_ROOT=/`: the script
then runs directly, without `nsenter`.

## Two ways to run a script

There are two independent routes, kept on purpose rather than one replacing
the other, because they serve different needs:

- **Ad hoc**: `POST /api/engine/host/scripts/exec` runs a script that is
  never stored anywhere. It exists only as the request body, runs once, and
  is gone — nothing is written under DATAPATH, and the temporary file used to
  exec it on the host is removed as soon as the run ends. This is for
  one-off work: trying out a command, debugging, running something you will
  never need again. Forcing a save before every run would add friction for
  no benefit here.
- **Saved scripts** (the CRUD below): a script is stored under DATAPATH and
  can be run again by id, any number of times, without retyping or
  re-pasting it. This is for anything run more than once: recurring
  maintenance, runbooks, procedures an on-call engineer reaches for by name.

### Ad hoc run

```
POST /api/engine/host/scripts/exec
{"data": {"content": "#!/bin/sh\nset -e\necho hello from $(hostname)\n", "env": {"RELEASE": "2026.1"}}}
```

`data.env` keys must be valid environment variable names; values must be
strings. The response is newline-delimited JSON streamed as the script runs:
one line per chunk of stdout or stderr, and a final line with the exit code
(`-1` if the script was killed by a signal rather than exiting normally).
Closing the connection kills the script, including any process it forked
(e.g. `sleep`, or a command it ran in the background): the spawned process is
the leader of its own process group, and closing the connection signals that
whole group, not just the top-level interpreter.

### Saved scripts

A script can be saved under DATAPATH (one JSON file per script, mode
`0600`) and run again by id later:

```
GET    /api/engine/host/scripts            list saved scripts (no content)
POST   /api/engine/host/scripts            {"data": {"name": "...", "content": "..."}}
GET    /api/engine/host/scripts/{id}       fetch one script, with its content
PATCH  /api/engine/host/scripts/{id}       {"data": {"name": "...", "content": "..."}}  (either field optional)
DELETE /api/engine/host/scripts/{id}
POST   /api/engine/host/scripts/{id}/exec  {"data": {"env": {...}}}  (same streaming response as the ad hoc run)
```

`name` and `content` go through the same validation as an ad hoc run (content
non-empty, not a plain root-wipe). The web UI's "Host scripts" tab lists
saved scripts with Load/Run/Delete actions, alongside the ad hoc form.
