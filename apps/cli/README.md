# deemix-worker

Build the remote CLI with Node.js 24 from the [repository root](../../README.md#run-the-remote-cli).

```bash
pnpm exec turbo run build --filter=@deemix-worker/cli
cli=./apps/cli/bin/deemix-worker.js
"$cli" --help
"$cli" download --help
```

The worker must have mock jobs enabled. Read the bearer token from a hidden
prompt and set it only in the client environment. Use a trusted, writable
local directory on a filesystem that supports hard links.

```bash
read -rs -p 'Worker token: ' DEEMIX_WORKER_TOKEN && echo
export DEEMIX_WORKER_TOKEN
server=http://127.0.0.1:6595
output=$(mktemp -d)
"$cli" download --server "$server" --output "$output" --bitrate flac \
  https://www.deezer.com/playlist/123456
```

Use an HTTP(S) origin without embedded credentials, path, query or fragment.
HTTP is allowed on loopback. Use HTTPS for network access. The explicit
`--allow-insecure-http` option sends the bearer token and file data in
plaintext. The client refuses redirects. Only the playlist URL and bitrate
(`128`, `320` or the default `flac`) go in the job request. Each submission
creates a distinct job. If the connection breaks before the worker replies,
the job may already exist and the CLI will not resubmit it.

## Resume or cancel

Save the printed job ID. Press Ctrl+C to detach. To continue, use the same
server and output directory. Alternatively, cancel a queued or running job
explicitly. Cancellation preserves files already available for transfer.

```bash
read -r -p 'Job ID: ' job
"$cli" resume "$job" --server "$server" --output "$output"
# To stop the worker job instead of resuming
"$cli" cancel "$job" --server "$server"
```

The client reconnects dropped progress streams, retries transient failures
with backoff and transfers one file at a time. A completed transfer is
verified by size and SHA-256, published without overwriting any existing
destination, then acknowledged. An identical regular file is reusable.
A mismatch stops the command. Inspect and move any conflicting data aside
before resuming. The worker may remove acknowledged bytes, so keep verified
files in place. Resume reports missing acknowledged files. Only a complete
success triggers deletion of job metadata. A cleanup error leaves verified
local files intact.

Avoid symlinks in the output path. Keep the directory private and avoid
concurrent changes. The CLI reserves names starting with `.deemix-worker-`.
Partials named `.deemix-worker-<jobId>-<fileId>.part` live beside the final
file. A matching `.part.lock` prevents concurrent writers. After a hard crash,
confirm no client is still using the file before moving a stale lock aside.
If a partial fails SHA-256 verification, move it aside before retrying.
Unacknowledged jobs expire by default 24 hours after termination. After a worker
restart, resume requires [durable worker storage](../../README.md#keep-jobs-across-restarts).
Interrupted running jobs fail and still offer previously published files.

| Exit | Meaning |
| --- | --- |
| 0 | Download or resume completed, or the requested cancellation was confirmed |
| 1 | Failure, including invalid input, failed job, missing data, integrity or cleanup error |
| 2 | Partial success with failed tracks |
| 3 | Download or resume observed a cancelled job |
| 130 | Local interrupt |

For offline tests after building, run `pnpm --filter @deemix-worker/cli test`
or `pnpm exec vitest run -t resume` inside `apps/cli`.
