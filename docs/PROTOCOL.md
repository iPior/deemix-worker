# Worker protocol v1

The [protocol package](../packages/protocol/src/index.ts) exports strict Zod
schemas and inferred TypeScript types. The routes below describe the contract
for planned jobs and transfers. The [worker](../README.md#run-the-worker)
currently exposes only `GET /health`. All requests require an
`Authorization: Bearer <token>` header. Health returns `{"status":"ok"}` on
success. Authentication failures use `401 UNAUTHORIZED`, oversized requests
use `413 INVALID_REQUEST`, requests over quota use `429 RATE_LIMITED`, and
unexpected failures use `500 INTERNAL_ERROR`. These responses use the
`ProtocolError` shape with `code` and `message` fields.

Run the offline protocol tests with
`pnpm --filter @deemix-worker/protocol test`.

## Jobs

`POST /v1/jobs` accepts a `CreateJob` and returns a `QueuedJob`.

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

`GET /v1/jobs/:jobId` returns a `Job` with the submission fields, a UUID
`jobId`, UTC `createdAt` and the current `status`. A queued job can start or
be cancelled. A running job can complete, fail or be cancelled.
`POST /v1/jobs/:jobId/cancel` takes no body and returns a `CancelledJob`
once cancellation is confirmed.

A completed job includes a `summary` with `successfulTracks` and
`failedTracks`. Partial failures count toward that summary. A failed job
carries an `error`. Use `ProtocolError` and the matching public message from
`errorMessages` for failures. Keep exceptions and request details private.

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

## Files

`GET /v1/jobs/:jobId/files` returns a `FileManifest` containing the job ID
and a `files` array. Each entry includes a UUID `fileId`, slash-separated
`relativePath`, byte `size`, lowercase hexadecimal `sha256`, and `status`
(`ready` or `acknowledged`).

1. Fetch bytes from `GET /v1/jobs/:jobId/files/:fileId` with optional HTTP Range.
2. Verify size and checksum, then atomically rename the local partial file.
3. Send a bodyless `POST /v1/jobs/:jobId/files/:fileId/ack`. Repeated requests
   should return the same `FileAck` with both IDs and status `acknowledged`.

The worker must verify file ownership. Both endpoints of the transfer must
check filesystem containment, including symlinks, before accessing files.
Treat the relative path as literal text and never URL-decode it.

Job completion ends processing. Files may still be in transit. Keep job data
until processing is terminal and all files are acknowledged, or until expiry.
