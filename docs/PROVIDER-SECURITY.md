# Provider security review

Phase 9 covers outbound traffic from `deezer-sdk` and `deemix`, including the
legacy local CLI's provider integrations. The worker still has no provider
session configuration. Its job routes require explicit mock mode. The worker's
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

## Production dependencies on 2026-12-21

The frozen workspace graph can be reproduced with
`pnpm --filter deezer-sdk --filter deemix list --prod --depth=Infinity`.
The SDK directly uses got 14.4.7, nanostores 0.11.3, tough-cookie 4.1.4 and
Zod 3.23.8. The engine uses the workspace SDK, got 14.4.7, tough-cookie 4.1.4,
@spotify/web-api-ts-sdk 1.2.0, async 3.2.6, browser-id3-writer 6.3.0,
html-entities 2.6.0 and metaflac-js2 1.0.8.

`pnpm audit --prod` checks known registry advisories across the workspace,
including transitive dependencies. Three findings appeared before the update.

| Advisory | Exposure and disposition |
| --- | --- |
| [High, probe-image-size SVG parsing](https://github.com/advisories/GHSA-gjj5-9665-rwrc) | The engine supplies downloaded artwork to metaflac-js2, which probes image bytes before checking the MIME type. Updated 7.2.3 to 7.5.0 within its existing range. The fix starts at 7.4.0. |
| [High, Zod collection validation](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | The SDK validates remote track data with Zod 3.23.8. Its array schemas have no explicit length limits. Large or nested responses can still consume memory. The registry lists a fix in 4.6.6, requiring a separate major upgrade and schema compatibility tests. |
| [Moderate, semver range parsing](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) | Outside both provider packages, Fastify uses semver 7.7.2 to check plugin version requirements at registration. No path from provider responses or job submissions to these ranges was identified. Track 7.8.6 or newer in worker dependency maintenance. |

The remaining two findings require follow-up. This check excludes development
dependencies, the base OS, external services and unknown vulnerabilities.
It provides no security certification.

## Before enabling real jobs

Run the offline suites with Node 24 and the OpenSSL CLI available for a
disposable test certificate. From the repository root, first build dependencies
with `pnpm exec turbo run build --filter=@deemix-worker/worker`, then run
`pnpm --filter deezer-sdk exec vitest run src/tests/provider.test.ts`,
`pnpm --filter deemix exec vitest run src/provider.test.ts` and
`pnpm --filter @deemix-worker/worker exec vitest run test/deemix.test.ts`.
The full CI suite also contains two existing public metadata tests.

The offline tests do not establish compatibility with live login, CDN
routing or authorized downloads. Before connecting a real session, define
worker-only credential provisioning, expiry and revocation, review proxy
and telemetry settings, and restrict outbound access. HTTPS alone does
not prevent a provider-selected image or media host from resolving to a
private address. Bound response sizes, retries, job duration and disk usage.
Verify the integration separately with authorized content before deployment.
