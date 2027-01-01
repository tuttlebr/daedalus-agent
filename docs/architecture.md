# Architecture and adaptation

You can trace a chat request with the [local chat setup](../README.md#local-setup).
For the toolchains and tests needed to change it, see
[development and checks](../CONTRIBUTING.md#development-and-checks).

The [separate connector policy](connector-permissions.md) is disabled by
default. Its isolated clients use a local permission service for interactive
tools, saved jobs and chat retention. The following path describes the
standard configuration.

## Request path

The browser connects to the Next.js application and its authenticated WebSocket
server. Redis owns queued jobs, streamed output, conversation history, and
approval records. The stream worker calls the Rust backend's
`POST /v1/chat/completions` endpoint.

```mermaid
flowchart LR
    Browser -->|HTTPS / WebSocket| Frontend[Next.js + WebSocket server]
    Frontend --> Redis[(Redis: jobs, leases, streams, history)]
    Redis --> Worker[Stream worker]
    Worker -->|SSE + authenticated control| Rust[Trusted Rust backend]
    Rust <-->|optional private broker| Loop[OpenShell Agent worker]
    Rust --> Gateway[Switchyard or configured model endpoint]
    Gateway --> Provider[Answering model provider]
    Rust --> Context[Context: embeddings, Milvus, reranker, ingestion]
    Rust --> MCP[Context infrastructure MCP + other MCP servers]
    Rust --> Sandbox[OpenShell commands and durable experiments]
    Rust --> Services[External Hindsight, weather]
    Rust -->|loopback, authenticated| Python[Python leaf tools + image API]
    Python -->|standalone render-html via v1| Preview[One-use offline WebKit pod]
    Python -->|signed actions| Firefox[Independent Firefox service]
    Autonomy[Python autonomous worker] --> Rust
```

1. The frontend authenticates a submission and reserves a per-user slot in Redis.
2. A stream worker claims the queued job and opens an SSE request to the backend.
3. The Rust loop requests model turns and selects tools. The reference
   site runs it in an offline OpenShell worker. The backend mediates
   model access and authorizes each call. It invokes native tools or delegates
   to its Python service. Generated code runs separately from the loop.
4. The stream worker persists output in Redis and publishes live events to the browser
   through WebSocket, with authenticated HTTP polling for recovery.

The chat activity indicator shows **Queued** until the backend accepts the
worker's request with successful streaming response headers. The worker then
persists and publishes the streaming status immediately, including while
backend preparation or model reasoning produces no visible output. This
transition reports execution progress; it does not imply the first answer
token has arrived. Backend selection runs at most three health probes at a
time per submission and cancels the remaining probes when a healthy pod responds.

The browser reconciles live tokens with job snapshots before updating the
conversation. Chat batches Markdown parsing and reveals new text between
batches on animation frames. Reduced motion skips that pacing. Scrolling up
pauses following until the reader jumps back to the latest message. Code
streams as source, with highlighting, diagrams and HTML previews applied to
the finished answer. Stop, errors and completion use the received text even
when the last few characters have yet to appear on screen.

Applications that speak OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages
enter the same path through opt-in, API-key-authenticated `/v1` routes on the
frontend. They share step 1's submission service, limits and queue; see the
[compatibility API](compatibility-api.md).

The diagram includes optional integrations. The local configuration needs only
the browser, frontend, Redis, worker, backend, and model endpoint; Compose also
starts object storage. See [capability requirements](#capability-requirements)
for the rest.

The runtime rejects an enabled or malformed legacy `workflow.context_isolation`
setting at startup. Remove that retired setting from workflow configuration;
an explicit `enabled: false` remains accepted for existing deployments.

Redis makes chat admission, queue ownership, streamed output and finalization
recoverable. The backend owns the active request and, in isolated mode, the
connection to its OpenShell worker. Redis cannot resume either process.
A stream worker that loses its lease aborts its request. Reclaim never resubmits a
backend request that may have started (a start marker, streamed output, a
chat job's status past `pending`, or document-ingestion progress the backend
reported). It preserves completed output and reports
interruption, or the user's Stop, instead of risking duplicated external
actions. There is no durable checkpoint/resume of an in-flight Rust agent. See the
[long-running workflow guide](long-running-workflows.md) for scheduling,
context bounds and measurement commands.

Finalization saves the conversation, then records that save, releases the
conversation and chat slot, clears streaming state and publishes completion in
one Redis commit, so a guard is never released before the save is recorded.
The conversation write atomically verifies the finalizer's current lock token,
so a delayed owner whose lock expired cannot overwrite a later turn.
The same commit queues a completed turn for memory retention; the stream worker
sends it afterwards with bounded retries, and neither completion nor the next
turn waits for the memory service. Retention polling continues while all chat
execution slots are occupied, with at most one retention poll in progress.

**Settings → Clear all memory** sends the typed confirmation through
`POST /api/memory/memories/clear`. The proxy takes the user from the session.
The runtime clears that user's memory and caches. Chat history stays intact.

**Settings → Advanced → Memory Center → Import profile JSON** previews the
file in the browser. Each item in `entries` needs a unique `label` and a
`memory` string. The
default `append` mode queues the entries and can update matching labels.
With `mode` set to `replace`, the user must confirm removal of earlier
profile imports. The runtime waits for retention before removing those
imports. The authenticated session determines the account. After an
unconfirmed response, check Memory Center before submitting the file again.

The autonomous worker schedules calendar, game lighting, cluster maintenance,
continual improvement and custom checks for the primary account
(`autonomousAgent.userId`). Additional accounts in `autonomousAgent.personalUsers`
can opt into custom checks with operator-selected tools. Each account has its
own serial loop, lease and `autonomy:<user>:charter:*` Redis state. The worker
never consumes the retired research queue, feed or workspace notes.
A fenced transaction reserves each action before backend dispatch; unknown remote
outcomes are recorded for reconciliation. Game activations are not replayed.
The dashboard shows current work and the latest public result per area or custom task.
The client treats `autonomy_status` as a signal to refresh the authenticated view.
Opening a result in chat saves a bounded snapshot for that account. The server
disables tools on follow-ups using the stored discussion. See
[autonomous charter operations](autonomy.md).

Autonomous requests carry the authenticated user identity, a task capability
boundary, a tool budget and `autonomy_output_schema`. The Rust runtime limits
initial and discovered tools to the responsibility or the custom rule's
selected operations and supporting tools. It checks permissions again at
dispatch. At the call limit, only the report tool remains. The runtime exposes
`submit_autonomous_result` for that run and validates the final arguments.
Completion must be submitted alone after the action's tools finish. A premature
attempt to finish after a write can still use scoped read-only tools to check
the affected services. Once those checks finish, only reporting remains.
For charter tasks, the runtime also calls the authenticated Python
`/runtime/v1/autonomy/validate` endpoint before terminal publication. It uses the
worker's `CharterOutput` model, including date, source, evidence and identity
validators that JSON Schema cannot express. The runtime supplies `task_kind`
so the validator can reject observations outside that task during correction.
Older callers still receive only the `problem` field. Older validators ignore
the query parameter. When only the public note is invalid, `summary_only`
preserves the findings through correction. A missing, blank or non-text note
requires a replacement. An optional `fallback_summary` can replace an oversized
result after correction ends for a [verified read](autonomy.md#fallback-notes).
The runtime checks the caller's schema again before publishing. Validation
service failures fail closed.
On the first report validation error, the runtime sends the worker
an `autonomy_report_correction` stream event with reason `summary_format` or
`report_validation`. The worker saves that category separately from the
model's report, even on eventual success. Older workers ignore this event.
Older runtimes still supply the terminal report failure when available.
[Later checks](autonomy.md#how-scheduled-work-learns) use this record to
select guidance. The worker checks the result against current state in a fenced transaction.
A rejected batch leaves existing work intact. A fresh transaction records
the failed or uncertain attempt without dispatching another tool. The worker
logs `run_committed` with the saved status and backend run ID after commit.
Existing user Google MCP grants
can be refreshed noninteractively; unavailable grants do not open consent flows.

Each authenticated user can submit up to five chats concurrently across tabs
and frontend instances. Redis atomically reserves a slot before enqueueing,
including pending jobs, and the owning worker renews that reservation while
running. Finalization and failed submission release it. The reservation stays
provisional for two minutes until the job's records are written, so a
submitting process that stops before queueing cannot hold a slot longer; the
next turn in that conversation also recovers it. A run awaiting OAuth
keeps its slot; if its stream ends first, the job ends with an error that keeps
its streamed output.
Separate conversations run independently; each conversation retains one active
response.
The Rust service also enforces five interactive runs per user within its process.
Scheduled autonomy runs, which carry the trusted `autonomy` execution scope, use a
separate per-user pool there, as they do not consume the frontend's chat slots;
the process-wide limit of 64 runs still applies. Each
stream worker has five execution slots by default. The production values run
two workers, giving both configured accounts capacity for five concurrent chats.
Redis admission applies across workers. The frontend displays the limit only
when a sixth submission is rejected.
Activity text, tool categories and accessibility announcements are scoped to
their conversation, so background runs cannot replace the selected chat's
indicator or clear it when another run completes.

## Cooperating repositories

The minimal chat setup calls a provider directly. A full installation can
connect the Agent to the other five Daedalus repositories.

| Owner               | Responsibilities                                                                          | Agent boundary                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Daedalus Agent      | Authentication, queue, agent loop, tool authorization, user scope, result publication     | Calls the configured model endpoint and service APIs                            |
| Daedalus Switchyard | Automatic routing, explicit aliases, provider transport and model streaming               | Model requests and continuations only                                           |
| Daedalus Sandbox    | OpenShell commands and offline checks, separate exploration v2 jobs and durable artifacts | Direct authenticated execution calls; agent publishes collected artifacts       |
| Daedalus Context    | Curated ingestion, Milvus, embedding/reranking and infrastructure MCP services            | Direct retrieval, ingestion and MCP calls                                       |
| Daedalus Hindsight  | Durable memory API, database and adapted upstream images                                  | The Agent derives a bank from the authenticated user and calls the API directly |
| Daedalus Dynamo     | Local inference gateway, model recipes and serving workers                                | A Switchyard target can use the shared gateway or a model's frontend Service    |

Context can deploy the sibling Hindsight checkout. It also supplies ingestion,
embedding and storage services for private uploads. The Agent controls which
user can access an upload and when it is removed.

Interactive preparation shares one deadline across the session brief, page
reads and raw recall. Completed evidence from the authenticated user reaches
the next model call even if another read times out. Questions about past
events, recent corrections and current personal preferences can start fact
recall alongside page search. Other queries start recall only if the pages
supply no usable evidence. If the bank is configured and creation of a
missing page returns a server error, interactive preparation can still read
existing evidence. The failed bootstrap keeps its retry backoff.

The Rust runtime and Python adapter share
[page selection rules](../builder/nat_helpers/src/nat_helpers/hindsight_page_rules.json).
For a recognized task such as delivering a report, the search can return ten
candidate titles. The Agent keeps the highest ranked task result and reserves
one of the two reads for the relevant page if its title matches uniquely.
Missing or ambiguous titles leave the ranking intact. Ordinary requests ask
for two candidates. Page selection cannot grant permission or override a
current instruction.

A narrow question about current delivery, briefing, communication or
infrastructure preferences can use a single authenticated read. The Agent
passes a topic and a literal `project:slug` or `task:slug` from the request,
defaulting to `global`. Hindsight resolves a unique, fresh page inside that
bank. On an ambiguous, stale, missing or slow result the Agent uses ordinary
retrieval. Tasks still get the highest ranked task page. History also gets
fact recall.

An explicit `add_memory` write can carry `metadata.preference_key` and
`metadata.preference_scope`. The key identifies a single preference such as
`documents.format`. A new value replaces only the same user's matching slot.
Use `preference_action=revoke` to withdraw it or `preference_expires` for a
Unix expiry time in seconds. A scoped value takes priority over a global
one while active. The Agent reads the projection on each matching request
so a stale brief cannot decide the current value. Prior instructions stay
available as historical evidence. The authenticated application and its
approval checks retain authority over actions.

Automatic fact recall asks Hindsight to rerank at most 64 candidates within
the low budget. It keeps the 600-token response budget and all three fact
types. The Agent keeps up to six nonempty facts, skips duplicate IDs and
passes event dates separately from the date of mention. Corrections apply
within their stated scope. A correction can appear late in a consolidated
observation. Fit the facts to the combined 6,000-character payload after
shortening the brief and page excerpts, without a separate 1,000-character
cutoff. An explicit search for the health policy of a briefing keeps its
original terms and result count. Whole editions still expand to cover the
reader's interests. Reflection and background generation keep their defaults.

After an explicit memory tool write, fact edit, invalidation or deletion,
the Agent changes the user's Redis generation. Older session briefs are
ignored across conversations and a reflection already in progress cannot
repopulate them. This update has a 250 ms budget. If Redis is unavailable,
the Agent logs the failed invalidation and preserves the successful write.
Routine background turn retention leaves the brief generation alone.

Each page has a 1,800-character allowance. On a longer Markdown page, the
Agent looks for topic headings that share words with the question. It keeps the
page introduction and whole matching sections, including their nested
exceptions, when they fit. Broad history summaries, ambiguous outlines and
pages without a fitting match use the beginning of the ranked page.

A curated search resolves a domain to a collection alias, embeds the query with
the query role, searches Milvus, optionally reranks, and returns passages and
source metadata to the agent. The next model round carries that tool result
through Switchyard. Sandbox results follow the same continuation boundary;
Switchyard does not execute tools or proxy context/sandbox service calls.

Keep the ingestion and query embedding model/revision, role templates, dimension,
normalization and truncation compatible. Equal dimensions alone do not establish
a shared vector space. The context stack's topology, RAG schema, collections and
environment contracts are the authority for service configuration. Its generated
agent environment supplies non-secret endpoints and readiness settings; merge
these into the selected agent deployment and provision credentials separately.
See [runtime configuration](operations.md#runtime-configuration) for precedence.

Reranker failures preserve the retrieved order, and so does a reranker that
cannot answer before the search deadline: the Rust retriever stops waiting
shortly before that deadline and returns the vector order. Curated results cite
an ingested source object by its `source_id`. Native retrieval uses `/rerank`
with raw logit scores; NIM-compatible clients use `/v1/ranking`. Do not interpret
these scores as probabilities or add a probability cutoff. Readiness, successful
ingestion submission, searchable content and a correct cited answer are separate
checks. A failed refresh can leave existing collections searchable while new
content remains unavailable.

## Code map

| Path                                                        | Responsibility                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`frontend/`](../frontend/README.md)                        | Next.js UI and APIs, Redis job queue, stream worker, WebSocket sidecar       |
| [`builder/runtime/`](../builder/runtime/)                   | Rust agent loop, public backend APIs, native tools, provider and MCP clients |
| [`builder/daedalus_runtime/`](../builder/daedalus_runtime/) | Python tool service, supervisor, and remaining adapters                      |
| [`backend/`](../backend/)                                   | Workflow YAML; `local-chat-config.yaml` is the starting point                |
| [`protocol/`](../protocol/README.md)                        | Shared schemas and generated Rust, TypeScript, and Python types              |
| [`skills/`](../skills/AGENTS.md)                            | Agent instructions, loaded only when configured                              |
| [`helm/daedalus/`](../helm/daedalus/README.md)              | Kubernetes resources and values                                              |
| [`scripts/`](../scripts/), [`Makefile`](../Makefile)        | Validation, release, and development commands                                |

## Capability requirements

The home integration example is [tool-calling-config.yaml](../backend/tool-calling-config.yaml),
with environment settings in [.env.template](../.env.template). It includes
household-specific instructions, endpoints, and policies; select the parts you
need instead of switching your local setup to the entire file.

| Capability                               | Additional requirements                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Image creation and analysis              | Configured image and vision providers                                                                                                       |
| Document ingestion and retrieval         | NV-Ingest, Milvus, compatible embeddings/reranking, and object-storage wiring                                                               |
| Durable agent memory                     | Hindsight service and credentials; enable the memory mode                                                                                   |
| GitHub, Google Workspace, or other tools | MCP endpoints, credentials or OAuth, and tool policies                                                                                      |
| Live website interaction                 | Browser worker, v1 sandbox credential, authenticated conversation and a configured vision tool                                              |
| Sandbox execution and generated files    | Compatible sandbox service, token, and artifact storage                                                                                     |
| Durable offline experiments and evidence | Exploration v2 service, grant-signing Secret, tool registration and artifact publication; see [sandbox exploration](sandbox-exploration.md) |
| Scheduled autonomous work                | Autonomous worker deployment, account identity, and non-interactive tools                                                                   |
| Tracing                                  | Phoenix or another configured tracing exporter                                                                                              |

Compose does not start these external integrations or the autonomous worker.
Credentials and reachable endpoints alone do not register tools: the workflow
must expose them. Runtime skills cannot grant access. The dispatcher lists
names and descriptions, then loads one self-contained procedure on demand.
Each procedure can request its own resources. Daily briefings receive their
four guides and runtime clock with the initial load.

## Where to change things

See [research workflows](research-workflows.md) for recoverable article output
and configuration-aware evaluation, including promotion criteria.

| Behavior                                                                 | Entry points                                                                                                                     |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Model/tool rounds, steering, retries and call binding                    | `builder/runtime/src/agent.rs`, `control.rs`, `provider.rs`                                                                      |
| Configuration, model profiles, native tool ownership and inbound history | `builder/runtime/src/config.rs`, `preparation.rs`                                                                                |
| Public API ownership and run deadlines                                   | `builder/runtime/src/main.rs` and its route modules                                                                              |
| MCP discovery, sessions, OAuth and approvals                             | `builder/runtime/src/mcp.rs`, `oauth.rs`, `authorization.rs`                                                                     |
| Recoverable output previews and exact retrieval                          | `builder/runtime/src/output.rs`, `output_retriever.rs`                                                                           |
| Remaining Python leaf tools and fallback preparation                     | `builder/daedalus_runtime/tools.py`, `service.py` and each tool package                                                          |
| Chat submission, admission, queue leases and recovery                    | `frontend/server/chat/submission.ts`, `cancellation.ts`, `frontend/pages/api/chat/async.ts`, `streamQueue.ts`, `streamWorker.ts` |
| OpenAI/Anthropic compatible API and API keys                             | `frontend/server/compat/`, `frontend/pages/api/v1/`, `frontend/server/apiKeys.ts`                                                |
| SSE reading, status persistence and finalization                         | `frontend/server/chat/streamReader.ts`, `streamState.ts`, `finalization.ts`                                                      |
| Scheduled charter responsibilities and autonomous work                   | `builder/autonomous_agent/src/autonomous_agent/worker.py`, `backend_client.py`                                                   |
| Enabled capabilities and deployment                                      | `backend/tool-calling-config.yaml`, `backend/local-chat-config.yaml`, `helm/daedalus`, `deploy.sh`                               |

Add native Rust tools in preparation and dispatch, with shared schemas and
service/built-image contracts. Remaining Python tools use the explicit factory
list in `daedalus_runtime/tools.py`; importing a package does not automatically
grant it access. Grant exposure in workflow YAML and preserve authenticated
identity, approval policy and cancellation when adding an integration.

To add one integration to an already working installation:

1. Copy `backend/local-chat-config.yaml` to a private workflow file. Point
   `BACKEND_CONFIG_FILE` at it for Compose, or pass `--backend-config` to the
   Kubernetes deployment command. Keep the clock as a baseline check.
2. Add the service's configuration under `functions` or `function_groups`, using
   the corresponding block in the full example as a reference. Supply its
   credentials in your private environment or scoped Kubernetes Secret. Add
   only the intended function or group names to `workflow.tools`.
3. Configure the service itself and its network access. For Kubernetes, use the
   [chart's credential and network settings](../helm/daedalus/README.md).
4. Recreate the local backend or use the [deployment procedure](operations.md#deploy-to-kubernetes).
   Check readiness, repeat the clock request, then make one read-only request
   that actually uses the new integration. Readiness alone does not prove a
   model can select and use its tools.

For changes to a tool implementation or provider, also run the applicable
[built-image checks](../CONTRIBUTING.md#development-and-checks).

## Runtime and provider boundaries

`builder/runtime` uses Rig for OpenAI Responses or Chat Completions, Tokio for
concurrency, and Axum for HTTP. Its application-owned loop controls model calls,
bounded tool batches, steering, cancellation, and terminal events. It never
executes a partial model tool call. Each run has a bounded, authenticated inbox;
duplicate command IDs are idempotent, and conflicting reuse is rejected.

When a handler rejects an HTTP/1 request before consuming its body, the runtime
responds with `Connection: close`. It does not drain the rejected upload or retry
the request. Fully consumed requests retain connection reuse; HTTP/2 keeps its
independent stream framing without connection-specific response headers.

Rust also owns YAML configuration, model/profile selection, inbound history budgeting,
automatic Hindsight context, tool-output compaction/cache writes and run state.
Its native clock and MCP clients need no Python tool service. Rust also owns
Google OAuth, exact-call approvals and per-user sessions.
Shared protocol types are generated for Rust, TypeScript and Python. The
[runtime compatibility guide](rust-migration.md)
describes the compatibility fixtures, remaining Python ownership and rollback.

Responses streams from compatible gateways may omit envelope metadata. The
runtime supplies missing sequence numbers and an unknown timestamp, and reuses
message IDs previously observed at the same output index. Content, tool call
identities, output indices, and completion status still pass Rig's validation.

Transient model stream failures use the configured bounded retry budget,
including Switchyard's in-stream upstream transport errors. Recovery retains
completed tool results and any answer text already streamed, asks the model to
continue without repeating that text, and discards tool proposals from the
failed response. A tool only runs after the whole model response completes.
JSON stream decoding failures share one recovery attempt per run with
unreadable tool arguments in an interactive continuation after successful
tools. Both use the configured model retry budget. Even valid sibling
proposals from a rejected batch are discarded. The model can issue a
fresh call with complete arguments. Normal authorization and validation
apply. An output limit that cuts off arguments can qualify for correction.
Missing call IDs, filters and other explicit failures remain errors.
Repeated malformed responses and exhausted transport retries return explicit
errors while preserving completed output.

The stream worker always requests SSE. A request without `"stream": true`
receives one Chat Completions object when the run ends. Its `finish_reason` is
the streaming terminal reason, such as `mcp_approval_required`, and approval,
OAuth and applied-steering events are kept in order in `daedalus_events`.
A failed run returns HTTP 502 with the streamed error message. Use streaming
for interactive runs: a non-streaming caller sees an OAuth prompt only after
the run ends.

When the provider streams private reasoning or tool arguments, the Agent
can send a content-free `model active` comment every 15 seconds. A quiet
run can still send `run active` comments to keep the client connection open.
Only decoded model events reset the [inactivity timer](operations.md#timeouts-and-tool-concurrency).
The local supervisor also tracks the last generated text, reasoning or
argument fragment for its interactive run deadline. A keepalive cannot
move that deadline.

Each model request includes an opaque `user` value for provider prompt-cache
affinity. It is a SHA-256 digest scoped to the authenticated user and conversation,
stable across model rounds, retries and later conversation
turns. If no conversation ID is supplied, the run ID supplies that scope. The
length-delimited hash excludes raw identities from the provider field and keeps
different users' conversations distinct. It is a routing hint, not an
authorization or cache-isolation boundary. Switchyard preserves this standard
field when translating Responses to Fireworks Chat Completions. Provider-specific
affinity headers are configured independently by Switchyard in
`llm_clients.*.extra_headers`. Selected profiles intentionally use a shared
`GLOBAL_SESSION_ID`; the Agent's per-conversation `user` value does not replace
that gateway setting. Neither value establishes user-data isolation.

The Rust provider wire sends the same conversation-scoped digest in
`x-switchyard-session-id`. Automatic calls to the `daedalus` gateway route also
carry `x-switchyard-task-id`, a separate digest of the authenticated user,
conversation and run ID. The Agent reads the target from
`x-model-router-selected-model` before consuming the stream. Later automatic calls
echo that gateway value in `x-switchyard-previous-target`. A reply body's
`model` field never supplies a target. The OpenShell host tracks the receipt
from its own HTTP connection and validates the prepared model on every round.

Switchyard's blended profile evaluates each request, including tool
continuations. It can escalate from the local `low` target to the hosted
`high` target. This can send tool results to OpenRouter. The sandbox adapters
report an explicit timing result for every operation. Both preserve the exit
code, truncation status, stdout and stderr.

Profiles with a task classifier reuse the served choice, including a
successful availability fallback, across retries and gateway replicas. A
retry before the first target arrives depends on the replica's task cache.
A new run has its own task ID. Provider affinity and per-attempt correlation
keep their separate scopes.

The workflow validates optional user choices against `model_profiles`.
The requested model name stays fixed during the run. A daily summary or
successful skill load may change the tools and instructions available to the
model. Switchyard decides how to route the resulting request. Scheduled jobs
send `daedalus/autonomy` on the main connection. The gateway maps that
workload to a target. Steering appends a user message within the same run.

See [runtime logs](operations.md#runtime-logs) to correlate model attempts,
tool calls, and terminal events with a frontend job.

## Tool ownership and control

`builder/daedalus_runtime` runs Python tools on loopback port 8001. The Rust
process is the public backend on port 8000. The supervisor starts both, waits
for Python startup, forwards termination signals, and exits if either fails.
Rust owns memory and profile-import APIs, document/collection APIs and ingestion,
as well as the registered memory, output retrieval, document search/ingestion,
domain retrieval, NVIDIA documentation, Perplexity, skills, sandbox and weather
tools. It talks directly to their configured services.
Python runs RSS, generic scraping, source verification, briefing rendering and
visual media, and serves the image API and remaining public adapters behind the
Rust proxy. The briefing renderer calls its configured sandbox through the
Python `llm_sandbox` adapter, so the Python sandbox client stays in use even
though model sandbox calls are native Rust. The [ownership table](rust-migration.md#current-ownership) and
`main.rs` route registrations identify the boundary.

The briefing renderer sends its resources and edition in the render request.
The separate validator collects the resulting HTML in the same workspace.
Only the application can attach these files to a command. If discovery shows
the batch exceeds a service limit, the renderer stages individual files
before starting the command. A failed POST never triggers that fallback.
The renderer still checks both reports and the collected file before delivery.

Internal tool endpoints require the shared internal credential and are blocked
at the public Rust proxy. The block applies to the path actually forwarded, after
percent-decoding and dot-segment removal. Tool identities come from authenticated
request context, never model arguments.

For public sites, [browser_tool](../builder/llm_sandbox/src/llm_sandbox/browser.py)
sends signed actions to the separate browser worker. Configure its `base_url` for
a custom release. The default uses the `sandbox-browser` service in `llm-sandbox`.
Each chat has one tab. Use `navigate` with a URL, then use a control reference
from the latest result for `click`, `hover`, `type` or `download`. `back` follows
tab history. A coordinate click uses the 1280 by 800 viewport. `press` sends a
key and `scroll` takes a signed vertical pixel delta. `options` filters dropdown
labels by a substring. `select` takes an exact label. `check` sets a checkbox
or selects a radio button. `read` refreshes text and controls without a
screenshot. `observe` or a visual question sends the current screenshot
to the configured comprehension model. The main model receives observations,
page text and control references. It can keep working from page text if
screenshot analysis fails. The Agent stages requested downloads up to 4 MiB
under a unique workspace path. Publication is a separate sandbox action.
Use `close` to discard the tab, cookies and page state.

Clicks and key presses can submit a form directly. The agent uses them
for searches and actions the user authorized. It can also offer a review
before the final click. For review, `submit` stages an HTTPS button or link. The tool
ends the turn with a fixed message that makes **Review website action**
visible in Chat. The message carries no authority. The
[review dialog](../frontend/components/chat/WebsiteActionReview.tsx)
requests the actual preview from the worker through
[`/api/chat/website-review`](../frontend/pages/api/chat/website-review.ts)
and `POST /v1/browser/review`. The same-origin route checks the signed-in
user and conversation on every request. The preview and single-use decision
ID stay outside the model conversation. Ordinary tool inputs and page
observations can still include the user's data.

The worker holds the control for two minutes and checks it again on approval.
Chat requests a fresh read after the click. A receipt can still require a
separate verification step. Cancelling closes the tab. Website scripts
can read a field as soon as the agent fills it. Ask for permission to share
private details before entering them.

When a site displays a verification screen, Firefox gives the existing
page time to finish. The worker flags a remaining check in `websiteCheck`
and omits the screenshot. The agent can read the tab again, visit another
source or request help with `handoff`. If the check clears before the
handoff, the worker returns the page. Otherwise the tool ends the turn and
Chat shows [Finish website check](../frontend/components/chat/WebsiteCheck.tsx)
above the composer. Chat can also show the button from the latest browser
result if the agent finished other work while a check remained.

The owner can open the same HTTPS tab through the private view described
below. For a click-only check, the owner can share the current page on
return. The worker retires the previous controls and the agent reads the
result without repeating any submission. Private typing, a change of
site or a detected password or code field switches the return to a clean
tab. Reconnecting keeps that restriction.

[Website sign-in](../frontend/README.md#website-sign-in) runs separately from
the chat queue. The [nginx gateway](../helm/daedalus/templates/config-nginx.yaml)
counts private commands and frame refreshes against a separate per-IP limit.
Only the follow-up chat consumes a chat start. The [dialog](../frontend/components/chat/WebsiteSignIn.tsx)
requests a one-use public key for the open form. It displays the HTTPS origin
and encrypts both fields with that origin as the RSA-OAEP label. For a
site-managed form the worker returns `mode: "site"`. Chat requires consent
for this attempt and prefixes the label with `site:`. Losing the mode in
transit causes decryption to fail before the worker fills either field. The encoded
JSON can hold up to 318 bytes. The [Next.js route](../frontend/pages/api/chat/website-sign-in.ts)
checks the session and conversation ownership on every request, then calls
`POST /v1/browser/sign-in` through the authenticated backend. The Python
adapter signs each request for the same tab as `browser_tool`. Only the
browser worker has the temporary private key. Each check inspects the current
tab. A failed check can return a known reason and HTTPS origin to Chat.

Direct submission keeps credentials out of page scripts. With separate
consent the worker fills the site's form, where scripts and identity
providers can read both fields. The worker checks that the form kept both
values before it clicks once. A scripted login has 10 to 15 seconds to
reach a quiet page on the original site with a changed cookie. A remaining
password field, code prompt or uncertain landing keeps the tab private.
Chat opens the private view automatically. Checking again never repeats
a submission.

The owner can start [private view](../frontend/components/chat/PrivateBrowserView.tsx)
on the open tab. If there is no tab, `openPrivateSignIn` accepts a public
HTTPS page without credentials, a query or a fragment. The worker locks
the conversation's tab before navigation. The model loses access until
the owner returns control or discards the tab.

Chat encrypts each command with an origin-bound key and
supplies a fresh AES-GCM key for the next image. The worker checks a
single-use token from the previous image. A passive update uses a fresh
token without extending the idle limit. Chat stops automatic updates on
an editable field or after 30 seconds. Reconnecting replaces the key.
On HTTP 429, Chat stops polling and keeps the last private frame available
for a manual refresh. It never retries a command or resubmits credentials.
Hiding the dialog leaves the tab private. Discard closes the tab. Returning
control requires the original origin. For sign-in the worker opens that site's home
page with its cookies in a clean context, just as it does after a completed
scripted login.

The model cannot call these operations or fill password or recognized code fields. After automatic
submission or an explicit handoff, Chat sends a fixed message asking the agent to check
the tab and continue. The receipt confirms submission only. Content from
signed-in pages can reach the model, including the vision model on observation.
Keep sign-in interactive, treat website content as untrusted and obtain
authorization for actions that change external state. Use `webscrape_tool` for text retrieval and the
[offline renderer](../builder/visual_media/README.md#review-a-sandbox-site)
for HTML already in the conversation workspace.

`sandbox_exploration_tool` is a native Rust tool with a Python compatibility
adapter sharing the same JSON schema. It sends short-lived owner/conversation
grants to the separate OpenShell exploration service. Sessions, asynchronous
runs, file checkpoints and evidence live there; publication reuses the frontend
artifact path after integrity checks. The synchronous `llm_sandbox_tool` retains the v1
HTTP contract. Both native and Python discovery support OpenShell and Bubblewrap.

With `agentWorker.enabled`, Rust prepares the run in the backend and sends the
model loop to a separate offline OpenShell sandbox. The worker handles decoding,
tool selection, steering and continuation. The backend owns credentials,
identity, provider transport, tool admission and artifact publication. A command
creates a separate execution sandbox. A standalone `render-html` request uses
a one-use WebKit Pod with no egress. Interactive Firefox keeps its existing
service, network policy and signed action path. See [sandbox exploration](sandbox-exploration.md)
for deployment order, observability and recovery.

For Rust-prepared runs, Python supplies a catalogue and executes leaf calls with
an explicit versioned context; it does not own a second agent run. The full
image still requires that service. The separate `rust-minimal` image starts the
binary directly with the native clock, MCP and authorization enabled and omits
Python entirely. The autonomous worker remains Python and calls the same Rust
chat endpoint; a complete Python rewrite is not a release requirement.

When `parallel_tool_calls` is enabled, the runtime admits up to sixteen tool
calls at once. Stateful calls sharing a native tool type remain serial, in the
order the model proposed them. An MCP group overlaps its policy-marked
read-only calls up to its `max_concurrency`; its other operations still run
alone and in order within a run. A shared per-user, per-group admission gate
also keeps these exclusive operations from overlapping reads in another run
served by the same backend process. See
[tool concurrency](operations.md#timeouts-and-tool-concurrency).
The shipped workflow allows sixteen independent scrapes and sixteen
source-verifier calls. Each Python tool instance applies its own semaphore across runs, covering
robots checks and article retrieval for scrapes. These stateless results never
replace run-scoped executor snapshots. Results remain bound to their call IDs
even when completion order differs. Stop cancels active call transports. A public
article fetch already shared with other waiters can finish within its bounded
timeout to populate the cache.

Large MCP groups initially expose a capability description and a `__connect`
tool. Connecting adds the original authorized tool schemas for the rest of the
run. Hue also exposes selected common operations immediately. The shipped
configuration defers Google Docs, ESPN, geocoding, X, GitHub, Kubernetes and UniFi
catalogues, avoiding sending unrelated schemas on every model round. Gmail and
Calendar schemas stay in every request. Discovery retains existing
allowlists, per-user sessions and exact-call approval policies.

MCP calls have three result classes. A normal tool result retains the server's
content and `isError` flag. A JSON-RPC error retains its bounded code and
message as `mcp_rpc_error` and excludes arbitrary error data. Before either
result reaches the model, user or output cache, both clients redact exact
echoes of the call's bearer token, configured API key and authentication
header values in strings, including nested metadata. Fields containing a
credential in their name are omitted. A timeout, lost transport, or invalid
result remains unconfirmed because its remote effects are unknown. RPC errors
retain the usable session and uncertain calls discard it. Neither path
automatically replays a call.
The retained Python client applies the same distinction, including its SDK's
locally synthesized timeout and connection-closed errors.

An error response can follow partial changes. Recovery checks relevant state
before retrying a mutation, and completion requires outcome evidence. The chat
prompt keeps routine calls private and summarizes a changed recovery approach
once. This instruction guides model wording; the runtime does not filter or
rewrite legitimate progress messages. The Context Kubernetes MCP service owns
resource resolution, command exit status, and deletion acceptance; Switchyard
carries the resulting continuation without interpreting action outcomes.

Steering uses `steer_job` over the existing WebSocket connection. The server
revalidates the login and stored job owner, then forwards a UUID command to
`POST /v1/runs/{run_id}/control`. During model generation, steering closes that
generation and discards incomplete tool calls. During tool execution, it keeps
started calls and their results, skips calls still queued, and adds the user's
direction before the next model round. A direction cannot undo a remote change
that has already started. Stop uses the existing job cancellation path.

No NeMo Agent Toolkit distribution, plugin discovery, workflow builder, runner,
or monkeypatch is installed. Existing `nat_helpers` package names, frontend
`natBaseUrl` fields, and OAuth Redis key prefixes remain data compatibility
names. The Python tool registry shares one asynchronous OpenAI client per
configured text model. The verifier reads the configured Chat or Responses
stream directly. Embedding adapters still use the LangChain Core interface.

Google refresh grants remain at their existing per-user Redis keys. The
reader accepts legacy and versioned stored formats and writes versioned grants without
losing refresh tokens. Model or user instructions cannot bypass approval:
the MCP gate binds a one-use credential to the user, server, operation, and
canonical arguments. A scheduled autonomy run has no user watching it, so the
gate, in Rust and in the Python fallback, refuses an operation that would need
approval instead of recording an approval nobody can answer. The refusal is an
unexecuted-call error, and the run continues with its other work. If a run
still ends at an approval boundary, the worker records it as a failed run with
an `approval_blocked` event.
Uncertain remote mutations are never automatically retried.

The shipped Kubernetes MCP group uses `approval_policy: auto_approve` for its
explicit `include` list, including writes, pod commands and Helm operations.
Those calls stay in the normal model/tool loop: the agent receives each result,
can inspect and remediate further, verifies the outcome and returns an answer.
It does not enter the standalone exact-call approval flow described below.
This is deployment authorization, not a conversation-scoped approval grant;
it also applies to background runs. Task instructions restrict diagnostics to
reads and repairs to their requested scope. Server authentication, RBAC,
schema validation, exposure filters and execution limits remain enforced.
Unlisted tools and other integrations retain their configured approval policy.
Operators can restore exact approvals for the entire group or individual tools
with `approval_policy: approval_required` on the group or a `tool_overrides`
entry. Such overrides use the standalone flow and end the current agent run.
The workflow requires explicit approval before breaking connectivity.
Kubernetes discovery includes rollback and non-node LAN verification steps.

Approving an MCP request executes its exact stored call. Successful execution
returns the tool output through owner-authenticated status endpoints, and the
frontend replaces the approval prompt with that result in the saved conversation.
Status polling retries result delivery without executing the operation again.
Follow-up submissions and job finalization preserve the saved result even when
a browser or an earlier job still holds the approval prompt. Reopened approvals
can recover their conversation after the original chat job expires, using the
authenticated owner and matching request marker.

For GitHub forks, branches and file commits, the tab that approved the latest
action starts a new chat job once the result is saved. The server holds the
conversation lock while it matches that last message against the owner's
completed approval. The model receives the saved history and a continuation
instruction. Chat keeps the original user request and appends the assistant's
answer. Each further write requires its own approval.

Opening a thread never starts a job. If the chat was closed or the next job
could not start, **Continue task** resumes from the latest saved GitHub result
while its approval record is available. Other MCP integrations finish after
returning the approved result.

## Optional telemetry

Optional Phoenix export records content-free run counters and tool phase spans.
It omits prompts, tool arguments, results, identities, and credentials. The run
records how many responses actually reported usage so missing usage is not
mistaken for a measured zero. Steering and completion remain independent of
telemetry availability.
Cleanup accepts unknown token totals and omits them from spans, so partial
usage reports cannot prevent release of a failed or cancelled run.
Routing attributes are retained as the current selection and written once at
termination, alongside the outcome and counters. Repeated tool calls therefore
cannot exhaust the span attribute limit and discard terminal metrics.
The `telemetry_started` lifecycle log records the Phoenix `trace_id` inside the
existing run context, allowing exact trace-to-run correlation without exporting
user or conversation identifiers.

Responses item accumulation, snapshot corrections and worker/browser revisions are
described in [Responses accumulation](responses-accumulation.md).
