# deemix-worker

A work-in-progress remote Deemix worker and command-line client. The worker will
run on a home server, accept download jobs from authenticated clients, stream
progress, and transfer completed files back to the requesting device.

## Current packages

- `deezer-sdk`: Deezer API and session integration.
- `deemix`: Downloading, decryption, metadata, and file organization.
- `deemix-cli`: Existing local CLI retained as the scaffold for the remote client.
- `@deemix-worker/protocol`: [Version 1 schemas and types](docs/PROTOCOL.md) for jobs, files, errors and events.
- `@deemix-worker/worker`: [Fastify worker](#run-the-worker) with authenticated health checks and opt-in simulated jobs.

The worker cannot download files yet. The existing CLI still runs locally.

See [`docs/PROJECT.md`](docs/PROJECT.md) for the agreed architecture, protocol,
security requirements, and implementation sequence.

## Development

This repository requires Node.js 24 and uses pnpm workspaces with Turborepo.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run ci
```

Run the current CLI from the repository with:

```bash
pnpm --filter deemix-cli start -- <url>
```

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
| `WORKER_MOCK_JOBS` | Disabled | Only the exact string `true` enables simulated job routes. |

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
return 401. Stop with Ctrl+C or SIGTERM. The in-memory job repository
starts empty and loses all state on shutdown. Run the offline worker tests
after building with `pnpm --filter @deemix-worker/worker test`.

### Try a simulated job

The default service exposes only health checks. To test [job control and
event streaming](docs/PROTOCOL.md#jobs), stop the worker and restart it in
the shell where you exported the token.

```bash
WORKER_MOCK_JOBS=true pnpm --filter @deemix-worker/worker start
```

Startup logs a mock-mode warning. Each job simulates one successful track
in about two seconds. There is no account access, network lookup or file
output. In the health-check shell, reuse the token to submit and watch a job.

```bash
worker_request() {
  printf 'Authorization: Bearer %s\n' "$WORKER_TOKEN" | curl --fail --silent --show-error --header @- "$@"
}
jobs=http://127.0.0.1:6595/v1/jobs
job=$(worker_request --json '{"url":"https://deezer.com/playlist/1","bitrate":"320"}' "$jobs" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).jobId')
worker_request --no-buffer "$jobs/$job/events"
worker_request "$jobs/$job"
```

Expect `jobQueued`, `jobStarted`, four progress events and `jobFinished`,
then a `completed` snapshot. To cancel, submit again and run
`worker_request -X POST "$jobs/$job/cancel"` before it finishes.
Restart without `WORKER_MOCK_JOBS` to disable the job routes.

## Upstream

This project is derived from [bambanah/deemix](https://github.com/bambanah/deemix),
which revived the original Deemix project created by RemixDev. To review
upstream fixes in a fresh clone, add the remote once with
`git remote add upstream https://github.com/bambanah/deemix.git`.

## License

Licensed under the GNU General Public License v3.0. See `LICENSE.txt`.
