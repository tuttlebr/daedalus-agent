# Daedalus Frontend

Next.js 15 frontend for Daedalus. It owns authentication, browser chat
orchestration, multimodal uploads, conversation persistence, real-time updates,
and PWA behavior on top of the Rust agent runtime and Python leaf tool service.
See the [current architecture](../docs/architecture.md) for backend ownership.

## What It Does

- Renders chat, conversation history, settings, Create, Autonomy, and help
- Derives user identity from Redis-backed sessions identified by an opaque `sid` cookie
- Enqueues chat and document-ingest jobs on a durable Redis Stream
- Runs backend streams in a dedicated worker with leases, heartbeats,
  cancellation, bounded reclaim, and graceful drain
- Publishes live tokens and status through Redis Pub/Sub and a WebSocket
  sidecar, with authenticated HTTP polling as recovery
- Streams document bytes through multipart upload into S3-compatible object
  storage while keeping only owner-scoped metadata and object references in
  Redis
- Retrieves authenticated Milvus collection metadata from the backend instead
  of deriving collection names in browser-facing code
- Runs as a PWA with an offline shell and interrupted-job recovery

## Chat History Persistence

Saved conversations and imported history remain in Redis until explicitly
deleted. They have no automatic seven-day expiry. History reads reconcile
owner-authorized conversation records with legacy history copies, removing old
TTLs from surviving records as they are read. Worker completions therefore stay
visible even when the legacy history list is missing or stale.

Imports merge atomically without the former 50-conversation/100-message
truncation. Storage failures return an error rather than acknowledging an unsaved
history. Existing Redis persistence must be retained across deployments; this
migration cannot recreate records whose contents have already expired. Recover
those only from preserved backups after checking current ownership and explicit
deletions. Browser caches, the selected-conversation pointer, jobs and uploaded
media retain their separate cache/retention policies. Saves are checked against
a server-issued revision; see [RELIABILITY.md](RELIABILITY.md).

The sidebar searches titles and message text in the signed-in user’s loaded history.
A message match shows an excerpt. Selecting it opens the newest matching message,
including older imported messages that have only a position in the conversation.

### Settings and memory

Open **Settings** at the bottom of the sidebar. On a phone, open conversation
history from Chat first. Appearance and Reduce transparency apply immediately.

To delete all saved facts and sources for your account, choose **Clear all memory**,
type `DELETE ALL MY MEMORIES` and select **Confirm clear**. Chat history remains
available. Future chats can save new memories. **Clear Conversations** in the
sidebar manages chat history separately.

Expand **Advanced** to open **Memory Center** for individual facts, sources,
profile imports and procedures. **Connections** contains Google Workspace
authorizations and API keys.

### Personal procedures

Choose **Save as procedure** on one of your messages. Edit the instruction and
enter a phrase that should trigger it, such as “morning briefing”. Future saved
chats for your account use the instruction when your request includes that
phrase. In **Settings → Advanced → Memory Center → Personal procedures**, you
can edit the instruction or its trigger, undo a change, or remove it.
Procedures live in the frontend’s Redis store and work on installations
without a separate memory service.

**Prepare shared proposal** previews the instruction and its source reference.
The downloaded observation enters the repository’s skill review process when
a maintainer imports it. [Capture and review a proposal](../tools/skill-capture/README.md).

### Use a website from a saved automation

See [Check a website](../docs/autonomy.md#check-a-website) for private
sign-in, temporary access and the scheduled browser controls. The owner relay
looks up the saved task for every command. A user-supplied task ID does not
select a chat or supply a browser session.

### Use a website in Chat

Describe the task and include the site address if you know it. For example,
“On the workshop page, choose Friday, check Indoor only and tell me what’s
available.” The agent can follow links, use menus, fill ordinary fields and
read the result. Each chat has its own Firefox tab.

If you want the agent to send a request, tell it which site and details it
may use. A site can read entries as soon as the agent fills them. For a
listing removal, check the listing first and share only the information the
site needs. Keep passwords and codes in [Website sign-in](#website-sign-in).

The agent can send a form directly when you ask it to. If you want to
check the form first, say “Show me the final step before sending.” Choose
**Review website action** above the message box. Check the site, any
separate destination, the button or link and the
visible form fields. The preview lasts two minutes. **Approve once** clicks
that control and asks the agent to read the page. The site controls what
happens next. Check for a receipt or a remaining step such as email
verification. **Cancel action** closes the tab.

If the result is unclear, ask the agent to check the site before trying again.
If the form changed or the review expired, ask it to prepare a fresh review.

Firefox waits briefly for automatic checks. If the site needs you, choose
**Finish website check** above the message box. Check the address in the
private view, complete the step and choose **Return to agent**. For a
click-only check you can share the current page with the agent. If you
type privately, sign in or change sites, the agent gets a clean tab with
the site’s cookies. Check the note above the buttons before returning
control. **Hide** keeps the view private. **Discard tab** closes it.

### Website sign-in

Ask the agent to open the HTTPS login page and say what you want it to
do after sign-in. Choose **Website sign-in** (the key beside the message
box). If the chat has no open tab, enter a public address such as
`example.org/login` to open the site in the sandbox. Leave out query
parameters, fragments and private login links. Firefox runs in the sandbox.
You can use your usual browser for Chat.

Check the displayed site address. Enter your username and password in the
dialog and choose **Sign in and continue**. Keep passwords and codes out of
ordinary messages, which enter chat history.

For a standard HTTPS form, the worker posts directly to the displayed
origin. Some sites handle sign-in with JavaScript. Chat asks for permission
to use the site's own form on each attempt. Its scripts and sign-in provider
can receive both fields. Only accept if you trust the site. Allow 10 to 15
seconds for the site to respond.

The form expires after two minutes. Each attempt starts with empty fields
and a fresh key. **Check again** checks the current tab without repeating
a submission.

If Chat reports too many requests, wait a moment. In private view, choose
**Refresh** to check the last page or **Reconnect** if there is no image.
For a sign-in form, choose **Check again** to get a new form. Chat never
resubmits your details automatically.

#### Finish privately

If sign-in needs another step, Chat opens the private view and keeps the
agent paused. You can also choose **Open private view** from the start.

1. Check the address above the page. The site's scripts and sign-in provider
   can read what you enter. Use **Zoom** for small controls.
2. Select a field on the page and enter the value below it. For a password,
   choose **Fill password**. A fixed row of dots means the field contains
   something. **Password filled** confirms the field kept exactly what you
   entered. Click the site's sign-in button.
3. If the site asks for a code, use **Fill code** and follow the site's
   instructions. Chat can select a single verification field for you.
   Use **Keyboard** for Tab or Enter. The page can update while you wait.
   Choose **Refresh** to check it again.
4. When you see your account on the original site, choose **Return to agent**.
   The agent checks access in a clean tab with the site's cookies. It can
   read account information on signed-in pages.

**Hide** leaves the agent paused. Reopen the key in the same chat to resume.
**Discard tab** clears the session without sending a message. The worker
closes idle tabs after five minutes and all tabs after 30 minutes. The site
may still count a session as active after the tab closes.

Use Chat over HTTPS with the interactive browser worker. Private entry
supports the main page and a selected field embedded by the same origin.
Cross-origin embeds, separate windows, passkeys and sites that depend on
local storage can prevent sign-in or handoff.

## Runtime Model

The frontend deployment uses `scripts/start-runtime.js` to run Next.js on port
`3000` and the WebSocket server on port `3001`. A separate deployment runs
`stream-worker.js` from the same image. The nginx proxy sends `/` and `/api/*`
to Next.js and `/ws` to the WebSocket server.

The normal chat path is:

1. `POST /api/chat/async` authenticates the caller, validates and bounds the
   request, probes and selects a backend pod (`GET /health`), writes job state
   including the selected pod, then stores the model payload and appends the
   job ID to a Redis Stream in one Redis commit.
2. The dedicated worker claims the entry, acquires a per-job lease together
   with the job's status, request, start evidence, stop signal and payload in
   one Redis call, and opens `/v1/chat/completions` or the document-ingest
   stream against the pod the submit route selected; it re-selects a pod only
   when reclaiming a job.
3. The worker persists status and publishes live events; token deltas that
   arrive within 25 ms share one event. Finalization saves the answer, then
   releases the conversation and chat slot, publishes completion and queues
   the turn for memory retention in one Redis commit. The browser consumes
   WebSocket events as the primary channel and also polls
   `GET /api/chat/async?jobId=...` — once at submit for immediate status, then
   on a slow safety-net interval in case push delivery is lost. It polls at
   the ordinary 3 s (5 s on phones) cadence while the socket is down or after
   the server refuses one of the job's subscriptions, and reads every tracked
   job once when the app returns to the foreground. A Stop that loses the
   race to completion shows the completed answer, not a stopped one.
4. `DELETE /api/chat/async?jobId=...` records a durable cancellation flag
   that the worker observes even when the API and worker run in different
   pods, and asks the backend to cancel a running job. The worker that owns a
   queued or running job finalizes it as stopped; the route finalizes only a
   job that no worker owns. `DELETE /api/chat/async?submissionId=...` stops a
   submission by the ID the browser chose before `POST`, including one whose
   job has not been queued yet.

If a worker dies before backend execution starts, another worker may reclaim
the entry. If it dies after backend execution starts, the replacement fails the
job closed instead of replaying potentially mutating tools.

The Create image path is independently job-based:

- `POST /api/images/jobs` accepts a generate or edit request and returns a
  `jobId`
- `GET /api/images/jobs?jobId=...` returns progress, partial images, output IDs,
  and errors
- `/api/images/history` persists restorable jobs and can purge unreferenced
  generated assets when requested
- `/api/generated-image/:id?download=1` streams an authorized original asset;
  `?thumbnail=1` serves a 400-pixel JPEG that the first request stores on the
  image record, so later thumbnail reads skip the original

## Development

Use Node.js 22.

The commands below run from `frontend/`. `npm run dev` starts the Next.js server
on port 5000; it does not start Redis, the agent backend, or the stream worker.
Use the [local setup](../README.md#local-setup) first to learn the complete
request path. For a host-side dev server, supply login settings in
`frontend/.env.local`, set `DEPLOYMENT_MODE=local`, and use
host-reachable backend and Redis URLs (`BACKEND_HOST=127.0.0.1`,
`BACKEND_PORT=8000`, and a `REDIS_URL` matching your Compose Redis credentials).
For live updates through the local stack, set
`NEXT_PUBLIC_WEBSOCKET_URL=ws://localhost:8080/ws`. Keep the Compose stream worker
running against that same Redis instance. Set
`NEXT_PUBLIC_BASE_URL=http://localhost:5000` for the dev server.

```bash
npm ci --legacy-peer-deps
npm run dev
npm run lint
npx tsc --noEmit --incremental false
npm run coverage
npm run build
npm run e2e
```

`npm run dev` starts only Next.js on port `5000`. It does not start Redis, the
backend, object storage, the WebSocket sidecar, or the durable stream worker.
Use the root Compose stack for an integrated local environment. The E2E command
builds the production frontend and starts isolated Redis, SeaweedFS, mock
backend, stream worker, WebSocket, and Next.js processes automatically.

## Appearance

Daedalus adapts [Apple's materials guidance](https://developer.apple.com/design/human-interface-guidelines/materials)
to the web. Apply `app-chrome` once to a navigation group, floating toolbar
or composer. Each group shares one backdrop. Use `app-card` for reading
surfaces. Conversation menus, Create popovers and dialog bodies have solid
backgrounds so text beneath them stays out of the way.

`styles/appearance.css` defines the colors and materials. Start with an
opaque fill and enable translucency and blur together. The sidebar has a
denser tint for history labels. Keep reflections in the background so they
leave hit targets and focus rings clear. Change foreground and fill together
when switching appearance.

Settings and the sign-in page offer System, Light, Dark and a separate Reduce
transparency switch. Glass stays opaque without filter support and when
reduced transparency, increased contrast or forced colors are active.
Reduced motion disables decorative animation. Keep keyboard focus,
44px touch targets, safe-area insets, and enlarged text usable when adjusting
these styles. `e2e/tests/hig-design.spec.ts` covers the shared appearance and
accessibility behavior across desktop, phone, and tablet layouts.

## Updating branding icons

Replace the PNGs in `public/icons/` and `public/favicon.png`, then rebuild and
publish/deploy the frontend image through the normal release process. Starting
`next dev` or `next build` automatically hashes the PNG bytes and updates the
shared `generated/branding.ts` map, manifest icons and shortcuts, offline page,
and service worker. URLs use `?v=<content hash>`; no manual version increment is
needed. The manifest URL changes with its contents while its app identity stays
stable.

The build uses `public/favicon.png` to generate two opaque 180 × 180 Apple
touch icons. `pages/_document.tsx` embeds the PNGs in the HTML so the iOS
Home Screen installer can read the wing without fetching an image. The single
`apple-touch-icon` link starts with the light icon. Before React loads, the
page selects the saved appearance or follows the device. `useTheme` keeps
that link current when the appearance changes. The manifest and direct
requests for `/apple-touch-icon.png` or `/apple-touch-icon-precomposed.png`
still use the light PNG.

To check an iPhone installation, open Daedalus in Safari over trusted HTTPS.
Choose the appearance, then use Share → Add to Home Screen. Check for the wing
in the preview and on the Home Screen. If an old installation still shows a
letter, add a second copy and verify it before removing the old one.

During an already-running development session, run `npm run branding` after
replacing an icon (or restart the dev server). Keep the generated source changes
with the PNG changes in Git. Do not edit the generated map or worker branding
block by hand. Building locally does not update the deployed image.

The worker moves to a new precache when branding changes, revalidates legacy
icon URLs, and refreshes entries in the same cache it reads. Content-hashed
`/_next/static/` assets are served cache-first without revalidation; a worker
restarted by the browser finds the installed app-shell chunks from the precache
itself, so the offline shell keeps its scripts. Browser pages use the new URLs
on their next load after deployment.

## Important Environment Variables

The frontend reads runtime settings from environment variables and Kubernetes
Secrets. Browser-visible `NEXT_PUBLIC_*` limits are compiled into the bundle.

| Variable                                                | Purpose                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `REDIS_URL`                                             | Sessions, conversations, attachment metadata, queue, leases, and job state        |
| `BACKEND_HOST`, `BACKEND_NAMESPACE`, `BACKEND_API_PATH` | In-cluster backend routing                                                        |
| `DAEDALUS_INTERNAL_API_TOKEN`                           | Trusted frontend and worker calls to the backend                                  |
| `SESSION_SECRET`                                        | Deployment compatibility setting; current session authentication does not read it |
| `AUTH_USERNAME`, `AUTH_PASSWORD_HASH`, `AUTH_USER_*_*`  | Single-user or multi-user entries; bcrypt hashes require cost 12 or greater       |
| `NEXT_PUBLIC_UPLOAD_*`                                  | Build-time browser upload and batch limits                                        |
| `DOCUMENT_UPLOAD_MAX_MB`                                | Raw multipart document limit, capped at 200 MiB                                   |
| `DOCUMENT_UPLOAD_MAX_CONCURRENT_PER_USER`               | Atomic in-progress document upload slots, default `2`                             |
| `DOCUMENT_OBJECT_*`                                     | S3-compatible endpoint, credentials, bucket, prefix, and retention contract       |
| `STREAM_WORKER_*`                                       | Worker concurrency, lease, heartbeat, reclaim, drain, and probe tuning            |
| `NEXT_PUBLIC_WEBSOCKET_URL`, `WS_*`                     | Browser WebSocket endpoint and sidecar bounds                                     |
| `DAEDALUS_COMPAT_API_ENABLED`, `DAEDALUS_PUBLIC_URL`    | Opt-in OpenAI/Anthropic compatible API and the origin used in its links           |

Default browser file bounds are 30 MiB per image, 75 MiB per video, and 200 MiB
per document. Image limits use the actual raw file
size, and edit derivatives preserve the source's full pixel dimensions; the
image route reserves separate parser/proxy room for base64 JSON framing. Video
keeps a client-side overhead reservation, while documents use raw multipart
bytes. Server routes enforce their own decoded or raw limits, so changing a
public limit also requires checking the corresponding API and proxy limit.

WebKit document uploads read the selected file into an in-memory Blob before
sending multipart data to avoid its disk-backed File serialization bug. This
adds a local read and memory proportional to the file size on Safari and iOS
browsers; other engines send the File directly. Size admission runs before the
copy, cancellation is checked before sending, and the server still verifies the
exact request and file lengths. An unreadable or incomplete local file asks the
user to select it again.

Document objects are temporary. Configure the selected bucket with lifecycle
expiration for `DOCUMENT_OBJECT_PREFIX` whose retention matches
`DOCUMENT_OBJECT_EXPIRY_SECONDS`, which defaults to seven days. Redis metadata
and object metadata carry the same expiry, but bucket lifecycle is the
authoritative cleanup for orphaned objects.

Local Compose uses the pinned SeaweedFS S3 endpoint at `object-store:8333` and
applies the seven-day prefix TTL during startup. Production stays
provider-neutral through `DOCUMENT_OBJECT_*`.

See [`../.env.template`](../.env.template), [`env.example`](env.example), and
the [operations reference](../docs/operations.md) for the complete deployment setup.

## Key Areas

| Path                                   | Responsibility                                                      |
| -------------------------------------- | ------------------------------------------------------------------- |
| `pages/api/chat/async.ts`              | Authenticated submission, status polling, and cancellation          |
| `server/chat/submission.ts`            | Admission and queueing shared by browser and API submissions        |
| `server/compat/`, `pages/api/v1/`      | OpenAI/Anthropic compatible API (`docs/compatibility-api.md`)       |
| `server/apiKeys.ts`                    | User-bound API key verifiers, rotation, and revocation              |
| `server/chat/streamQueue.ts`           | Redis Stream enqueue, claim, lease, and acknowledgement primitives  |
| `server/chat/streamWorker.ts`          | Durable execution, reclaim policy, cancellation, and drain          |
| `server/chat/streamReader.ts`          | Bounded backend stream parsing and live-event persistence           |
| `server/chat/mcpApproval.ts`           | Exact interactive MCP approval exchange and credential issuance     |
| `server/chat/streamState.ts`           | Append-only response deltas and normalized intermediate-step state  |
| `server/documentObjectStore.ts`        | Signed S3-compatible object operations                              |
| `server/multipartDocument.ts`          | Bounded streaming multipart parser                                  |
| `pages/api/session/documentStorage.ts` | Owner-scoped document upload, retrieval, and deletion               |
| `server/milvusMetadata.ts`             | Authenticated and schema-validated collection metadata client       |
| `pages/api/milvus/collections.ts`      | Session-protected metadata API for the browser                      |
| `server/autonomy/store.ts`             | Redis-backed autonomous-agent state                                 |
| `ws-server.ts`                         | Authenticated Redis Pub/Sub to WebSocket sidecar                    |
| `hooks/useAsyncChat.ts`                | Browser job lifecycle, live subscription, polling, and recovery     |
| `utils/app/conversation.ts`            | Revision-checked saves, selection pointer, cross-device notices     |
| `e2e/`                                 | Production-build browser harness with real Redis and object storage |

## Testing And Verification

- `npm test -- --run` runs Vitest once
- `npm run coverage` runs the instrumented suite and enforces regression gates
- `npm run lint` runs Next.js ESLint checks
- `npx tsc --noEmit --incremental false` runs a clean type check
- `npm run build` produces the standalone production bundle and injects the PWA
  precache manifest
- `npm run e2e` runs login, streaming, cancellation, multipart upload, approval,
  WebSocket outage, and disconnect-recovery flows in Chromium

The E2E runner removes its Compose services and volumes unless
`E2E_KEEP_SERVICES=1` is set. Set `E2E_SKIP_BUILD=1` only when the production
artifacts are already current.

## Related Docs

- [Project README](../README.md) for local setup
- [Operations reference](../docs/operations.md) for the full deployment
- [`pages/api/milvus/README.md`](pages/api/milvus/README.md) for the collection
  metadata trust boundary
