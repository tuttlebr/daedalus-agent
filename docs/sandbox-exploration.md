# Secure sandbox exploration

`sandbox_exploration_tool` connects Daedalus to the separately deployed v2
exploration service in `daedalus-exploration`. It supports offline Python/data runs,
durable files, cancellation, checkpoints/forks, experiment comparison, proposed
lessons and artifact publication. OpenShell isolates each run. Daedalus owns
identity, model access, planning and publication.

The synchronous `llm_sandbox_tool` continues to use the v1 HTTP API. Its shared
API key and pod-local workspace IDs do not authorize v2 sessions. There is no
fallback between the services.

## Isolate the Agent loop

The site values select one offline OpenShell worker per run. The base chart
and local chat keep the loop in the backend. In isolated mode the host narrows
initial and discovered tools to the task, checks each invocation and rejects
provider-hosted tools and references to external model state. It verifies the
exact renderer output or pending approval before forwarding a delivery event.
Only the host can send an OAuth prompt. This split keeps credentials out of
the loop. It does not narrow the deployment credentials held by the host.

Upgrade clients first. Rust, the Python adapter and the briefing renderer accept
both `openshell` and `bubblewrap` on v1 discovery. Retain the existing v1 URL,
key and workspace scope. Keep the `bubblewrap-agent-workflow` skill ID stable
for existing installations. Interactive Firefox has its own deployment and
session state. Send offline `render-html` as a standalone v1 command. The broker
selects a single-use WebKit Pod with egress denied and confirms its deletion
before accepting files. Scripts and pipelines stay in OpenShell. Preview events
carry a Pod UID in place of an OpenShell sandbox ID.

Build the worker and backend from the same checkout. From the Agent root,
publish the worker under a versioned tag and record its registry digest.

```bash
docker buildx build --platform linux/amd64 --target openshell-worker \
  --build-context skills=./skills -f builder/Dockerfile \
  -t "$WORKER_IMAGE" --push builder
```

Use the digest as `OPENSHELL_AGENT_IMAGE` in the Sandbox repository's
[worker rollout](https://github.com/tuttlebr/daedalus-sandbox/blob/main/docs/exploration-operations.md#worker-rollout-and-rollback).
Verify the broker, v1 and v2 before setting `agentWorker.enabled: true` with
`exploration.enabled: true` in the Agent chart. The isolated mode requires Rust preparation,
`DAEDALUS_AGENT_BOUNDARY=openshell`, the chart's `DAEDALUS_WORKER_ENDPOINT`
and `openshell-agent` mounted under `/worker-credentials`. The backend checks a
model-free worker round trip and teardown before binding HTTP. Failure during
a run ends the stream without replaying the run locally.

After admission, the backend opens the broker connection while it prepares
tools and retrieves memory. A worker can be ready before preparation finishes.
It receives the first task frame only after the backend checks tool scope.
If preparation fails, the backend drops the connection and the broker cleans
up any allocated worker. A broker can wait for that first frame before
returning its response headers.

The offline process receives instructions, messages, approved tools, run limits
and model-visible results. It requests model streaming and tool operations over
a private pipe. Only the backend selects service endpoints and applies provider
keys and authenticated scope. The broker owns launch and deletion. Each run
gets one worker for up to 30 minutes. Keep generated programs in separate
command or exploration sandboxes.

Correlate backend `worker_starting` and `worker_finished` events with the
broker's `boundary_ready` and `boundary_finished` by request ID. A failed or
cancelled stream may have only a broker completion. With OTLP enabled, match
`daedalus.worker.request_id` on the host and worker spans. OpenShell's optional
supervisor relay adds `openshell.sandbox.id`. The worker exports only to the
reserved relay address and receives no collector key. Inspect application
outcomes, command exit codes and deletion separately.

## Enable the integration

Provision the service first from the sandbox repository with
`make deploy COMPONENTS=v2`. This builds and publishes the selected current
sources before calling `deploy/exploration.py` to reconcile the services.
The bootstrap creates the exploration control plane and synchronizes the grant-signing
Secret into the `daedalus` namespace. Its bootstrap is specific to that
installation; adapt its namespaces, storage and policy selectors for other sites.

The Daedalus chart defaults to:

```yaml
exploration:
  enabled: true
  namespace: daedalus-exploration
  baseUrl: http://exploration-api.daedalus-exploration.svc.cluster.local:8080
  grantSecret: exploration-grants
```

The referenced Secret must exist in the backend namespace with a `key` entry.
The chart injects it as `EXPLORATION_GRANT_KEY` and injects the endpoint as
`EXPLORATION_BASE_URL`. With backend network policy enabled, it allows backend
egress to the exploration API on TCP 8080. The sandbox chart supplies the
corresponding ingress rule. Keep these selectors aligned with your namespaces
and pod labels.

If this service is not installed, set `exploration.enabled: false` and remove
`sandbox_exploration_tool` from the selected workflow's functions/tool list. A
missing required Secret otherwise prevents backend startup. Disabling the Helm
setting alone does not remove a tool registration from workflow YAML.

The shipped full integration workflow registers:

```yaml
functions:
  sandbox_exploration_tool:
    _type: sandbox_exploration
```

It also includes `sandbox_exploration_tool` in `workflow.tools`. Local text
chat configuration does not enable it. For a non-Helm backend, supply both
`EXPLORATION_*` values through its trusted environment. Use the same high-entropy
signer as the exploration API, at least 64 characters; never put it in model
arguments or committed YAML. The environment reference is [.env.template](../.env.template).

Publication reuses `DAEDALUS_ARTIFACT_PUBLISH_URL`, the internal frontend token
and document object storage. Ensure that existing publication path works as well
as the exploration service. The workload receives none of these credentials.

## Tool workflow and recovery

1. Discover `capabilities`, create a session, and keep its ID and generation.
2. Write code/data, then submit an `argv` array with the latest generation and
   a fresh idempotency key. Submission returns a run ID immediately.
3. Poll `status` or cursor-based `events`. Events record state transitions;
   stdout/stderr are bounded final output, not a live log stream.
4. Inspect the outcome and file hashes. Checkpoint a READY session and fork it
   to test another hypothesis; compare terminal runs before recording a lesson.
5. Publish a sealed completed run file using `publish_file` with `runId` and
   `path`. Return the publisher's exact download URL.

Service mutations require an idempotency key. Retry uncertain requests with the
same key and arguments. Session mutations require the current generation from
`get` or the last mutation. `list` returns the newest 100 scoped summaries to help
recover IDs. `publish_file` is an agent operation outside the service mutation
ledger: the adapter reads `artifact`, validates size/hash/run/path, then publishes.

The enabled profile is `compute-offline-v1`: Python 3.12, NumPy, pandas, SciPy,
Matplotlib and pytest. Network access, networked installs, GPU and VM profiles
are unavailable. Each run starts fresh from files; checkpoints preserve no RAM,
background services or open connections. Files normalize to mode 0644.

A family has 12 admitted runs, eight sessions/branches and a 30-minute elapsed
budget starting at creation. Idle time, pauses, queueing and provisioning count;
forks do not renew the budget. At most two runs in a family are active. A run
requests 300 seconds by default, up to 1,800 seconds within the family deadline.
Files are limited to 6 MiB each, 32 MiB total and 256 files; output is 1 MiB.
Metadata retention is seven days, separate from execution admission.

Cancellation is asynchronous. A run remains nonterminal until the runtime and
workload pod are confirmed deleted. On controller restart, ambiguous started
runs become LOST without replay; durable queued runs can still start within
their deadline. Use `get` after completion to refresh generation. Lessons remain
PROPOSED scoped evidence and do not alter instructions or enter durable agent
memory automatically.

## Implementation and checks

Both adapters use [the shared schema](../builder/runtime/resources/exploration.json).
The [Rust adapter](../builder/runtime/src/exploration.rs) owns native calls;
the [Python adapter](../builder/daedalus_runtime/exploration.py) supports Python
preparation. Each derives identity from trusted user/conversation context and
signs a 120-second grant. The API verifies the audience, issuer, profile and
scope. No identity or policy selector is exposed in model arguments.

Normal [backend builds](../builder/Dockerfile) include both adapters.

Exercise the built backend with disposable local peers:

```bash
python3 builder/migration/exploration_http_check.py --image YOUR_BACKEND_IMAGE
python3 builder/migration/exploration_http_check.py --image YOUR_BACKEND_IMAGE --preparation python
```

The image checks exercise registration, grant scope, request validation and
artifact integrity. Qualify host isolation in the sandbox environment. With
the two repositories checked out side by side, see the sandbox's [API examples](../../daedalus-sandbox/docs/exploration-api.md),
[operations and backups](../../daedalus-sandbox/docs/exploration-operations.md),
[security boundaries](../../daedalus-sandbox/SECURITY.md) and
[live qualification record](../../daedalus-sandbox/docs/exploration-validation.md).

To disable new use, remove the tool from the workflow, cancel/drain outstanding
runs, then disable chart wiring or roll back the agent. Retain exploration
metadata, blobs and Secrets for recovery. An agent rollback does not cancel
already admitted exploration runs.
