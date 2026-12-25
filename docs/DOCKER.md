# Run the worker on a Linux home server

Use one worker per data volume. The default service exposes authenticated
health checks only. Mock mode adds jobs and transfers with synthetic bytes.
Live downloads are disabled.

## Build and start

Run these Bash commands at the repository root with a local Docker Engine
and Compose v2. The build uses Node 24 Debian slim and the pnpm version
pinned in `package.json`. It needs registry access for the base image and npm
dependencies. The server needs no host Node installation.

```bash
docker build -t deemix-worker:local .
read -rs -p 'Worker token: ' WORKER_TOKEN && echo
export WORKER_TOKEN
docker compose up --no-build --pull never --wait --wait-timeout 60
docker compose ps
```

Use a long random token from a password manager. See the
[worker settings](../README.md#run-the-worker) for the accepted format.
Keep the same shell and project directory for the following commands.
Compose needs the token whenever it reads the configuration, including for
`stop`. Keep it out of build arguments, source control, shell history and
logs. Docker operators can read the runtime environment with `docker inspect`
or see the value in rendered `docker compose config` output. Use
`docker compose config --quiet` for validation.

The container runs as `node` (UID/GID 1000). At startup it selects the single
non-loopback IPv4 address on the Compose bridge. Use the supplied network
configuration. Host networking or multiple interfaces can expose the service
or prevent startup. The worker still rejects wildcard addresses.

| Compose variable | Default | Effect |
| --- | --- | --- |
| `WORKER_TOKEN` | Required | Shared bearer credential for health, jobs and files |
| `WORKER_HOST_PORT` | `6595` | Host loopback port, for example `export WORKER_HOST_PORT=7654` before startup |
| `WORKER_MOCK_JOBS` | `false` | Only `true` enables synthetic jobs |
| `WORKER_MAX_TRANSFERS` | `3` | Positive integer limiting parallel file responses |
| `WORKER_FILE_TTL_SECONDS` | `86400` | Positive integer giving terminal job retention in seconds |
| `WORKER_IMAGE` | `deemix-worker:local` | Local image tag to start |

Compose fixes `WORKER_PORT=6595` inside the container and mounts the
project's `worker-data` volume at `WORKER_DATA_DIR=/data`. After changing
settings, repeat `docker compose up` with the flags above to recreate the
container. A simple restart retains the old configuration.

## Check health and try a job

```bash
server="http://127.0.0.1:${WORKER_HOST_PORT:-6595}"
printf 'Authorization: Bearer %s\n' "$WORKER_TOKEN" |
  curl --fail --silent --show-error --header @- "$server/health"
echo
```

Expect HTTP 200 and `{"status":"ok"}`. A missing or incorrect token returns
401. The built-in Docker health check also authenticates. For startup
failures, check `docker compose logs worker`, the token format, host port,
network and volume permissions.

Enable mock jobs explicitly.

```bash
export WORKER_MOCK_JOBS=true
docker compose up --no-build --pull never --wait --wait-timeout 60
```

On the same host, run the [remote CLI](../apps/cli/README.md) from a checkout
with Node 24 and pnpm. Use an empty output directory.

```bash
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@deemix-worker/cli
output=$(mktemp -d)
DEEMIX_WORKER_TOKEN="$WORKER_TOKEN" node apps/cli/bin/deemix-worker.js download \
  --server "$server" --output "$output" --bitrate flac \
  https://www.deezer.com/playlist/123456
ls -l "$output"
```

Expect progress, two verified 512 KiB files and deletion of the finished job.
To resume an interrupted transfer, use the same output path and job ID with
[`resume`](../apps/cli/README.md#resume-or-cancel). To disable job routes,
`unset WORKER_MOCK_JOBS` and repeat the startup command.

## Stop, back up and update

```bash
docker compose stop
# Restart with the same settings and volume
docker compose up --no-build --pull never --wait --wait-timeout 60
```

Stop sends SIGTERM. `docker compose down` also removes the container and
network. The volume survives both operations. **Avoid `down --volumes`**
and volume pruning. Changing the project name or directory can select a
different volume. Keep the same Compose project across updates.

Use trusted local storage with Unix permissions, stable file identities
and SQLite locking. Never scale the worker or share its volume with another
writer. Protect backups as private data. They contain playlist URLs, job
metadata and file contents. Save the token separately.

Before an update, use the stopped worker container to copy the entire
volume, including SQLite journals and payloads, to a private archive. Run
this block before `docker compose down`. If the container is already gone,
confirm the original project and volume, then recreate the stopped container
with `docker compose create --no-build --pull never worker`.

```bash
(
  set -eu
  docker compose stop worker
  container=$(docker compose ps -aq worker)
  if [[ -z $container || $(docker inspect -f '{{.State.Running}}' "$container") != false ]]; then
    echo 'Expected one stopped worker container.' >&2
    exit 1
  fi
  backup=$(mktemp "$HOME/worker-backup.XXXXXXXX")
  trap 'echo "Backup failed. Keep the original volume." >&2; rm -- "$backup"' EXIT
  docker cp "$container:/data/." - > "$backup"
  test -s "$backup"
  tar -tvf "$backup"
  trap - EXIT
  printf 'Backup saved to %s\n' "$backup"
)
```

**Only proceed after the block prints the backup path and you confirm the
listing contains the expected data.** Look for `deemix-worker/jobs.sqlite`
and any retained job files. A volume used only for health checks may be
empty. On failure, keep the worker stopped and resolve the error first.

Keep the previous image tag. With the updated source in the same checkout,
build a new tag and start it with the same settings. Keep the new tag in
your environment for future commands.

```bash
export WORKER_IMAGE="deemix-worker:$(git rev-parse --short HEAD)"
docker build -t "$WORKER_IMAGE" . &&
  docker compose up --no-build --pull never --wait --wait-timeout 60
```

Repeat the health check. For rollback, stop the worker and select the
previous tag with `WORKER_IMAGE`. Only reuse the original volume if the older
version supports that store. Otherwise keep it intact and use a separate
project and fresh volume. The worker checks filesystem identities recorded
in SQLite. Restoring the archive can change those identities even when the
bytes match. A job can remain visible while file requests return 404 or
cleanup fails. Keep the original volume for resumable transfers. Rollback
cannot recover removed bytes. See
[restart recovery](../README.md#keep-jobs-across-restarts).

Queued jobs resume in order. Interrupted running jobs fail with published
files still available. Unacknowledged terminal jobs expire after 24 hours by
default, including downtime. Lowering the TTL can shorten existing retention.
Up to 100 jobs are retained. If storage or cleanup fails, stop other writers,
check free space and confirm UID 1000 owns and can write `/data` and its
private `deemix-worker` directory. Back up before repair. Avoid recursively
changing permissions or replacing files under a running worker.

## Provider credentials and rollback

Default Compose needs only the worker bearer. It forwards neither provider
setting and mounts no provider credential. The [mode matrix](../README.md#job-mode-selection)
also applies to the image. An override requesting provider jobs will fail
startup in this build. Leave the default configuration unchanged.

Only after a separate [activation review](PROVIDER-SECURITY.md#activation-checks),
a dedicated test project would disable mock jobs, set `WORKER_DEEMIX_JOBS=true`
and pass `WORKER_DEEZER_ARL_FILE` as an absolute container path. Mount a
private directory read-only outside `/data` and the build context. Mounting a
single file can pin the old inode during rotation. Check UID 1000 owns the
file with mode 0400 or 0600, and validate the mount from the non-root
container. Use a separate quota-limited volume per account and environment.
The provider store is `/data/deemix-worker-provider/jobs.sqlite`. Keep
credentials out of image layers, environment values, Compose files and
volume backups. Follow the [rotation and emergency procedure](PROVIDER-SECURITY.md#worker-authentication).

For rollback stop the service, revoke any exposed session upstream and
remove the override and mount. Isolate the provider volume. Restore the
previous hardened image and the original mock or health-only project.
Recheck authenticated health and job route behavior before returning it to use.
Never copy, rename or merge the two stores.

## Offline provider rehearsal

Use a disposable Linux host with local Docker, Node 24, UID 1000 and
at least 1 GiB spare memory for the tmpfs trial. Tested with Node 24.22.0,
pnpm 11.23.0, Docker Engine 26.1.5 and Compose 2.26.1. Use an unprivileged
account and a private temporary directory outside the repository. From the
repository root with no worker or account settings, run

```bash
node docker/rehearse.mjs
```

The command builds the release image, then starts a unique project with
no external network or published ports. Build downloads require registry
access. The test harness is mounted separately from the image. It generates
a synthetic cookie and bearer, mounts a private directory read-only, replaces
the file by rename and confirms each value inside the container. The root is
read-only. Scratch space is limited to 16 MiB. Core dumps, debug tracing and
telemetry are disabled. The test inspects the image archive and installed
production dependencies, checks startup refusal and scans the backup.

Expect two passing quota and credential checks, a stopped trial and verified
authenticated mock rollback. The drill fills an 8 MiB equivalent filesystem
to exhaustion. A 1 GiB tmpfs holds data across worker process restarts while
the container remains running. A 450 MiB orphan forces admission refusal,
then removal restores service. SQLite integrity is checked after each run.
The script takes a private archive of the closed store before starting an
emergency job, forcibly stops the active container, verifies shutdown,
removes the synthetic credential mount and starts a separate mock store.
It deletes the disposable archive, volumes and generated image at exit.
The tmpfs contents disappear on final unmount. Never use this storage for a
durable trial or mount real credentials in the rehearsal.

If interrupted, identify the unique `offline-` project in `docker compose ls`.
Stop its containers immediately, verify no surviving processes or open
connections and keep any remaining private data isolated. Inspect the
project labels before removing only its containers, volumes and temporary
directory. For any suspected real exposure, preserve evidence privately,
revoke upstream sessions, rotate the bearer and follow the rollback steps
above. Confirm the old provider flags and mount are absent before restart.

## Network access

Docker publishes plain HTTP on host `127.0.0.1` by default. Keep the bridge
private and restrict host ingress with a firewall. For access from another
device, explicitly expose a TLS reverse proxy on a trusted private interface
and forward to the host loopback port. Keep the worker off the public
internet. Use the proxy's HTTPS origin in the CLI.

Forward `Authorization` without logging it. Disable buffering for server-sent
events, allow long-lived streams and forward `Last-Event-ID` on reconnects.
Pass through `Range`, `Content-Range`, `Content-Length` and 206 responses.
Avoid caching or transforming file bytes. Clients behind the same proxy
share the worker's 60 requests per minute per direct client IP.

## Offline integration drill

Use the same disposable host and clean environment as the offline rehearsal,
with a local Docker Engine and a private temporary directory outside this
checkout. Allow at least 576 MiB free there, plus build space. Use no real
worker settings, credentials, playlists or volumes. From the repository root run

```bash
node --test docker/integration/*.test.mjs
node docker/integration/run.mjs
```

Expect passing scope and interruption tests, a live-blocked notice and passing first, second,
revoked and rollback stages. The harness builds the release image and mounts
the test scripts separately. Builds may use registries. Each trial container
uses a read-only root, a read-only directory of generated credentials, no
external network or published ports and a loopback-only test client. A fresh
two-minute window covers all three synthetic provider stages. Each checks
the earlier of the wall-clock expiry and the original host monotonic deadline.
Use only local Linux Docker containers sharing the host monotonic clock.
The fixed account and two-track inventory exist only in the fixture.

The first container exits with a retained result, an active child and queued
work. The host scans a private backup and atomically replaces the synthetic
credential. The next container reopens the same disposable bind mount,
checks recovery and cancellation, reconnects SSE, interrupts HTTP reads and
resumes by range, checks positional headers, sizes and SHA-256, acknowledges
files and verifies cleanup. The final provider container rejects a simulated
revocation without replay. The peer supplies inert bytes directly to the
worker IPC and storage path. SDK and engine coverage comes separately from
the [offline worker tests](PROVIDER-SECURITY.md#offline-verification).

The host checks for known private values in captured output and stored files.
The container checks logs, events, scratch and transfers. After success,
failure or timeout the harness attempts container removal, credential removal
and authenticated mock rollback on separate storage. Success removes the
temporary tree. On failure keep the private `offline-integration-*` directory
isolated. Check for residual containers, mounts and images locally before
disposing of the exact failed run. Never publish its raw files or diagnostics.

During a drill, SIGINT, SIGTERM, SIGHUP and output errors stop further
trial operations. Keep both output streams open. A disconnected consumer
may only be detected on a later write. Wait for cleanup and the rollback
result. If output is lost, check the exit status and inspect resources locally.
SIGKILL, host loss and Docker
failures can prevent cleanup. Before restarting, keep the store isolated.
Inspect the local engine for containers with the `offline.operation` label.
Match each to this run by its exact temporary bind source and generated
image tag. Stop and remove only those confirmed containers by full ID.
Verify no child remains or mount is in use before removing synthetic
credentials, the isolated data and the generated image tag. If the drill
was interrupted before rollback, repeat it with a fresh temporary directory
to verify mock health and provider refusal. Never reuse the interrupted store.

The store reports filesystem capacity only. The bind mount here did not
report 1 GiB. Even an exact capacity reading cannot establish a dedicated
durable quota. Keep the [activation checks](PROVIDER-SECURITY.md#activation-checks)
blocked until independent evidence is available.
