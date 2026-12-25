# Provider security review

Phase 9 covers outbound traffic from `deezer-sdk` and `deemix`, including the
legacy local CLI's provider integrations. Phase 10 adds an offline worker authentication
path. Phase 11A restricts that path further. The table below describes the
shared local integrations. The [worker trial](#offline-trial-policy) has
a narrower policy. The shipped worker still requires explicit mock mode for job routes. The worker's
bearer token authenticates the remote CLI and must never double as a provider
credential. The CLI's loopback HTTP policy is unchanged.

## Where requests go

All provider requests use HTTPS with certificate and hostname verification.
For got requests, the SDK checks the parsed URL before sending and again on
redirects. A change of port counts as a change of origin. URLs containing
credentials are rejected. The following hosts use the standard HTTPS port.

| Request | Destination and credentials | Redirect policy |
| --- | --- | --- |
| Deezer metadata and legacy token exchange | `api.deezer.com` receives API queries, access tokens and legacy sign-in parameters. | Same origin only |
| Deezer login, gateway and ARL retrieval | `www.deezer.com` receives login forms, session cookies and gateway parameters. A supplied ARL becomes a secure, host-only cookie. | Same origin only |
| Deezer media lookup | `media.deezer.com` receives track and license tokens. | Same origin only |
| Artwork, bitrate probes and streams | The initial HTTPS URL identifies the origin. These requests carry no session jar or API authorization header. Treat paths and queries as secrets. | Same origin only |
| Public short links | `deezer.page.link` and `link.tospotify.com` receive no account credentials. | Same origin plus `deezer.com` and `www.deezer.com` for Deezer, or `open.spotify.com` for Spotify |
| Spotify pages, embeds and web token lookup | `open.spotify.com` | Same origin only |
| Spotify web playlist and pagination | Only `api.spotify.com` receives bearer authorization, including on provider-supplied next links. | Same origin only |
| Spotify SDK | `accounts.spotify.com` receives client credentials. `api.spotify.com` receives bearer authorization. The plugin supplies its own token strategy because the SDK's default token call bypasses its configurable fetch. | Fetch rejects redirects for both calls |

The SDK shares a cookie jar between the fixed Deezer endpoints. Server-issued
domain cookies can apply to multiple Deezer hosts. A separate temporary jar
bridges the legacy bearer exchange on the API host and ARL retrieval on the
web host. No credentialed redirect crosses origins, even when a server asks
to replay a form or JSON body with status 307 or 308.

Untrusted certificates, intercepting proxies with an untrusted root, HTTP
links that require fetching, and cross-origin CDN redirects can now fail.
Check the trust store and destination before permitting any additional host.
Keep affected flows disabled until verified. Never disable TLS verification.
Rebuild the SDK, engine and worker image together. Rolling back the changes
restores the old transport and diagnostic risks.

## Credentials and diagnostics

- The SDK returns typed failures with fixed messages. The engine drops raw
  network exceptions, request arguments, provider messages and stacks from
  error reports. Artist and conversion notifications omit artwork URLs.
  When a display field such as a title or artist contains an HTTP or HTTPS
  URL, the engine omits that entire field's value in listener messages,
  stored errors, `errors.txt` and `searched.txt`. Original metadata remains
  available for tags and successful results. File completion still includes
  the actual local paths needed by the worker.
  Cancellation and the storage codes `ENOSPC` and `EDQUOT` remain distinguishable.
  The worker adapter publishes progress and completion information through the
  existing queue, which maps failures to protocol errors.
- Successful SDK results and internal track objects can contain secrets.
  Keep them out of logs, traces, external error reporting and worker events.
  The legacy exchange still puts sensitive parameters in HTTPS queries.
  TLS endpoints, debugging proxies and request instrumentation can see them.
  The inherited application identifier and embedded secret in the legacy
  helper are recoverable from source and must be treated as public.
- The local CLI stores an ARL in plaintext in `login.json`. It can copy a
  legacy `.arl` file and leave the original in place. The optional Spotify
  plugin stores its client secret in `spotify/config.json` and exposes it
  through its local settings API. Restrict access to the configuration
  directory and backups. Never copy these files into the worker image or
  data volume. Storage migration, rotation and revocation remain separate work.

## Production dependencies on 2026-12-22

The frozen workspace graph can be reproduced with
`pnpm --filter deezer-sdk --filter deemix list --prod --depth=Infinity`.
The SDK directly uses got 14.4.7, nanostores 0.11.3, tough-cookie 4.1.4 and
Zod 4.6.7. The engine uses the workspace SDK, got 14.4.7, tough-cookie 4.1.4,
@spotify/web-api-ts-sdk 1.2.0, async 3.2.6, browser-id3-writer 6.3.0,
html-entities 2.6.0 and metaflac-js2 1.0.8.

`pnpm audit --prod` checks known registry advisories across the workspace,
including transitive dependencies. Three findings appeared before the update.

| Advisory | Exposure and disposition |
| --- | --- |
| [High, probe-image-size SVG parsing](https://github.com/advisories/GHSA-gjj5-9665-rwrc) | The engine supplies downloaded artwork to metaflac-js2, which probes image bytes before checking the MIME type. Updated 7.2.3 to 7.5.0 within its existing range. The fix starts at 7.4.0. |
| [High, Zod collection validation](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | Migrated SDK 3.23.8 to 4.6.7, matching the protocol. Offline tests cover track and nested alternative validation. |
| [Moderate, semver range parsing](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) | Updated 7.7.2 to 7.8.6 within Fastify's declared range. |
| [High, HTTP cache matching](https://github.com/advisories/GHSA-f27v-pv5m-c5g6) | The fresh baseline found a third outstanding advisory through got and cacheable-request. Updated http-cache-semantics 4.2.0 to 4.3.0. |

The updated production audit reported no known vulnerabilities. Repeat it before any live decision. This check excludes development
dependencies, the base OS, external services and unknown vulnerabilities.
It provides no security certification.

## Worker authentication

**Do not provision a real account yet.** See the [mode matrix](../README.md#job-mode-selection).
Only exact `WORKER_DEEMIX_JOBS=true` requests provider jobs. The shipped
entry point supplies no provider program, so it refuses that request before
opening storage, reading a credential, listening or contacting Deezer.
Only tests inject a child program with synthetic provider I/O. A file path
alone has no effect. There is no inline ARL option, local CLI import or
client override.

For a future approved isolated trial, use these controls.

1. Provision one authorized account per private, quota-limited volume.
   Use a non-root Linux worker with local filesystems and `/proc/self/fd`.
   Set `WORKER_DEEZER_ARL_FILE` to a canonical absolute file path in a
   trusted private directory outside the repository, build context,
   `WORKER_DATA_DIR`, output and backup trees. Mount the directory
   read-only in containers. Protect every parent from untrusted writes.
2. Have a secret manager write a new regular file owned by the worker UID
   with mode 0400 or 0600. Use one ASCII cookie value of 1 to 4096 bytes
   with optional final LF or CRLF. Exclude whitespace, controls, double
   quotes, commas, semicolons and backslashes. No links or bearer reuse.
   Keep it out of command arguments, environment values, logs and fixtures.
3. The enabled composition validates at startup and reads again on dequeue.
   Replace the file atomically by renaming a new private file in the same
   directory. The next job uses the replacement. An active job retains its
   session. A missing or invalid file fails new runs. Removing the file
   alone cannot stop an active job. Never switch accounts on a retained volume.
4. For emergency revocation stop the worker, verify the child and network
   activity have ended, invalidate the session upstream and remove the mount.
   Rotate any exposed bearer separately. Quarantine the provider volume,
   logs and backups for review. Remove the provider flag and restore the
   hardened health-only or mock configuration and original volume. See
   [Docker rollback](DOCKER.md#provider-credentials-and-rollback).

Each job creates a fresh SDK instance and calls `loginViaArl` once. The
adapter requires an authenticated user and license token. A 30-second
login limit and a 15-minute total limit run from dequeue, including SDK
retries. The worker kills the child on timeout, cancellation or shutdown
and waits for closure before advancing. No session is reused. Explicit
logout, anonymous gateway refresh, login failure or deadline produces
`INTERNAL_ERROR`. Rotate expired credentials and submit a new job only
after reviewing any prior output. There is no worker retry or relogin.
Ordinary track failures can still yield partial counts. Storage exhaustion
retains `INSUFFICIENT_STORAGE`. Published files remain subject to normal
acknowledgement and retention. Interrupted work may leave unpublished
partial files requiring private operator review.

Provider jobs use `deemix-worker-provider/jobs.sqlite`. Mocks keep
`deemix-worker/jobs.sqlite`. Both use SQLite schema v1 with distinct
application IDs. Each mode resumes only its own queued jobs and fails its
interrupted running job. Provider output uses playlist positions for names
and disables metadata tags, artwork, command hooks and diagnostic sidecars.

### Offline trial policy

The child installs the restricted transport before login. API metadata goes
to `api.deezer.com`, the session cookie only to `www.deezer.com`, and media
requests to `media.deezer.com`. Each connection uses HTTPS on port 443.
All DNS answers must pass public address checks. The child connects to one
validated address, verifies TLS against the original hostname and checks the
peer before submitting HTTP. It uses neither a proxy nor pooled sockets.
The exact CDN list is empty. Media streams therefore fail closed outside
synthetic fixtures. Streams have no credentials in headers. Artwork, alternate
probes, short links, plugins, sidecars and alternate track searches are disabled.
The child waits for the peer to close and verifies framing and declared lengths
before accepting a response or following a redirect. It inspects every
response header within a 16 KiB limit. Transfer-Encoding must be absent or
a single chunked coding. Repeated fields, coding chains and other transfer
codings stop the job before body processing. It stops on account or
permission errors, including during optional lookups. Gateway token refresh
requires a usable token and the same positive numeric account ID as login.
When present, embedded playlist tracks must match the declared size and
gateway ordering. Every restricted track page requires a complete list with
no continuation. Track IDs must be nonzero safe integers or their canonical
decimal strings, including negative local IDs. The gateway validates the
whole page before assigning positions.

| Scope | Maximum |
| --- | --- |
| Playlist | 5 tracks. Request 6 to detect overflow. Reject inconsistent counts and incomplete pages. |
| Metadata | 2 MiB per response, 16 container levels and 512 entries per container before schema validation |
| Media | 128 MiB per response |
| Job network | 512 MiB total body bytes including redirects and errors, 64 attempts, 15 seconds inactivity |
| Redirects and retries | 2 same-origin redirects per public GET chain. No credential replay. At most one retry per operation for API transient errors or gateway token refresh, 3 per job. |
| Job storage | 512 MiB payload, 1 GiB dedicated filesystem and 64 MiB reserved for state and recovery |

Admission requires free space for the entire payload and reserve. A stopped
worker may leave unregistered entries. The child waits for an ownership
record before writing payload. Preserve unknown files for private inspection.
Only remove known abandoned data after stopping writers and checking the
manifest, file identities and active readers. If the store itself cannot
commit, stop accepting work and recover the last committed state after
restoring capacity.

The scanner checks the stream and then the exact file being hashed. It
rejects recognized URLs, known private values, common source tags and invalid
headers. The child remembers original and refreshed gateway, license and
track tokens only in memory. It limits the private list to 128 values and
each observed token to 4096 bytes. It checks each chunk before writing and
rescans the private file if new tokens arrive during the write. Bytes already
written before a token becomes known can remain in private temporary storage
until cleanup. Only FLAC with a final STREAMINFO block is accepted. These checks
can reject legitimate files and cannot detect arbitrary encoded or hidden
data. Treat all media, temporary data and backups as private. Synthetic
header fixtures exercise the pipeline without establishing audio quality
or live format compatibility.

### Offline verification

Use Node 24, the pinned pnpm and OpenSSL. After a frozen install, run from
the repository root with no account or provider settings.

```bash
pnpm exec turbo run build --filter=@deemix-worker/worker
pnpm --filter deezer-sdk test
pnpm --filter deemix exec vitest run src/provider.test.ts src/downloader.test.ts
pnpm --filter @deemix-worker/worker exec vitest run test/deemix.test.ts test/provider-config.test.ts test/provider.test.ts test/trial-
```

Expect passing tests using synthetic inputs. Full CI uses offline metadata fixtures. To check refusal after building, use this disposable
Bash example with no real secrets. Expect a generic startup error and
exit status 1. The worker must leave the data directory absent.

```bash
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  umask 077
  openssl rand -hex 32 > "$scratch/credential"
  export WORKER_TOKEN=$(openssl rand -hex 32)
  export WORKER_MOCK_JOBS=false WORKER_DEEMIX_JOBS=true
  export WORKER_DEEZER_ARL_FILE="$scratch/credential" WORKER_DATA_DIR="$scratch/data"
  status=0
  node apps/worker/dist/index.js || status=$?
  test "$status" = 1 && test ! -e "$scratch/data"
)
```

## Activation checks

**Live operation is blocked.** Phase 11A was reviewed and merged. The
[Phase 11B integration drill](DOCKER.md#offline-integration-drill) uses a
synthetic IPC peer. The release entry point still has no provider program,
and the exact CDN allowlist remains empty. There is no live switch. The
offline results establish neither provider compatibility nor permission.

| Check | Offline evidence | Still unverified |
| --- | --- | --- |
| Authentication | SDK and engine fixtures, atomic replacement, revoked fixture fails once | Live login, same account after rotation, upstream revocation and natural expiry |
| Playlist and format | Two ordered inert header fixtures for each of 128, 320 and FLAC, with transfer integrity | Authorized playlist visibility, codecs, bitrates, quality and availability |
| Isolation | Docker network disabled, local TLS transport fixtures, capped tmpfs pressure recovery and separate bind-store recreation | Actual destination enforcement and dedicated durable quota |
| Recovery | Interrupted job fails, queue drains on controlled recreation, mock rollback | Trial host recovery, deletion and upstream session invalidation |

Before requesting any provisioning, require all of the following on the
intended private host. Keep raw details local and report only pass, fail or
blocked per check.

1. Independently review the exact proposed code and image, production graph
   and a fresh `pnpm audit --prod`. Require a clean audit and CI. Disable
   public ingress, restart policies, core dumps, tracing, telemetry and
   external log or backup forwarding. Verify operator control of revocation.
2. Prove a dedicated persistent 1 GiB filesystem cap separately from free
   space. On a disposable equivalent, verify enforcement under controlled
   pressure, the 64 MiB reserve, recovery and unchanged SQLite and payload
   identities across container recreation. Never fill a shared filesystem.
3. Verify default-deny outbound enforcement with exact approved HTTPS hosts,
   reviewed CDN names, restricted DNS, public answers, pinned peer and
   hostname-verified TLS. Require rejection of unexpected destinations.
   Never discover destinations by sending credentials or widening a rule.
4. Record one authorized account, one playlist, its ordered inventory of
   at most five eligible tracks and the agreed time window. Only authorized
   unprotected original or public-domain recordings qualify. Obtain explicit
   live approval for that scope and reviewed SHA before any live request.
   A future reviewed implementation must bind actual login and playlist
   responses to that scope and stop active and queued work at expiry.

Only after these gates may the operator provision directly on the worker
using the private file procedure above. Verify each live result separately.
Record fallback, blocked and unavailable formats as such. Keep any supplied
local fixtures separate. Distinguish natural expiry from simulated failure
and revocation. Inspect logs, events, SQLite, scratch, transfers and backups
privately before accepting results.

At completion, expiry or any anomaly, stop admission and egress, stop and
verify all worker and child processes, revoke upstream, unmount credentials
and quarantine the private store and backups. Restore the prior disabled
configuration and original volume. Verify unauthenticated health refusal,
authenticated health success and provider startup refusal. Require a fresh
review of sanitized evidence and any changed code before publication.
