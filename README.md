# Agent

[![version](https://img.shields.io/github/v/tag/SaaShup/agent?label=version)](https://github.com/SaaShup/agent/tags)
[![node](https://img.shields.io/badge/node-24--alpine-6cc24a)](Dockerfile)
[![license](https://img.shields.io/github/license/SaaShup/agent)](LICENSE)
[![last commit](https://img.shields.io/github/last-commit/SaaShup/agent)](https://github.com/SaaShup/agent/commits/main)
[![repo size](https://img.shields.io/github/repo-size/SaaShup/agent)](https://github.com/SaaShup/agent)
[![top language](https://img.shields.io/github/languages/top/SaaShup/agent)](https://github.com/SaaShup/agent)
[![Tests](https://img.shields.io/github/actions/workflow/status/SaaShup/agent/pr_ci.yml?label=Tests&logo=github)](https://github.com/SaaShup/agent/actions/workflows/pr_ci.yml)
[![coverage](https://img.shields.io/badge/coverage-100%25-brightgreen)](package.json)
[![image](https://img.shields.io/badge/image-ghcr.io%2Fsaashup%2Fagent-2496ed?logo=docker&logoColor=white)](https://github.com/SaaShup/agent/pkgs/container/agent)

Manage a VM's host and it's Docker Engine from [Paashup](https://github.com/SaaShup/paashup) or the [NetBox Docker plugin](https://github.com/SaaShup/netbox-docker-plugin), with a local dashboard and API.

![Paashup connects to the Agent inside a VM. The agent controls the local Docker Engine through its Unix socket and sends inventory, events, and journals back to Paashup.](docs/images/paashup-agent-architecture.svg)

## User quick start

Requires Docker Engine and Docker Compose on the VM. From this checkout:

```sh
export DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)
docker compose up -d --build
```

Open **http://localhost:1880** and sign in with `admin` / `saashup`.

Before exposing the agent, set `API_USERNAME`, `API_PASSWORD`, and `HEALTHCHECK_PASSWORD` (the plaintext API password), then recreate the container. Docker socket access grants control of the host; restrict access and enable HTTPS. Set `HTTP_SECURE=true` and `HTTP_SECURE_IP` to the agent's public IP for native HTTPS on port 1880 with an automatically generated, persistent local CA and HTTPS server certificate. See [HTTPS configuration and PaaShup certificate trust](docs/CONFIGURATION.md#native-https-on-port-1880).

Use **Agent settings** to connect to Paashup/NetBox, or register the endpoint from the plugin. The dashboard also works standalone. Registry lists stay synchronized with local images. Manage trusted IPv4/IPv6 addresses and CIDR ranges in **Agent settings → IP access control**; see [allowlist setup and recovery](docs/CONFIGURATION.md#ip-access-control).

Container `group_add` accepts an array of supplementary group names or numeric IDs as strings, for example `["989", "video"]`. Container sync reports the current groups. On recreation, omitting `group_add` preserves the existing groups; an empty array removes them.

Container creation and recreation accept optional `memory_limit` (bytes) and `cpu_limit` (CPU cores, including fractions). Both default to unlimited when omitted or set to `0`. See [resource limits and API examples](docs/OPERATIONS.md#container-memory-and-cpu-limits).

The agent stores configuration in the persistent `/data` volume. Follow logs or stop it with:

```sh
docker compose logs -f
docker compose down
```

For named volumes with 1, 5, or 10 GiB limits (or unlimited), follow the [ext4 project quota setup guide](docs/VOLUME-QUOTAS.md).

For optional host SSH key management, follow the [SSH setup guide](docs/HOST-SSH-KEYS.md).

To run a script directly on the Docker host (not in a container) with the agent's own privileges, streaming its output back, follow the [host script execution guide](docs/HOST-SCRIPTS.md).

The build commands select which host features to enable:

| Command | Features |
| --- | --- |
| `npm run build` | HTTPS on port 1880, SSH key management, volume quotas and host script execution (standard build) |
| `npm run build:light` | Basic agent |
| `npm run build:ssh` | Basic agent and SSH key management |
| `npm run build:quota` | Basic agent and volume quotas |
| `npm run build:host-scripts` | Basic agent and host script execution |
| `npm run build:all` | SSH key management, volume quotas and host script execution; uses the configured `HTTP_SECURE` value |

For the standard build, configure the SSH file and host quota prerequisites; see the
[combined setup](docs/VOLUME-QUOTAS.md#enable-ssh-key-management-and-quotas-together).

## Developer quick start

Requires Node.js 24 or newer and access to a Docker Engine.

```sh
npm ci
DATAPATH=./data npm start
```

The dashboard runs at **http://localhost:1880**. Open **http://localhost:1880/doc** for interactive API documentation.

```sh
npm run test:unit      # unit, integration, and security tests
npm run codeql:install # one-time local CodeQL installation
npm test              # also runs CodeQL, Docker compatibility, and browser tests
```

The full suite requires Docker Compose, privileged containers, and registry network access. See [development and testing](docs/DEVELOPMENT.md) for individual suites and test setup.

## Guides

- [Configuration and Paashup/NetBox connection](docs/CONFIGURATION.md)
- [API and dashboard operations](docs/OPERATIONS.md)
- [Pruning](docs/PRUNING.md)
- [Monitoring](docs/MONITORING.md)
- [Host SSH key management](docs/HOST-SSH-KEYS.md)
- [Development and testing](docs/DEVELOPMENT.md)
- [Migration from 1.x](docs/MIGRATION.md)
