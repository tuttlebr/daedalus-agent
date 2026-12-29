# Browser test environment

`npm run e2e` requires Docker Compose, OpenSSL, Node 22 and the pinned Playwright
browsers. The runner builds the production application and creates disposable
Redis and object-store services with test credentials.

The default suite uses one worker because chat and admission tests share a
user with five active chat slots. Running them concurrently can return HTTP 429
to an unrelated chat. The iPhone web app cases run on mobile WebKit. Setting
`E2E_CANDIDATE_IMAGE` or `E2E_RESPONSES_IMAGE` selects just the corresponding
Chromium suite, even without a project flag.

The browser opens `https://127.0.0.1:15000`. A loopback TLS proxy forwards HTTP
requests to the standalone Next server on 15002 and real WebSocket upgrades to
the sidecar on 15001. The build uses `wss://127.0.0.1:15000`; restart/outage tests
still stop and start the actual sidecar. A one-day synthetic certificate is
created in an OS temporary directory and removed during harness shutdown. Only
the Playwright context and readiness probe ignore this test certificate's trust
error. Chromium service-worker requests additionally trust only this run's
certificate public-key fingerprint. Production Secure cookies and application
TLS settings are unchanged.

Real login helpers check `/api/auth/me` from the browser after navigation; cached
UI identity alone cannot satisfy session acceptance. The browser suite also
checks service-worker control and observes actual WebSocket chat frames. Design
fixtures that explicitly mock authentication remain isolated UI tests.

`document-upload.spec.ts` selects a PDF from disk with the service worker active
and checks the stored bytes through the authenticated download route in Chromium
and mobile WebKit. Run it with `npm run e2e -- document-upload.spec.ts`.
Playwright's WebKit build is a compatibility check; it does not reproduce every
file-provider or sandbox failure in the system Safari on an iPhone.

Use `E2E_SKIP_BUILD=1` only with artifacts built using the same secure WebSocket
URL and current source. The default runner removes its Compose services and
volumes afterward; `E2E_KEEP_SERVICES=1` retains them for local diagnosis. Tests
never require production credentials or deployment access.

`make candidate-browser` selects the full deployable backend image. It shares the
frontend Redis and S3 fixtures for real document uploads; the separate image
contract suite retains TLS/ACL Redis coverage. The runner requires `E2E_CANDIDATE_REDIS_IMAGE`
and `E2E_MILVUS_PEER_IMAGE` (the retained SDK image for a scripted gRPC peer), verifies
that readiness identifies Rust, and never starts the mock backend in this mode.
The candidate spec exercises real login, stream worker chat, native tool output,
exact cached Unicode output recovery, native memory save/recall, completed-turn
retention/polling, Memory Center editing, confirmed deletion in Settings,
local profile JSON preview, addition and confirmed replacement from Memory
Center, conversation persistence,
steering and Stop. It also uploads a UTF-8 document to S3, verifies inline
truncation, and downloads the complete Markdown attachment through the UI. It checks
the native collection metadata API and the "My documents" selector, including the
hashed private namespace and exclusion of shared collections from write targets.
The ingestion workflow uploads another document to S3 and sends it through the
real stream worker and native SSE endpoint. A paused Milvus insert makes the
progress display observable before the fixture releases the write. The test
checks the complete retained RPC sequence, one document insert, NV-Ingest job
content and the completed answer after reloading. It then searches through the
native document tool, verifies the private collection and acknowledged write
timestamp in the Milvus request, and checks that the retrieved answer survives
another reload. It also retrieves a curated-domain passage, checks the shared
collection and independent read timestamp, and verifies persistence after reload.
The Perplexity workflow sends two related queries to a local provider, renders
the returned rich search cards, checks source URLs and snippets, and reloads the
conversation to verify those cards persist.
The skill workflow loads native instructions and resources, checks the promoted
model at the fixture provider, and verifies rendered Unicode instructions survive
a conversation reload.
The sandbox workflow writes and reads a conversation file through the native
tool, then publishes its bytes through the actual internal Next.js endpoint to
Redis and S3. It checks download-link repair, exact Unicode download bytes,
persistence after reload, private-marker removal, unauthenticated rejection and
denial of another owner's published artifact.
The weather workflow calls the native NWS tool through real DNS and TLS in a
disposable network namespace. It checks complete and partial results, preserved
units and Unicode location names, forecast links, reload persistence, and Stop
disconnecting an outstanding alerts request. Byte relays connect the backend to
the existing loopback model, Redis, S3, publisher and Milvus peers; no host public
address or route changes and no production network-check bypasses are used.
The loopback fixture control
uses the candidate backend port plus one; it is not an application endpoint.
Use the candidate suite for backend integration and the default mock suite
for isolated browser behavior.

## Responses accumulation

Select a built backend image, a built Switchyard binary with the native snapshot
patch, and an explicit native Responses route file. From `frontend/`:

```bash
E2E_RESPONSES_IMAGE=daedalus:local \
E2E_RESPONSES_GATEWAY_BINARY=/absolute/path/to/switchyard-server \
E2E_RESPONSES_ROUTES=/absolute/path/to/routes_openai.toml \
npm run e2e -- --project=chromium
```

The suite starts its own loopback provider and gateway, composes included profiles
with the selected Switchyard checkout's renderer, redirects a temporary copy
of the routes to that provider, disables classifier tokenization for the
synthetic judge, and runs the backend image on the host network. It uses the same
disposable Redis, object store, Next server, worker and TLS/WebSocket proxy as the
other browser suites. No provider credentials or production endpoints are used.

Shared Rust fixtures exercise multi-item/part text, Unicode, snapshot extension,
shortening and empty corrections, interleaved output, refusal and terminal-only
output. Browser assertions include visible corrections during generation, final
text and reload. The official SDK checks streaming/unary `/v1/responses`, usage,
and failed/incomplete/truncated streams. Runtime tests separately verify tool
execution and encrypted reasoning continuation. See the
[accumulation contract](../../docs/responses-accumulation.md) for rollout order and
supported scope. Set `E2E_SKIP_BUILD=1` only after rebuilding the frontend, worker
and WebSocket server for the current source.
