# Worker protocol v1

The [protocol package](../packages/protocol/src/index.ts) exports strict Zod
schemas and inferred TypeScript types. The [worker](../README.md#run-the-worker)
exposes `GET /health` by default. Setting `WORKER_MOCK_JOBS=true` also enables
the job, event and transfer routes using synthetic files.
All requests require an
`Authorization: Bearer <token>` header. Health returns `{"status":"ok"}` on
success. Authentication failures use `401 UNAUTHORIZED`, oversized requests
use `413 INVALID_REQUEST`, requests over quota use `429 RATE_LIMITED`, and
unexpected failures use `500 INTERNAL_ERROR`. These responses use the
`ProtocolError` shape with `code` and `message` fields.

Run the offline protocol tests with
`pnpm --filter @deemix-worker/protocol test`.

## Jobs

`POST /v1/jobs` accepts a JSON `CreateJob` and returns HTTP 202 with a `QueuedJob`.

```json
{
  "url": "https://www.deezer.com/playlist/123456",
  "bitrate": "flac"
}
```

Use HTTPS on `deezer.com` or `www.deezer.com`, an optional two-letter
lowercase locale segment, and a positive decimal playlist ID. A trailing
slash is optional. Short links, query strings and fragments are excluded.
Bitrate is one of the strings `128`, `320` or `flac`. The CLI keeps its
destination local. Authentication belongs in the HTTP headers.
Extra fields, invalid bodies and malformed job IDs return `400 INVALID_REQUEST`.
Unknown or evicted jobs return `404 JOB_NOT_FOUND`.

Each request creates a distinct job, even for identical playlists. One job
runs at a time in submission order. The process retains up to 100 jobs,
including queued and active jobs, with all their events. At capacity, the
oldest idle terminal job with no outstanding files is evicted on submission.
If none can be evicted, the worker returns `429 RATE_LIMITED`.

`GET /v1/jobs/:jobId` returns a `Job` with the submission fields, a UUID
`jobId`, UTC `createdAt` and the current `status`. A queued job can start or
be cancelled. A running job can complete, fail or be cancelled.
`POST /v1/jobs/:jobId/cancel` takes no body and returns a `CancelledJob`
with HTTP 200 once cancellation is confirmed. Queued jobs are removed
immediately. For running jobs, cancellation waits for the runner to stop.
Repeated cancellation returns the same snapshot. Completed and failed
jobs return `409 INVALID_JOB_STATE`.

A completed job includes a `summary` with `successfulTracks` and
`failedTracks`. Partial failures count toward that summary. If every track
fails, the runner throws or a completed file fails validation, the job fails
with `INTERNAL_ERROR`. Disk or quota exhaustion reports `INSUFFICIENT_STORAGE`.
A failed job carries an `error`. Use `ProtocolError` and the matching public
message from `errorMessages` for failures. Keep exceptions and request details private.

## Recovery

With [durable storage](../README.md#keep-jobs-across-restarts), the worker
commits a job snapshot and its event before publishing the change. After a
shutdown or crash, queued jobs resume in submission order. Interrupted running
jobs fail once with `INTERNAL_ERROR` and retain published files. They are
never retried automatically. Explicit cancellations and other terminal
snapshots stay terminal. A client can reconnect to the same job and resume
transfers using the same IDs. A broken connection during submission leaves
the outcome unknown. Repeating the request creates another job.

With no configured data directory, shutdown cancels queued and running jobs,
and restart clears all job state.

## Events

`GET /v1/jobs/:jobId/events` streams one JSON `JobEvent` per SSE message.

```text
id: 2
data: {"version":1,"id":2,"jobId":"550e8400-e29b-41d4-a716-446655440000","timestamp":"2026-12-19T15:00:00.000Z","type":"jobStarted","data":{"totalTracks":2}}

```

| Type | Data |
| --- | --- |
| `jobQueued` | Empty object |
| `jobStarted` | Optional `totalTracks` |
| `trackProgress` | `percent` from 0 to 100, optional zero-based `trackIndex`. Omit the index for aggregate progress. |
| `fileReady` | A file entry with status `ready` |
| `jobFinished` | Job summary |
| `jobFailed` | Public error |
| `jobCancelled` | Empty object |

The schema checks each event independently. The worker must assign strictly
increasing positive safe integer IDs per job, match the SSE ID to the JSON ID,
and replay events after the client's `Last-Event-ID`. Emit exactly one terminal
event. In particular, ignore the engine's finish notification after cancellation.

The response uses `text/event-stream`. Omit `Last-Event-ID` for the full
history or supply the positive decimal ID of the last event received.
Malformed and future cursors return `400 INVALID_REQUEST`. Replay continues
live and ends after the terminal event. Reconnecting with the terminal ID
returns an empty stream. Disconnecting leaves the job running. A shutdown can
close a durable queue stream without a terminal event. Reconnect using the
last received ID. Retained events keep their original IDs and timestamps.

## Files

`GET /v1/jobs/:jobId/files` returns a `FileManifest` containing the job ID
and a `files` array. Each entry includes a UUID `fileId`, slash-separated
`relativePath`, byte `size`, lowercase hexadecimal `sha256`, and `status`
(`ready` or `acknowledged`).

1. Fetch bytes from `GET /v1/jobs/:jobId/files/:fileId` with optional HTTP Range.
2. Verify size and checksum, then publish the local file atomically. The
   [remote CLI](../apps/cli/README.md) uses a no-clobber hard link.
3. Send a bodyless `POST /v1/jobs/:jobId/files/:fileId/ack`. Repeated requests
   return the same HTTP 200 `FileAck` with both IDs and status `acknowledged`
   while the job is retained.

The worker must verify file ownership. Both endpoints of the transfer must
check filesystem containment, including symlinks, before accessing files.
Treat the relative path as literal text and never URL-decode it.

The manifest is available even while queued or running. Each verified file
appears once and emits one `fileReady` before the terminal event. Replay
preserves the original ready status. Read the manifest for current status.
Previously published files remain available after failure or cancellation.

For a ready file, GET returns `200 application/octet-stream`, `Content-Length`
and `Accept-Ranges: bytes`. A single range such as `bytes=0-999`,
`bytes=1000-` or `bytes=-500` returns 206 with the selected length and
`Content-Range: bytes start-end/size`. Ends and suffix lengths clamp to the
file size. Malformed, multiple or unsatisfiable ranges return
`416 INVALID_REQUEST` with `Content-Range: bytes */size`. Empty files support
only full downloads. At the concurrent transfer limit (default three), retry
after `429 RATE_LIMITED`. On interruption, resume from the local byte count
and verify the entire reassembled file before acknowledging it.

Malformed IDs, extra query parameters and bodies on these routes return
`400 INVALID_REQUEST`. Unknown jobs return `404 JOB_NOT_FOUND`. Unknown or
cross-job file IDs return `404 FILE_NOT_FOUND`, as do download attempts for
acknowledged, missing or changed files. Acknowledgement immediately updates
the manifest. Processing and active transfers continue undisturbed.

The worker removes payloads once processing is terminal, all files have been
acknowledged and all transfers have closed. `DELETE /v1/jobs/:jobId` takes no
body and removes eligible job metadata, replay and payloads with HTTP 204.
It returns `409 INVALID_JOB_STATE` while queued, running, transferring or
awaiting acknowledgements. Terminal jobs, including abandoned payloads,
expire after `WORKER_FILE_TTL_SECONDS` (default 24 hours). The worker checks
expiry on access and retries cleanup at least once a minute. Open transfers
keep their reservations until they close.
In durable mode, the terminal timestamp includes downtime in the expiry
calculation. On startup the worker retries interrupted cleanup. It verifies
directory and file identities and checks the full SHA-256 before serving the
first request for a restored file, including a range. Acknowledgements
persist independently of payload removal. Replay always retains the original
`fileReady` event.

At the deadline, new reads return `404 JOB_NOT_FOUND` even if SQLite cannot
record the cleanup yet. The worker waits for a durable expiry marker before
removing expired bytes. Shortening retention on restart also shortens
existing deadlines. Increasing retention applies to future terminal events.
The worker removes only tracked files and
empty directories with matching identities. Acknowledged jobs can be
deleted while unrelated descendants remain on disk. A replaced job root
blocks deletion. Private cleanup records count toward capacity until the
worker finishes removal. At capacity, admission and eviction commit together.
