# deemix-worker

A work-in-progress remote Deemix worker and command-line client. The worker will
run on a home server, accept download jobs from authenticated clients, stream
progress, and transfer completed files back to the requesting device.

## Current packages

- `deezer-sdk`: Deezer API and session integration.
- `deemix`: Downloading, decryption, metadata, and file organization.
- `deemix-cli`: Existing local CLI retained as the scaffold for the remote client.
- `@deemix-worker/protocol`: [Version 1 schemas and types](docs/PROTOCOL.md) for jobs, files, errors and events.
- `@deemix-worker/worker`: [Fastify worker](#run-the-worker) with authenticated health checks.

The worker has no job endpoints yet. The existing CLI still runs locally.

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

After installation, build the worker and its protocol dependency from the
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
starts empty and loses all state on shutdown. Job creation, downloads,
event streams and transfers are still planned. Run the offline worker tests
after building with `pnpm --filter @deemix-worker/worker test`.

## Upstream

This project is derived from [bambanah/deemix](https://github.com/bambanah/deemix),
which revived the original Deemix project created by RemixDev. To review
upstream fixes in a fresh clone, add the remote once with
`git remote add upstream https://github.com/bambanah/deemix.git`.

## License

Licensed under the GNU General Public License v3.0. See `LICENSE.txt`.
