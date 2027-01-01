# Operating Daedalus

For a first text-chat installation, follow the [local setup](../README.md#local-setup).
To add a tool or another service, see the [architecture guide](architecture.md).

Prerequisites for Kubernetes deployment: a working cluster and `kubectl`
context, Helm 3, Git, Make, Bash, Docker Compose with BuildKit/buildx and registry
push access, Python 3.12 with `uv` and PyYAML available to `python3`, and Trivy
for image scans. When `make deploy` prepares Content Credentials, the host also
needs the [Pillow build prerequisites](../CONTRIBUTING.md#development-and-checks)
to verify the signed sample image. The signed release path needs Cosign and the
GitHub CLI. The Docker build supplies Node.js 22 and Rust
1.95; host versions are needed only for the source checks described in
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Login configuration

Set either one `AUTH_USERNAME` / `AUTH_PASSWORD_HASH` /
`AUTH_NAME` account or consecutively numbered accounts. Generate each bcrypt
hash using the [README command](../README.md#2-build-and-create-your-login-hash).
Keep hashes single-quoted in `.env` so Compose does not interpolate `$`.

For two accounts, replace the single-user entries with the following structure,
substituting each account's generated hash for the placeholder:

```dotenv
AUTH_USER_1_USERNAME=alex
AUTH_USER_1_PASSWORD_HASH='<bcrypt hash for Alex>'
AUTH_USER_1_NAME=Alex
AUTH_USER_2_USERNAME=sam
AUTH_USER_2_PASSWORD_HASH='<bcrypt hash for Sam>'
AUTH_USER_2_NAME=Sam
```

Validate the file without printing credentials:

```bash
python3 scripts/validate_auth_env.py .env
```

The command reports the configured account count. After restarting the frontend,
sign in with each account and verify its conversation list. User ownership checks
apply to conversations, uploads, jobs, and private state; the operator controls
the underlying services and data.

Validation and workload Secret creation share the same environment-file parser:
whitespace outside quotes is trimmed, and whitespace inside quotes is preserved.

> **Migrating an existing login:** plaintext `AUTH_PASSWORD` and
> `AUTH_USER_N_PASSWORD` are no longer accepted. Hash each user's current password
> and replace those keys with `AUTH_PASSWORD_HASH` or
> `AUTH_USER_N_PASSWORD_HASH`. Keep the username and password unchanged
> to preserve existing logins and sessions. This changes the stored
> verifier; it does not add MFA or reset passwords.

Sessions use opaque `sid` cookies backed by Redis. The chart retains
`SESSION_SECRET` as a deployment compatibility setting; current frontend and
WebSocket authentication do not read it.

## Exposure and storage

Local Compose uses plaintext HTTP and development Redis/object-store credentials.
It publishes nginx on the configured host port (8080 in `.env.example`) and the
frontend on port 3000. The backend and Redis bind to host loopback ports 8000 and 6379. The backend's internal-auth opt-out is specific to this local stack. Use
TLS, scoped Secrets, and the chart's network policies when exposing a deployment.

Compose persists Redis under `redis/data/` and document objects in the
`document_objects` Docker volume. `docker compose down` keeps both; deleting
that directory or removing volumes discards their contents. A root-only init
container prepares the Redis volume, then Redis runs as UID 977/GID 988 with a
read-only root filesystem.

Kubernetes storage and credentials are defined in the
[Helm storage and Secret reference](../helm/daedalus/README.md). Retain Redis
persistence across upgrades: it holds conversations, sessions, queued jobs, and
private state. Back up that storage before storage migrations. Document objects
have a separate expiry contract; configure the bucket's lifecycle for the
selected prefix and retention period.

## Deploy to Kubernetes

Run commands from the repository root. First adapt your own configuration:

- Use [.env.template](../.env.template) as an integration reference and keep the
  deployment credential file private. Configure registry access and login
  hashes; a local `.env.example` is not a complete Kubernetes configuration.
- Review [custom-values.yaml](../custom-values.yaml) as a home-specific example.
  Supply values for your image repositories, hostnames/TLS, storage class and
  ownership, node placement, enabled services, and network rules.
- The example sets `agentWorker.enabled: true`. Provision the broker and
  matching [OpenShell Agent worker](#openshell-agent-worker) first. Sites
  without this infrastructure can use the base chart's in-process loop.
- Select a workflow YAML and provision the services it references. See the
  [Helm Secret contracts](../helm/daedalus/README.md#secrets) for model, MCP,
  Redis, retrieval, and document-storage credentials. The default deployment
  mirrors authoritative Milvus/MinIO Secrets from the `daedalus` namespace;
  adapt those sources or provision release-local Secrets for your installation.
  A workflow that enables `sandbox_exploration_tool` also needs the separately
  provisioned `exploration-grants` Secret; the backend refuses to start without
  its key, while workflows without the tool start normally.

Inspect the supported flags and validate chart rendering:

```bash
./deploy.sh --help
make helm
```

The canonical command uses `.env`, `custom-values.yaml`, and
`backend/tool-calling-config.yaml` by default. With your selected files in place,
preview the steps:

```bash
make deploy DEPLOY_ARGS='--dry-run'
```

To select different files, add `--env-file`, `--values`, and `--backend-config`
to `DEPLOY_ARGS`; `--release` and `--namespace` select the Kubernetes target.
Use the same selections for preview and deployment. The preview validates login
configuration and prints deployment intent; it does not build images, apply
resources, or exercise live service preflights. Use `make helm` for the separate
chart-rendering check. A successful preview is not a successful rollout.

Deploy the reviewed, committed source:

```bash
make deploy
```

This builds and publishes the application, Redis and Helm nginx images, scans
them, resolves immutable references, prepares
[Content Credentials](content-credentials.md), synchronizes scoped Secrets,
checks configured service access, and upgrades the release with
`--wait --atomic`. It verifies deployments and then follows backend
logs; stop log following with Ctrl+C after the rollout finishes.

Repeated `make deploy` builds the current checkout and upgrades the existing
release in place. It does not uninstall the release, delete its namespace, or
remove PVCs. With the release name, namespace and storage settings unchanged,
existing claims and data are reused. The redeploy annotation rolls application
pods; it does not itself restart Redis. Storage migration or removal is a
separate operation, not part of this deployment command.

The command rejects uncommitted source. The development override is
`DEPLOY_ARGS='--allow-dirty-source'`; review all pending changes before using it.
`DEPLOY_IMAGE_ARGS` defaults to allowing unsigned development images. For a
signed prebuilt release, use the [release evidence procedure](../helm/daedalus/README.md#release-evidence),
which checks the source commit, successful CI, scans, signatures, and provenance.

### Verify a rollout

For the default release and namespace (substitute yours if different):

```bash
kubectl -n daedalus get deployments -l app.kubernetes.io/instance=daedalus
kubectl -n daedalus rollout status deployment/daedalus-backend-default
kubectl -n daedalus port-forward service/daedalus-backend-default 18000:8000
```

In a second shell while the port-forward runs:

```bash
curl -fsS http://127.0.0.1:18000/health/ready
```

Check the returned dependency status as well as HTTP success. With degraded RAG
readiness, chat can remain ready while retrieval is unavailable. If retrieval
is part of this installation, verify its dependency reports ready. Then open
your public frontend, sign in, run the clock request, and reload saved history.
Exercise each newly configured capability with a small request of its own.

## Runtime configuration

### Model endpoint and routing

The selected workflow reads `TOOL_CALLING_LLM_MODEL_BASE_URL`,
`TOOL_CALLING_LLM_MODEL_MODEL` and `TOOL_CALLING_LLM_MODEL_API_KEY`. Use the
Switchyard API root ending in `/v1` and model `daedalus` for automatic routing.
Configure its upstream provider keys in Switchyard. The bundled gateway does
not require a caller bearer key; a non-secret placeholder can satisfy a client
configuration that requires a nonempty value. When calling a provider directly,
use its actual model name and credential instead.

Switchyard owns routing policy. The full workflow lists `low`, `high` and
`max` under `workflow.model_profiles` as valid client choices. Omit
`model_profile` for automatic routing. The minimal local workflow accepts no
explicit profiles. A direct provider continues to use its configured model.

On the blended profile, automatic requests start on the local
`thinkingmachines/Inkling-2-Mini` model. Repeated tool timeouts or a local
availability failure can send conversation history and tool results to
OpenRouter. Check the selected gateway profile before sending protected data.

Scheduled runs use the main connection and identify themselves as
`daedalus/autonomy`. Planning previews and direct compatibility requests use
the main model. Change the scheduled target in Switchyard's
`config/routing/workloads.toml`. Publish the new gateway configuration on
every replica before upgrading callers. Roll back callers first.

Remove request and skill profile mappings, per-profile environment overrides,
`AUTONOMOUS_LLM_MODEL_MODEL` and `DAEDALUS_COMPAT_MODEL_NAME`. Preserve
`AUTONOMOUS_LLM_MODEL_BASE_URL` and `AUTONOMOUS_LLM_MODEL_API_KEY` in the
shared backend Secret for Kubernetes MCP. The Agent ignores those two keys.
See [client profile compatibility](../protocol/README.md) for older workflows.

Switchyard generates SSE even if a direct caller omits `stream` or sends false.
The backend's direct model forwarding and automation planning paths consume that
stream. The frontend compatibility API can still return an aggregated JSON
response for a non-streaming application client.

### Context services

When using Daedalus Context, run its `make render-agent-env` for the selected
environment and reconcile the output with this application's workflow and chart.
The generated settings do not deploy the agent or provide credentials. In
particular, ingestion consumes `NV_INGEST_HOST` and `NV_INGEST_PORT`; an endpoint
URL alone does not configure those consumers. Keep query and ingestion embedding
spaces aligned with context's RAG contract before switching collections.

With `retrieval.enabled`, the chart owns Milvus and RAG readiness settings through
`retrieval.*` values and filters duplicate keys from `backend.default.env.overrides`. Translate the
generated `MILVUS_URI`, `MILVUS_DATABASE`, `DAEDALUS_RAG_READINESS_MODE` and
`DAEDALUS_REQUIRED_COLLECTIONS` into those values; do not assume a generic env
entry overrides them. Other generated service endpoints belong in the configured
backend environment. Verify rendered settings and Secret references separately
from source defaults, without printing credentials. Probe the Context provider from the backend pod to check connectivity and
protocol support. Then run the Agent's retrieval tool and check that the
returned passages cite the expected sources.

| Generated Context setting       | Agent Helm destination when `retrieval.enabled` is true  |
| ------------------------------- | -------------------------------------------------------- |
| `MILVUS_URI`                    | `retrieval.milvus.endpoint`                              |
| `MILVUS_DATABASE`               | `retrieval.milvus.database`                              |
| `DAEDALUS_RAG_READINESS_MODE`   | `retrieval.readiness.mode`                               |
| `DAEDALUS_REQUIRED_COLLECTIONS` | `retrieval.readiness.requiredCollections` as a YAML list |

Keep `EMBEDDING_MODEL` and `EMBEDDING_NIM_MODEL_NAME` on the same served model:
the upload pipeline records the latter in collection metadata. Configure
`EMBEDDING_BASE_URL`, `RERANKER_BASE_URL`, ingestion host/port and MCP URLs in the
backend environment consumed by the workflow. Supply the matching service
credentials through scoped Secrets. Private upload object storage belongs to
the Agent deployment, even if curated retrieval shares Milvus or NV-Ingest.

### OpenShell Agent worker

Build the backend and `openshell-worker` from the same revision. The
[worker setup](sandbox-exploration.md#isolate-the-agent-loop) covers publishing
the worker image and giving its digest to the Sandbox broker. Deploying the
Agent chart alone leaves that image unchanged.

Before enabling `agentWorker.enabled`, check `exploration.enabled`, the
`openshell-agent` Secret and the [broker network policy](../helm/daedalus/README.md#openshell-agent-worker).
The backend requires Rust preparation and tests a worker round trip and
teardown before it binds HTTP. If startup stalls, check broker connectivity,
image availability and node qualification. If a run stops midway, correlate
the worker request ID with the broker's deletion event before retrying any
operation with side effects.

### Sandbox services and artifact delivery

For v1 command execution, set `LLM_SANDBOX_BASE_URL` and
`LLM_SANDBOX_API_KEY`, register `llm_sandbox_tool` in the workflow and permit
the backend-to-sandbox connection in both services' network policies. The
Agent discovers installed commands at `/v1/commands` and runs them through
`/v1/execute`. The maximum timeout shown by `list_commands` is the smaller
of the server's `limits.maxTimeoutSeconds` and the tool's `max_timeout_seconds`
(60 seconds by default). Workspaces persist only in one pod, so
a replacement pod cannot recover files from a prior execution.

File publication also needs `DAEDALUS_ARTIFACT_PUBLISH_URL`, the internal
frontend credential and working Agent object storage. Sandbox can return
file bytes even when the collection command times out or exits with an
error. The Agent skips the upload in either case. The frontend rejects an
oversized upload with HTTP 413 before storing it. A server error or missing
receipt can occur after storage. If publication is unconfirmed, check for
an existing authenticated download and compare its bytes with the collected
file before retrying. See [tool results](tool-correctness.md) for the separate
rules for previews and repeated command failures.

For offline experiments, provision the separate exploration service and
`exploration-grants` Secret before enabling `sandbox_exploration_tool`.
The chart defaults `exploration.enabled` to true. A workflow without the
v2 tool can use the isolated Agent worker without a grant signer. If the
entire exploration stack is absent, disable both `agentWorker.enabled` and
`exploration.enabled` and remove the v2 tool. See [sandbox exploration](sandbox-exploration.md) for setup,
artifact publication, async recovery and built-image checks.

### Backend process and workflow

`DAEDALUS_CONFIG_FILE` replaces `NAT_CONFIG_FILE` inside the backend container.
Helm injects its mounted configuration path and `DAEDALUS_PORT`. Compose continues
to select the host YAML using `BACKEND_CONFIG_FILE`. The supervisor reserves
loopback `DAEDALUS_TOOLS_PORT` (8001 by default) for Python. Do not expose it as a
separate Service. Optional runtime logging uses `RUST_LOG` and `LOG_LEVEL`.
Existing frontend `NAT_*` transport settings remain compatibility settings.

## Runtime ownership and rollback

Rust preparation and MCP authorization are the default. To roll back from
isolated execution, drain active runs and restore the compatible backend
with `agentWorker.enabled: false` before changing the broker or selecting
Python preparation. Leave the broker available for v1 commands.
`DAEDALUS_PREPARATION=python` selects both retained Python implementations;
`DAEDALUS_AUTHORIZATION=python` retains just Python MCP/OAuth with Rust
preparation. Select an implementation for an entire deployment; never retry a
failed run through it automatically. Put selectors in the deployment `.env`
file; both Compose and `make deploy` pass them to the backend. Direct Helm
deployments can use `backend.default.env.data` or the existing backend Secret.
Leave authorization unset when selecting Python preparation, or explicitly set
it to `python` as well. The full image still needs Python for
unmigrated native tools, APIs and the autonomous worker. For clock/text and MCP
profiles, build Docker target
`rust-minimal` and provide `DAEDALUS_CONFIG_FILE`, the internal token and model
settings; its direct binary entrypoint requires no Python service. Required
unsupported tools fail startup. Run `daedalus-runtime --check-config` to validate
the parsed Rust configuration without starting services. See the
[migration record](rust-migration.md) for image, rollback and validation commands.
OAuth callbacks, resets and approval execution/polling terminate in Axum.
Keep callback and execution polling affinity to their originating process; drain
active runs and OAuth/approval waits before changing implementations. Grant keys
and refresh locks remain compatible with the rollback image.

## Timeouts and tool concurrency

`DAEDALUS_LLM_TIMEOUT` accepts 1 to 3600 seconds. It bounds the wait for
the first model event and sets the usual gap between events. The Agent
resets the timer on decoded events, including private reasoning and tool
arguments. On retry it retains visible text, requests a continuation and
discards tool proposals from the incomplete response.

The supervisor starts a separate 30-minute timer. In interactive chat on
the local Agent, new answer text, reasoning fragments and tool arguments
renew that timer. Opening events, socket keepalives and activity on other
requests cannot renew it. The shorter model inactivity limit still applies.
Autonomous runs and isolated OpenShell workers keep their fixed deadline.

For managed Responses streams using `daedalus` or a `daedalus/` alias,
the Agent sends `x-daedalus-progress: 1` to Switchyard. If a provider
buffers private reasoning, Switchyard can report a growing output count
with a `daedalus.generation` event. Each attempt starts at zero. Only a
strictly larger positive 32-bit unsigned integer in `output_tokens` renews
the model timer and counts as generation for the interactive supervisor.
The Agent keeps these events out of the answer, tool history and usage
totals. Direct model requests omit the header. A gateway without progress
support continues to use ordinary stream events.

The [home values](../custom-values.yaml) set `DAEDALUS_LLM_TIMEOUT=60` and
`DAEDALUS_LLM_MAX_RETRIES=1` on the backend pod. These settings override
the imported environment Secret. Two attempts without any model events take
about two minutes including backoff.

Some Responses providers send an opening event and then buffer private
reasoning until the answer starts. In interactive chat with automatic tool
choice, a successful tool result allows one extra interval per gap before
the first text, capped at 60 additional seconds. With the home settings,
the first event still has 60 seconds to arrive. The open stream can then
wait up to 120 seconds between events. Text deltas and retries that resume
an interrupted answer use the usual 60 seconds.

For a long gap or timeout, compare `post_tool_stream_activity` with the
same call in the serving logs. `opened_idle_ms` gives the initial allowance,
`stream_idle_ms` the limit at the end of the attempt and `max_gap_ms` the
longest gap. The Agent discards unfinished tool proposals and keeps the
results of completed calls across retries.

If `inactive=false`, inspect the terminal event before changing timeouts.
`model_tool_arguments_rejected` records whether the provider hit its output
limit and any reported token counts. An interactive chat with automatic tool
choice and a successful tool result can ask for corrected arguments once.
This shares the run's decode recovery and the model retry budget. The Agent
keeps prior results and visible text, drops every proposal in the rejected
batch and validates the new response normally. The correction can use the
same opening allowance as the original post-tool request.

After a successful read, an interactive daily briefing allows up to 60
additional seconds between events on an opened stream. With the home
settings this gives the provider 120 seconds to deliver a batch of tool
arguments. Inspect `briefing_stream_activity` for event counts and maximum
gaps. If both attempts stall before publishing an answer, the Agent can
make one tool-free request for a [sourced summary](tool-correctness.md).
The original inactivity limit and the total
`workflow.daily_summary_synthesis_retry_timeout_seconds` cap both apply to
that request. It has no retries. Rust and Python preparation pass the same
limit to the runtime. An older Python service that omits the limit leaves
the runtime on its 75-second default. Upgrade both components together to
apply a custom value.

Check `briefing_renderer_retry` and `briefing_text_fallback` even on a
completed run. With `reason=renderer_not_returned`, `call_shape` distinguishes
a missing call, a different tool and multiple calls without logging names
or arguments. A last-round text answer can use the completed reads without
starting another research round.

The HTTP response stream sends a keepalive comment after 15 seconds without
output, including during preparation and quiet model waits. These comments
keep the stream worker's `STREAM_READ_IDLE_TIMEOUT_MS` transport watchdog from
ending an admitted run before the backend's own deadline. They do not reset
model or tool timeouts, trigger another model call, or become visible answer
text. A broken connection still reaches the transport idle timeout.
Invalid configuration logs identify fields and validation categories while
omitting configured values and credentials.

`functions.source_verifier_tool.max_concurrency` and
`functions.webscrape_tool.max_concurrency` control independent claim checks and
scrapes (integer 1–16; 16 when unset). The shipped workflow states 16 for both.
One run executes at most 16 tool calls at once. Set either to `1` to restore
its serial dispatch;
`workflow.parallel_tool_calls: false` serializes all dispatch within each run.
Each Python tool instance also enforces its limit across concurrent runs. Scrape
admission and the configured timeout cover robots checks, retrieval and
conversion. Each scrape tool instance caches an origin's robots policy for ten
minutes and shares one in-flight fetch per origin; transport failures and
server errors are not cached. Other stateful tools
retain their existing serialization.

`function_groups.<group>.max_concurrency` (integer 1–16; 16 when unset) bounds
how many of that MCP group's read-only calls overlap for one user within a backend
process, including calls from separate runs. Only a tool whose
`tool_overrides.<tool>.approval_policy` is exactly `read_only` overlaps; an
auto-approved or approval-required tool and `<group>__connect` still run alone,
after the group's earlier calls and before its later ones within a run. Across
runs, a queued exclusive call waits for existing reads and prevents new reads
from passing it. Other users and groups have independent admission. This gate is
local to one backend process; it does not coordinate separate replicas, and a
timeout or canceled transport still leaves the remote outcome uncertain. Each overlapping
call uses its own MCP session for that user, so one call's timeout closes only
its own session. If the server refuses a further session, the call waits for
the first one. Further sessions draw on their own connection pool, so they
never use up the connections first sessions need. Set a group's bound to `1` to
keep it serial, and lower it if its server limits request bursts or sessions
per client. The retained Python MCP client ignores the bound and stays serial.
The shipped workflow states 16 on every MCP group; the Kubernetes group has no
`read_only` tool, so its calls still run in turn.

A workflow that sets any of these values above 8 needs this runtime: earlier
images reject it at startup. Roll the image and the workflow out, and back,
together.

`make migration` includes the built-image
retrieval, result-binding, concurrency, steering, and cancellation checks in
`builder/migration/leaf_check.py`.

Existing sessions, Redis conversations, tool output caches, and Google grants
are retained. The backend image and frontend must be rolled out together to
enable the steering composer. Existing custom YAML overlays must use
`workflow._type: daedalus_rust_agent`, `tools`, `daily_summary_tools`, and
`daily_summary_final_tools`.
MCP connection recovery occurs before subsequent calls; the runtime never
replays a `tools/call` whose remote result is uncertain.

## Public article scraping

In an interactive chat, the agent can open a public page in Firefox when
the text fetch encounters a verification prompt or needs JavaScript. The
scraper and source verifier exclude verification pages from evidence and
the article cache. A separate public source can often answer the same
question. For a site-specific task that needs a person, use
[Finish website check](../frontend/README.md#use-a-website-in-chat).

The webscraper first fetches the URL directly through its bounded anonymous HTTP
transport. `functions.webscrape_tool.reader_fallback_hosts` optionally permits
an external [Jina Reader](https://jina.ai/reader/) request when direct retrieval
returns HTTP 403, an access challenge, or no extractable content. The list uses
exact hostnames, with no wildcard or implicit subdomain matching. It defaults to
empty; the shipped workflow enables `zhuanlan.zhihu.com`. Set it to `[]` to disable
the fallback, or add another public publisher's hostname to opt in.

Enabling a host sends its requested public URL to `r.jina.ai`, which performs its
own rendering and may return cached content. No API key is required. URLs with
credentials, query strings, or nonstandard ports are excluded. The source URL is
checked for public DNS addresses before submission; the reader connection uses
the same public-IP pinning, redirect checks, and response-size bound as direct
fetches. Downstream rendering and requests are controlled by the external reader.
Configured robots checks still run before retrieval. Reader failures, warnings,
challenge pages, and mismatched source URLs are reported as errors.

Both attempts share the configured timeout and scrape concurrency limit. Reader
results retain the original source URL, identify the retrieval provider, and stay
out of the direct article cache shared with RSS and source verification. The
shipped output limit is 64,000 tokens to accommodate long multilingual articles;
larger articles still receive an explicit truncation notice. The scraper returns
the original language so the agent can translate or explain it.

## MCP discovery

Large MCP groups can set `defer_discovery: true` and a nonempty
`discovery_description` explaining their capabilities. Each request initially
exposes the group's `__connect` tool; connecting adds the original allowed tools
and argument schemas for the rest of that request. Readiness still discovers
the complete catalogue, and authentication, per-user sessions, local allowlists,
and approval policies continue to apply to each call.
An optional `initial_tools` list keeps commonly used operations exposed without
the discovery round trip; these must belong to the group's local allowlist.
When initial tools are configured, discovery advertises the remaining allowed
operation names so the model can find specialized operations without their
full schemas. Tool names and schemas added after connecting use the same
per-user catalogue and allowlist.

For a deferred `mcp_client` with a shared API key and `initial_tools`, a user
without an open session can get the initial definitions from readiness.
These definitions expire after ten minutes. An existing user session takes
precedence. Missing, expired or unusable definitions trigger normal discovery.
OAuth and `per_user_mcp_client` groups always use user discovery. Explicit
discovery and execution open or reuse the caller's session, where the runtime
checks the current schema and approvals before dispatch.

The home configuration enables deferred Hue discovery with these settings in
`function_groups.hue_mcp_server`:

```yaml
defer_discovery: true
initial_tools:
  [get_bridge_status, list_resources, get_resource, set_light_state]
```

This keeps bridge status, resource lookup, and basic light control exposed while
loading additional operations on demand. Keep the configured
`discovery_description` to explain the remaining capabilities.
Clear `initial_tools` and set `defer_discovery: false` to restore eager exposure.
Measure Hue workflows as well as unrelated tasks: first use of a deferred
operation adds a model round trip for discovery.

`function_groups.docs_mcp_server` defers discovery with no initial tools. A
document task connects first, then reads or edits with the user's own Google
session and the same approval policy. Other requests carry only the Docs
`__connect` schema. Gmail and Calendar stay eager. Before deferring either,
compare input usage, cached input and model rounds on matched mail and calendar
tasks.

### GitHub write permissions

The home workflow uses the deployment's `GITHUB_PAT`. Tool discovery lists
the operations the Agent can request. GitHub checks repository access when
the user approves each write. Pull request creation is excluded.

For a fine-grained token, [creating a fork](https://docs.github.com/en/rest/repos/forks#create-a-fork)
requires read access to Contents and write access to Repository creation
or Administration. Check the resource owner and repository selection.
The token must cover the destination fork with Contents write access for
[branches](https://docs.github.com/en/rest/git/refs#create-a-reference) and
[file commits](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents).

If GitHub denies the token with a 403, check those permissions and inspect
the destination for an existing fork, branch or commit before requesting a
new approval. An approval covers one call. The Agent never retries it automatically.

## Compatibility API

The OpenAI/Anthropic compatible API is off by default. Enable it with
`compatibilityApi.enabled` in the chart, which requires restricted mode, and
roll it back by disabling the same value. Users create keys under
**Settings → Advanced → Connections → API access**. Each finished API run
logs a content-free `compat_run_finished` event with its run ID, outcome
and timings. See the
[compatibility API guide](compatibility-api.md) for the contract, LAN
verification and limits.

## Validate a runtime change

Validate a built backend against local scripted model/MCP peers:

```bash
python3 builder/runtime_http_check.py --image YOUR_BACKEND_IMAGE
```

The harness needs `httpx` and `pyyaml` on the host and Docker for image mode. It
starts only disposable local services and covers real provider streaming,
native tool invocation, incomplete responses, and steering across model and MCP
waits. Use `--redis-image YOUR_REDIS_IMAGE` to also exercise exact approvals with
a disposable Redis instance. `make runtime` builds and checks both runtime
languages. `make helm` validates chart rendering. To measure end-to-end latency,
benchmark representative conversations against your provider.

For model/context growth, tool scheduling, interruption semantics and repeatable
measurement commands, see the [long-running workflow guide](long-running-workflows.md).

## Runtime logs

The backend writes one application event per line on stdout. Events record run start/end,
preparation, model attempts and retries, time to the first model event, tool
execution, steering, cancellation, approval waits, and process lifecycle. A final
run summary includes elapsed time, model/tool call counts, and reported token
usage. Failures include their stage, category, and HTTP status when available.
Prompts, answers, tool arguments/results, user identities, credentials, raw
provider errors, and OAuth URLs are excluded from these application logs.

The container defaults to `LOG_FORMAT=console`. Only the severity label is
colored, including when following a pod without a TTY. INFO is green, WARN or
WARNING yellow, ERROR or CRITICAL red, DEBUG cyan, and Rust TRACE gray.
Set `LOG_FORMAT=json` in the backend environment for plain JSON Lines.
Failed tool results and failed runs emit ERROR, including tool failures a chat
recovers from. Successful calls, pending approvals and user cancellations emit
INFO. A scheduled model retry emits WARN.

`LOG_LEVEL=INFO` is the default for both processes; `DEBUG` also logs MCP
discovery timings, and `WARN`/`ERROR` reduce progress output. Rust additionally
honors `RUST_LOG` when set. Use `daedalus_runtime=debug` to scope Rust diagnostics
to application events. Uvicorn and other dependencies retain their own log
formats. No Phoenix collector is needed to see application logs.

Follow the backend with:

```bash
kubectl -n daedalus logs -f deployment/daedalus-backend-default -c backend
```

The Rust `span.run_id` and Python `fields.run_id` identify the same frontend job.
To inspect one run with `jq`, filtering out non-JSON server messages:

```bash
kubectl -n daedalus logs deployment/daedalus-backend-default -c backend --since=30m |
  jq -R 'gsub("\u001b\\[[0-9;]*m"; "") | fromjson? | select((.span.run_id // .fields.run_id) == "RUN_ID")'
```

Each model attempt logs `model_call_started` with an opaque `correlation_id` and
sends the same value to the model endpoint as `x-request-id` and
`x-switchyard-request-id`. Join it to the gateway's request spans by exact value;
a retry or tool continuation is a new attempt with a new ID. Direct model
requests and automation planning have no run. They log `model_forward_started`
and `model_forward_responded` with an ID of the same form and an `origin` of
`direct_model` or `autonomy_plan`.

For local Compose, use `docker compose logs --tail=100 backend stream-worker frontend`.
When diagnosing a failed response, correlate the frontend job ID with the
backend run ID and inspect the failure stage before changing model or retry
settings. A failed run can save partial output. Check the outcome of each
external action before retrying it. See [tool contracts](tool-correctness.md) and
[recovery limits](long-running-workflows.md).
