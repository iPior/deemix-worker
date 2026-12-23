# deemix-worker

A remote Deemix worker and command-line client. Run the authenticated worker
on a home server and use the client to submit a playlist, watch progress and
receive verified files on your device.

Use the [Docker guide](docs/DOCKER.md) for a single Linux home server. It
covers the local image build, authenticated checks, persistent volume,
synthetic CLI transfer, backups and updates. For native setup, see
[Run the worker](#run-the-worker).

## Current packages

- `deezer-sdk`: Deezer API and session integration.
- `deemix`: Downloading, decryption, metadata, and file organization.
- `@deemix-worker/cli`: [Remote client](#run-the-remote-cli) with the `deemix-worker` command.
- `deemix-cli`: [Original local client](packages/local-cli/README.md) with the `deemix` command.
- `@deemix-worker/protocol`: [Version 1 schemas and types](docs/PROTOCOL.md) for jobs, files, errors and events.
- `@deemix-worker/worker`: [Fastify worker](#run-the-worker) with authenticated health checks and opt-in simulated jobs.

The worker transfers synthetic files in mock mode. Live downloads are disabled.
Use only content you are authorized to access.

See [`docs/PROJECT.md`](docs/PROJECT.md) for the agreed architecture, protocol,
security requirements, and implementation sequence.

## Development

This repository requires Node.js 24 and uses pnpm workspaces with Turborepo.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run ci
```

View the original local CLI's options from this repository.

```bash
pnpm --filter deemix-cli start --help
```

### Offline integration tests

`pnpm run ci` includes four scenarios that run the built CLI against a mock
worker on loopback. Each uses a temporary SQLite store, output directory and
generated token. The tests need no account or running service.

From the root, run the suite or select one scenario by name. Both commands
build the CLI and worker first. Use `--force` to bypass cached test results.

```bash
pnpm exec turbo run test --filter=@deemix-worker/integration --force
pnpm exec turbo run test --filter=@deemix-worker/integration --force -- -t "reconnects"
```

The other filters are `authenticates`, `rejects corruption` and `cancels`.

### Docker smoke test

With Docker Engine and Compose v2 on Linux, run the same check as the
parallel `docker-smoke` PR job after installing dependencies.

```bash
pnpm exec turbo run build --filter=@deemix-worker/cli
node docker/smoke.mjs
```

It builds a unique local image, checks auth and synthetic progress, recreates
the worker, resumes the job with the CLI and verifies both fixtures. It removes
its temporary project, volume, image tag and output directory on exit.
`pnpm run ci` remains independent of Docker.

## Run the remote CLI

Follow [Run the worker](#run-the-worker) and enable the [mock jobs](#try-a-simulated-job).
Then use a second Bash shell at the repository root. Enter the same token at
the hidden prompt.

```bash
pnpm exec turbo run build --filter=@deemix-worker/cli
pnpm --filter @deemix-worker/cli start --help
read -rs -p 'Worker token: ' DEEMIX_WORKER_TOKEN && echo
export DEEMIX_WORKER_TOKEN
scratch=$(mktemp -d)
pnpm --filter @deemix-worker/cli start download \
  --server http://127.0.0.1:6595 --output "$scratch" --bitrate flac \
  https://www.deezer.com/playlist/123456
ls -l "$scratch"
```

The client prints a job ID and saves `track-1.bin` and `track-2.bin` (512 KiB
each). Use an absolute output path with pnpm because the script runs in
`apps/cli`. Ctrl+C detaches the client and keeps the job running. See the
[command reference](apps/cli/README.md) for resume, cancellation, exit codes,
network security and recovery. Live downloads remain disabled.

## Run the worker

After installation, build the worker and its dependencies from the
repository root. In Bash, enter a long random token at the hidden prompt.
Keep the token private and out of shell history.

```bash
pnpm exec turbo run build --filter=@deemix-worker/worker
read -rs -p 'Worker token: ' WORKER_TOKEN && echo
export WORKER_TOKEN
pnpm --filter @deemix-worker/worker start
```

| Variable | Default | Accepted values |
| --- | --- | --- |
| `WORKER_TOKEN` | Required | Bearer token using letters A-Z or a-z, digits, `-._~+/` and optional trailing `=` padding. No whitespace. |
| `WORKER_HOST` | `127.0.0.1` | A specific IPv4 or IPv6 interface address. Wildcard addresses are rejected. |
| `WORKER_PORT` | `6595` | Decimal port from 1 through 65535. |
| `WORKER_MOCK_JOBS` | Disabled | Only the exact string `true` enables simulated jobs and file routes. |
| `WORKER_DEEMIX_JOBS` | `false` | Only `true` and `false` are accepted. This build refuses provider jobs at startup. |
| `WORKER_DEEZER_ARL_FILE` | Unset | Reserved worker-side path. Never supply a real credential to this build. |
| `WORKER_DATA_DIR` | Unset (ephemeral) | Set a trusted, writable local directory to [retain mock jobs](#keep-jobs-across-restarts). |
| `WORKER_MAX_TRANSFERS` | `3` | Positive integer limiting concurrent file responses across jobs. |
| `WORKER_FILE_TTL_SECONDS` | `86400` | Positive integer in seconds from the terminal event until expiry. |

### Job mode selection

| Mock flag | Deemix flag | Result in this build |
| --- | --- | --- |
| Anything except `true` | Unset or `false` | Authenticated health only |
| `true` | Unset or `false` | Authenticated mock jobs |
| Anything except `true` | `true` | Startup fails even with a valid-looking file |
| `true` | `true` | Startup fails because the modes conflict |
| Any | Anything else | Startup fails because the provider flag is malformed |

A path alone does nothing. Neither health nor mock mode reads it. No CLI or
runtime setting can open the provider gate. Keep the worker bearer separate.
See [provider authentication](docs/PROVIDER-SECURITY.md#worker-authentication)
for the offline tests, rotation, expiry and outstanding activation checks.
Phase 11A includes a [disposable Docker rehearsal](docs/DOCKER.md#offline-provider-rehearsal).
All tests use local fixtures. Phase 11B requires separate approval after review
and merge. Do not provision real credentials for this build.

The worker serves plain HTTP. Keep it on loopback or explicitly choose an
address on a trusted private network. For TLS, put a reverse proxy in front
of the loopback listener. The worker counts 60 requests per minute per
direct client IP, including failed authentication. Clients behind one proxy
share that quota because forwarded IP headers are ignored. The request body
limit is 16 KiB. Health checks take no body.

In another Bash shell, enter the same token and check the default listener.

```bash
read -rs -p 'Worker token: ' WORKER_TOKEN && echo
printf 'Authorization: Bearer %s\n' "$WORKER_TOKEN" | curl --fail --silent --show-error --header @- http://127.0.0.1:6595/health
```

Expect HTTP 200 and `{"status":"ok"}`. Missing or incorrect credentials
return 401. Stop with Ctrl+C or SIGTERM. Health-only mode leaves
job storage untouched. Run the offline worker tests
after building with `pnpm --filter @deemix-worker/worker test`.

### Try a simulated job

The default service exposes only health checks. To test [job control and
event streaming](docs/PROTOCOL.md#jobs), stop the worker and restart it in
the shell where you exported the token.

```bash
WORKER_MOCK_JOBS=true pnpm --filter @deemix-worker/worker start
```

Startup logs a mock-mode warning. Each job produces two deterministic
512 KiB binary fixtures in about two seconds without account access or a
network lookup. In the health-check shell, reuse the token to submit and watch a job.

```bash
worker_request() {
  printf 'Authorization: Bearer %s\n' "$WORKER_TOKEN" | curl --fail --silent --show-error --header @- "$@"
}
jobs=http://127.0.0.1:6595/v1/jobs
job=$(worker_request --json '{"url":"https://deezer.com/playlist/1","bitrate":"320"}' "$jobs" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).jobId')
worker_request --no-buffer "$jobs/$job/events"
worker_request "$jobs/$job"
echo
```

Expect `jobQueued`, `jobStarted`, four progress events, two `fileReady` events
and `jobFinished`, then a `completed` snapshot. To cancel, submit again and run
`worker_request -X POST "$jobs/$job/cancel"` before it finishes.
Restart without `WORKER_MOCK_JOBS` to disable the job routes.

### Resume and verify a transfer

In the same shell, fetch the [manifest](docs/PROTOCOL.md#files), download
each file in two requests, verify its size and SHA-256 and acknowledge it.
The example uses temporary local files and deletes the job after verification.

```bash
(
  set -euo pipefail
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  worker_request "$jobs/$job/files" > "$scratch/manifest"
  node -e '
    const manifest = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    for (const file of manifest.files) console.log(file.fileId, file.size, file.sha256)
  ' < "$scratch/manifest" > "$scratch/files"
  while read -r id size sha; do
    url="$jobs/$job/files/$id"
    worker_request --range 0-1023 "$url" > "$scratch/$id.part"
    worker_request --range 1024- "$url" >> "$scratch/$id.part"
    node -e '
      const [path, size, sha] = process.argv.slice(1)
      const bytes = require("node:fs").readFileSync(path)
      const actual = require("node:crypto").createHash("sha256").update(bytes).digest("hex")
      if (bytes.length !== Number(size) || actual !== sha) process.exit(1)
      console.log("Verified", bytes.length, actual)
    ' "$scratch/$id.part" "$size" "$sha"
    mv "$scratch/$id.part" "$scratch/$id"
    worker_request -X POST "$url/ack"
    echo
  done < "$scratch/files"
  worker_request -X DELETE "$jobs/$job"
)
```

Once a job ends and all files are acknowledged, the worker removes its payload
when the last transfer closes. Unacknowledged terminal jobs expire after 24
hours by default. Without `WORKER_DATA_DIR`, jobs live only in memory and
shutdown or a crash can leave files in temporary `deemix-worker-*`
directories. These and older releases' directories are never imported or
swept. After stopping the worker, recover any needed files and remove only
confirmed orphan directories.

### Keep jobs across restarts

For durable mock jobs, stop the worker and run the following in the shell
where you exported the token. Keep the same absolute path on each restart.

```bash
export WORKER_DATA_DIR="$HOME/.local/share/deemix"
WORKER_MOCK_JOBS=true pnpm --filter @deemix-worker/worker start
```

The worker creates a private `deemix-worker/` subdirectory containing
`jobs.sqlite`, SQLite journal data and job directories. Use one worker on a
trusted local filesystem with Unix permissions, stable file identities
and SQLite locking. Keep other programs out of that directory. Protect the
database and backups as they include playlist URLs, filenames and job
history. The worker token comes from the environment on every start.

Queued jobs start in order after a restart. A job interrupted while running
fails once with `INTERNAL_ERROR`. Its published files remain available.
Use [CLI resume](apps/cli/README.md#resume-or-cancel) with the same job ID
and output directory to collect them. Submit a new job to run it again.
The 100-job limit and terminal expiry still apply, including time offline.
Reducing `WORKER_FILE_TTL_SECONDS` on restart also shortens existing jobs'
retention. Increasing it applies to jobs that end after the change.
Expired jobs disappear from the API even when removal is blocked. The
worker leaves unknown or replaced files alone and retries cleanup. These
records still occupy capacity. If cleanup stalls, stop the worker, check
permissions and move any unrelated content out of its job directories
before restarting.

If startup fails, stop other workers and check storage access, permissions
and available space. Preserve the whole directory, including any journal,
before repair or rollback. The worker refuses incompatible or damaged
stores. If a write prevents starting or finishing a job, the queue pauses
and streams close. Once writes recover, queued jobs can still be cancelled
before restarting. Restart to resume the remaining queue.
For rollback, run the older binary with separate storage. Older versions
cannot read retained jobs, and rollback cannot restore removed bytes.
Keep the original files in place for a later upgrade. Copies can have
different filesystem identities and fail transfer checks.

## Upstream

This project is derived from [bambanah/deemix](https://github.com/bambanah/deemix),
which revived the original Deemix project created by RemixDev. To review
upstream fixes in a fresh clone, add the remote once with
`git remote add upstream https://github.com/bambanah/deemix.git`.

## License

Licensed under the GNU General Public License v3.0. See `LICENSE.txt`.
