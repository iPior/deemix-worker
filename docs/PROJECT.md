# Deemix Worker Project Context

## Goal

Build a private home-server download worker with a small CLI client. A user on
any device on the local network submits a Deezer playlist URL, watches live
progress, and receives the completed audio files on the device running the CLI.

The destination path is always local to the CLI device. The server must not try
to interpret or write to that path.

This example uses a TLS reverse proxy.

```bash
deemix-worker download \
  --server https://media-server \
  --output "D:\Music" \
  --bitrate flac \
  "https://www.deezer.com/playlist/123456"
```

## Current State

This repository was created from
[`bambanah/deemix`](https://github.com/bambanah/deemix). The upstream Git
history is retained. See the [README](../README.md#upstream) for local remote
setup. Commit `9546ef9` removed the Web UI,
Electron GUI, and their deployment and release configuration.

The current workspaces are:

- `packages/deezer-sdk`: Deezer API, gateway API, session, and account access.
- `packages/deemix`: Link resolution, downloading, decryption, metadata,
  tagging, settings, and Spotify conversion.
- `apps/cli`: [Remote client](../apps/cli/README.md) with resumable verified transfers.
- `packages/local-cli`: The upstream local CLI, `deemix`.
- `packages/protocol`: [Version 1 contracts](PROTOCOL.md) shared by the worker and remote CLI.
- `apps/worker`: [Fastify service](../README.md#run-the-worker) with authenticated health checks
  and opt-in mock jobs with a FIFO queue, cancellation, status, SSE replay
  and resumable file transfers. A configured data directory enables
  [restart recovery](../README.md#keep-jobs-across-restarts).

The remote client uses only Commander, the protocol and Node APIs.
The [mode matrix](../README.md#job-mode-selection) describes the shipped
worker. Provider mode fails before listener startup and queue recovery.
Only offline tests supply a provider program. Each dequeued provider job authenticates
in its own process with a fresh SDK session and runs the existing adapter.
The [provider security review](PROVIDER-SECURITY.md#worker-authentication)
covers provisioning, rotation, expiry, revocation and the evidence required
before an isolated live test. Mock mode writes only synthetic bytes.

Run `pnpm run ci` with Node.js 24 and pnpm to lint, type-check, build and test.
Provider tests use synthetic responses, including both SDK track lookups.

## Target Architecture

```text
CLI device                              Home server
----------                              -----------
POST /v1/jobs ------------------------> create isolated job
GET /v1/jobs/:id/events <------------- stream SSE progress
GET /v1/jobs/:id/files/:fileId <------ transfer completed file
write under local --output directory
POST file acknowledgement ------------> mark transfer complete
DELETE /v1/jobs/:id ------------------> remove temporary job data
```

Use the following project boundaries:

```text
apps/
  worker/       Fastify service and job runner
  cli/          Remote command-line client
packages/
  protocol/     Shared Zod schemas and TypeScript types
  local-cli/    Original local CLI
  deemix/       Upstream-derived download engine
  deezer-sdk/   Upstream-derived Deezer integration
```

Keep worker-specific behavior out of `deemix` and `deezer-sdk` so
upstream fixes remain straightforward to review and integrate.

## Technology Decisions

- Node.js 24 with TypeScript and ESM.
- pnpm workspaces and Turborepo.
- Fastify for the worker HTTP API.
- REST for commands and file operations.
- Server-Sent Events for one-way progress streaming and reconnection.
- HTTP file streaming with range support for resumable transfers.
- Zod schemas shared through `packages/protocol`.
- Node 24 built-in `node:sqlite` for durable jobs, replay, files and acknowledgements.
  One exclusive connection owns schema version 1 in `deemix-worker/jobs.sqlite`
  for mocks or `deemix-worker-provider/jobs.sqlite` for provider jobs. Distinct
  SQLite application IDs also reject renamed databases from the other mode.
  Each transition replaces a single job row atomically before publication. Row
  order preserves submission order. A separate terminal sequence breaks ties
  for eviction. The terminal event timestamp anchors expiry. Listeners, abort
  signals and reader counts stay in memory.
- Commander for the CLI.
- Pino for structured worker logging.
- Vitest for unit and integration tests.
- [Docker Compose](DOCKER.md) for one non-root worker on a Linux home server.
  The worker listens on its bridge IPv4 address. Docker publishes to host
  loopback and keeps SQLite and file data in one named volume.

SSE is preferred over WebSockets because commands already fit HTTP and progress
is server-to-client. SSE also provides a simpler reconnect model using event
IDs.

## Job Lifecycle

1. The CLI submits a URL and requested bitrate.
2. The worker creates a job ID and an isolated temporary output directory.
3. The worker creates a per-job copy of Deemix settings whose download location
   points at that directory. It must not mutate global settings per request.
4. Deemix listener events are translated into versioned protocol events.
5. As each track finishes, the worker records its safe relative path, size, and
   SHA-256 checksum and emits `fileReady`.
6. The CLI downloads the file to a `.part` path under `--output`.
7. The CLI verifies size and checksum, publishes it atomically without overwriting, and
   acknowledges it.
8. The worker removes job files after all files are acknowledged or after a
   configured expiration period.

Transfer individual files as they become ready. Do not wait for the complete
playlist or create a ZIP by default; audio is already compressed and per-file
transfer provides earlier results and easier retries.

## Initial API

```text
POST   /v1/jobs
GET    /v1/jobs/:jobId
GET    /v1/jobs/:jobId/events
POST   /v1/jobs/:jobId/cancel
GET    /v1/jobs/:jobId/files
GET    /v1/jobs/:jobId/files/:fileId
POST   /v1/jobs/:jobId/files/:fileId/ack
DELETE /v1/jobs/:jobId
GET    /health
```

`POST /v1/jobs` should accept a source URL and bitrate, but not the CLI's local
destination path.

Important event types include:

- `jobQueued`
- `jobStarted`
- `trackProgress`
- `fileReady`
- `jobFinished`
- `jobFailed`
- `jobCancelled`

Every event needs a monotonically increasing ID so a reconnecting CLI can
resume from its last received event.

## Security Requirements

- Keep the Deezer ARL and all Deezer credentials exclusively on the worker.
- Require a bearer token even when running on a private LAN.
- Never log credentials or bearer tokens.
- Scope every file identifier to its owning job.
- Never expose arbitrary server filesystem paths through the API.
- Reject absolute paths, `..`, and paths escaping the selected destination on
  the CLI before writing files.
- Apply request size limits and basic rate limiting.
- Bind intentionally to a configured LAN interface; do not accidentally expose
  the service to the public internet.
- Use a reverse proxy such as Caddy if TLS is required.

## Operational Defaults

- Start with one active Deemix download job at a time.
- Allow queued jobs.
- Permit three concurrent file transfers by default, configurable per worker.
- Download each job into its own directory under the worker data directory.
- Retain up to 100 jobs across restarts with `WORKER_DATA_DIR`, or in memory without it.
- Expire abandoned job files, initially after 24 hours.
- Support HTTP range requests and CLI `.part` files for interrupted transfers.

## Immediate Implementation Order

1. Complete. `packages/protocol` defines job, file, error, and event schemas.
2. Complete. `apps/worker` provides configuration, bearer authentication, `/health`, and
   an in-memory job repository behind an interface.
3. Complete. Authenticated mock jobs implement the v1 lifecycle. The offline
   adapter translates Deemix progress, cancellation and final counts.
4. Complete. Private job directories, file manifests, SHA-256, individual
   HTTP range transfers, acknowledgements and guarded cleanup support mock jobs
   and the offline adapter. See [file lifecycle](PROTOCOL.md#files).
5. Complete. The remote CLI follows SSE progress, verifies and acknowledges
   individual files, and resumes retained jobs. The local CLI stays separate.
6. Complete. SQLite restores retained mock jobs, events and manifests.
   [Restart recovery](PROTOCOL.md#recovery) resumes queued work and fails interrupted runs.
7. Complete. [Offline integration tests](../README.md#offline-integration-tests)
   cover submission, progress, transfer verification, reconnection, SQLite
   restart, cancellation and cleanup with the built worker and CLI.
8. Complete. The [Docker guide](DOCKER.md) covers building and operating the
   worker. A separate [PR smoke test](../README.md#docker-smoke-test) checks
   Compose startup, persistence, CLI resume and cleanup.
9. Complete. [Provider hardening](PROVIDER-SECURITY.md) covers the SDK,
   engine and offline worker adapter, with local TLS and failure tests.
10. Complete offline. Worker-only file authentication, rotation, expiry,
    cancellation and restart isolation integrate with the adapter. The
    [activation checks](PROVIDER-SECURITY.md#activation-checks) still block live use.
11. Phase 11A isolates and bounds the offline trial. Run the
    [Docker rehearsal](DOCKER.md#offline-provider-rehearsal) with synthetic credentials.
    Phase 11B adds a [synthetic recreation drill](DOCKER.md#offline-integration-drill).
    Live compatibility remains unverified. Keep provider work disabled until
    the [activation checks](PROVIDER-SECURITY.md#activation-checks) pass and
    an independently reviewed change and explicit live approval cover the trial.
12. Set general multi-job quotas, service-wide rate limits, monitoring and
    production deployment controls. Keep trial limits in force.
13. Prepare distribution of the CLI and worker image with version compatibility,
    release integrity checks, upgrade instructions and GPL attribution.
14. Deploy privately with TLS, monitoring, redacted logs, alerts, backup
    verification and a tested rollback procedure.

## Open Decisions

- Verify durable trial filesystem quotas before any live connection. Mock files
  are bounded and storage exhaustion fails the job with `INSUFFICIENT_STORAGE`.

## Constraints

- This is intended for private, lawful use with content the user is authorized
  to access and download.
- The project is GPLv3. Preserve `LICENSE.txt` and upstream attribution. GPL
  distribution obligations apply to derivatives that are distributed.
- Do not combine code from the old extracted release directories outside this
  repository. This repository is the canonical working copy.

## Suggested Agent Skills

- Use `lavish` when presenting a substantial architecture or API plan for human
  review.
- Use `handoff` before ending a future session with significant uncommitted
  context that is not already captured in this document or repository history.
