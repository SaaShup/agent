# API and operations

The service preserves `/info`, `/system/usage`, `/metrics`, `/api/{containers,images,networks,volumes,registries}`, `/api/engine/:type`, container exec/logs/stats/WebSocket setup, `/doc`, `/openapi`, and `/`. See the local API reference or [OpenAPI JSON](../public/openapi.json).

Resource reads return live Docker data. Containers return complete inspect records; volumes return `{Volumes, Warnings}`. Engine routes acknowledge with HTTP 202 and process asynchronously. The response echoes the write body (reads acknowledge with `{}`). Poll the live resource route for the result; an acknowledgment alone does not prove Docker or NetBox accepted an operation. Failures are logged and journaled to NetBox when configured.

Container operations: start, stop, restart, kill, pause, unpause, rename, update restart policy (`none`), and recreate. Recreation maps the plugin's image, hostname, environment, labels, command, capabilities, PID mode, security options, devices, mounts/binds, network attachments, ports, restart policy, logging, sysctls and optional memory/CPU limits. Failed replacement creation/start restores the original name and running state.

## Container memory and CPU limits

Both `POST /api/engine/containers` (create) and `PUT /api/engine/containers` with `operation: "recreate"` accept these optional fields inside `data`:

| Field | Unit | Default | Accepted values |
| --- | --- | --- | --- |
| `memory_limit` | Bytes | `0` (unlimited) | `0`, or an integer of at least 6291456 (6 MiB), up to JavaScript's maximum safe integer |
| `cpu_limit` | CPU cores | `0` (unlimited) | `0`, or a positive number; fractions such as `0.5` and `1.5` are supported |

Either limit can be supplied independently. Omitted fields keep the previous unlimited behavior, including during recreation; send the desired limits when recreating a limited container. Set a field to `0` to remove its limit. Values must be JSON numbers, not strings such as `"512m"` or `"1.5"`; `null` and negative values are rejected. CPU cores map to Docker `NanoCpus` by multiplying by one billion and rounding to a safe integer; a positive value must round to at least one nanocpu. Docker additionally validates limits against the daemon's CPU capacity and resource-controller support.

For example, create a container limited to 512 MiB and 1.5 CPU cores:

```sh
curl -u admin:saashup http://localhost:1880/api/engine/containers \
  -H 'Content-Type: application/json' \
  -d '{"data":{"name":"limited-app","state":"none","image":{"name":"nginx","version":"alpine"},"memory_limit":536870912,"cpu_limit":1.5}}'
```

To change an existing container's limits, send its complete desired recreation configuration with `PUT`, including `ContainerID`, `name`, `image`, `operation: "recreate"`, and the limit fields. Use the dashboard's **Configuration → Edit configuration** editor to start from its current supported settings. The creation template exposes both fields with `0` defaults. Inventory synchronization and operation callbacks report current limits using these same field names; the editor carries them forward when recreating. `operation: "none"` continues to update only restart policy and optional name; it does not apply resource limits.

Invalid limit values return HTTP 400 before work is queued or the original container is stopped. Valid requests return the usual HTTP 202 acknowledgment; daemon failures are logged/journaled asynchronously, and failed recreation restores the original container and its limits. Live inspect responses expose the effective settings under `HostConfig.Memory` and `HostConfig.NanoCpus`.

Docker events reconnect automatically. External container lifecycle events update the matching NetBox container by host and name. Lifecycle events triggered during an agent operation are gated; pause/unpause events remain synchronized. The startup check reports the agent version and requests a host refresh after an upgrade. Endpoint refresh deletes supplied resource IDs and repopulates inventory. Empty ID lists require no DELETE. For Paasbox, which purges inventory before notifying the agent, an HTTP 405 from a bulk DELETE does not prevent inventory import. Other deletion failures still stop refresh.

Settings saves (`operation: none`) still apply the restart policy and optional rename. Settings saves and explicit renames write their journals without PATCHing the container back to the manager, matching the legacy flow. This prevents callback webhooks from starting a journal loop and preserves configuration staged for recreation. Docker events send one PATCH containing runtime state to the container detail endpoint.

The terminal keeps the existing `/ws/engine/containers/:id/exec` route and byte-code protocol. Request its path with `POST /api/engine/containers/:id/ws` first. The synchronous HTTP exec route retains its historical `text/plain` JSON envelope. With `DISABLE_EXEC` set it returns a 200 exec-options echo without executing; disabled WebSocket setup returns 403. Both setup and upgrade require API credentials, and browser upgrades must be same-origin. The dashboard supports shell selection, keyboard input, paste, terminal resize, output and session closure. External clients can use `src/exec-client.js` or the existing protocol with authenticated upgrades.

## Volume backup and restore

PaasHup can create a one-hour Docker volume archive and have another agent fetch and restore it.

### Create a backup

```http
POST /api/engine/volumes/backup
Authorization: Basic ...
Content-Type: application/json

{"data":{"name":"source-volume"}}
```

The response contains an absolute `url` to the archive, its `backup_id`, and its `created_at` timestamp in ISO 8601 UTC format. The archive expires one hour after creation. Attached containers remain running. Files modified during backup may produce an inconsistent archive; stop or quiesce the application first if it needs a consistent backup.

### Download a backup

```http
GET /api/volumes/backups/{backup_id}/download
Authorization: Basic ...
```

The response is `application/gzip` containing a tar archive. It fails with HTTP 410 after one hour.

### Restore a backup

```http
POST /api/engine/volumes/restore
Authorization: Basic ...
Content-Type: application/json

{
  "data": {
    "name": "destination-volume",
    "source_url": "https://source-agent.example:1880/api/volumes/backups/uuid/download",
    "source_username": "agent",
    "source_password": "secret"
  }
}
```

The destination agent fetches the archive and restores it. The destination volume must already exist and be empty, and no attached container may be running. A missing destination returns HTTP 404. Source credentials are sent as HTTP Basic authentication and are not stored.

## Dashboard

The Overview shows resource totals, host details, and disk allocation. The agent's container card has no Recreate control. If a manager requests recreation of the agent's own container, the agent accepts the request and stops itself instead, just as for a stop request. The configuration editor allows editing and copying its configuration, which must be applied by a separate process. Other containers can still be recreated.

At `/doc`,Swagger UI provides **Try it out** and **Execute** for sending requests to the agent, editing parameters/JSON bodies, and inspecting response status, headers and body. It uses the current dashboard authentication; **Authorize** can supply API credentials for all endpoints, including `/admin/config`. Authorizations are not persisted. The OpenAPI definition and UI assets are served locally, with external validation disabled.

See [pruning](PRUNING.md), [monitoring](MONITORING.md), and [configuration](CONFIGURATION.md) for detailed guides. Return to the [quick start](../README.md).

In the agent UI, select **Backup** on the source volume, then **Restore** on an empty destination volume. The most recent backup URL is prefilled. Enter the source agent Basic credentials for the download, including when both volumes are on the same agent. The destination agent must be able to reach that URL.

### Browse volume files

Select **Browse files** on a volume to navigate folders and preview text files up to 1 MiB. The browser mounts the volume read-only and does not follow symbolic links. The authenticated API is `GET /api/volumes/{name}/browse?path=relative/path`; an empty path lists the volume root. Directories display up to 1,000 entries.

Any file, including ones too large or binary to preview, can be downloaded as-is via **Download** or `GET /api/volumes/{name}/file?path=relative/path`. It streams to a temporary file on disk rather than buffering in memory, up to 5 GiB by default; set `VOLUME_DOWNLOAD_LIMIT_GIB` to change that limit.

The container terminal has a **Fullscreen** control; use **Exit fullscreen** or Escape to return.
