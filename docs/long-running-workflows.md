# Long-running agent workflows

For a slow run, check when the model first returned output and which tool
calls overlapped. See [runtime logs](operations.md#runtime-logs) for event
fields and [runtime compatibility](rust-migration.md) for controlled benchmarks.

## Scheduling and output

Independent webscrape calls can overlap, with a configurable limit of 1–16 that
defaults to 16; the shipped configuration states 16. A shared Python semaphore
bounds work across runs for each tool instance, including robots checks. Rust
also bounds dispatch within a run; global per-run concurrency is 16. Stateful
tools stay serial, as do MCP operations that are not policy-marked read-only.

ESPN, X, GitHub, Kubernetes and UniFi initially advertise discovery tools and
capability descriptions. Their schemas load on demand for the rest of the run.
This reduces recurring schema payloads but can add a model round when a group
is first needed. Explicit API tool selection discovers the requested group
eagerly in either preparation mode. Hue exposes selected common operations
immediately and discovers the rest on demand.

The output layer compacts each completed result once. Eligible structured
results and attributed RSS articles receive recoverable previews only after
successful user-scoped persistence. Generic scrape Markdown, code and documents
retain their full-content path unless explicit research mode is enabled.
Exact and exhaustive queries bypass lossy previews; cache failures preserve
output. Python's single-result optimizer supports Python preparation.

## Context during a run

The home workflow enables `context_management_enabled`. On a successful model
response, Switchyard can identify the target that served the request and its
combined input/output capacity. The Agent estimates input tokens from the
serialized instructions, conversation, tool results and current schemas. It
calibrates that estimate with input usage reported by the same target. It reserves
one eighth of the window for output, up to 8,192 tokens.

When the estimate reaches the remaining input budget, the Agent replaces older
completed reads with references until it has made room. Several small results
can qualify together. The Agent stores the complete original in the user's
existing Redis tool-output archive before changing the model's view. The
reference stays in the original tool-call slot. Web and document reads keep
their source attribution. A full web read also keeps short verbatim excerpts from
the start and end. Sandbox results keep request ID, status and artifact
paths. The output retriever can search or page the original stdout, stderr and
collected files. An expired reference reports missing evidence. Steering,
approvals, mutations, published artifacts and Hindsight memory stay in history.

A workflow can also enable `context_model_edits_enabled` to let the model list
run-local tags and summarize a selection. The Agent offers `manage_context`
once estimated input reaches 85% of the usable budget and the ordinary tool
policy allows it. Under pressure, opening an archived reference without a query
or an explicit page size returns up to 1,000 characters with the next offset.
A page or search result the model has seen can be archived to make room for
a later lookup. Its original reference and character offsets stay in history.
If a provider omits its capacity, a context-length rejection can trigger one
archive-and-retry. A failed archive write leaves the evidence inline.

For large reads from dynamically named MCP tools, the Agent waits for
an explicit provider context rejection. This keeps complete records
available for counting and comparison when the estimate is high. Only a
successful operation marked read-only that passes the mutation check can
be archived this way. The retriever must be available to reopen the original.
Model-directed edits cannot select these reads. The retry reuses the
completed operation and its user-scoped reference.

`workflow.max_history` and `workflow.max_history_tokens` govern inbound
conversation selection. The home workflow allows 50 messages and 320,000
estimated tokens. The minimal local workflow uses the runtime defaults of
50 messages and 32,000 estimated tokens. Both preparation modes keep the
latest message intact. Check that the selected provider can accommodate the
history, instructions, tools and output allowance together.
`workflow.max_iterations` bounds model rounds
(264 in the home workflow, up to 512 in the runtime). Generation in a local
interactive run renews its [30-minute deadline](operations.md#timeouts-and-tool-concurrency).
The optional [research mode](research-workflows.md) selects excerpts
when a source is first read.

Measure catalogue bytes and provider cache-hit usage before deferring the
remaining frequently used mail and calendar groups. Use matched task
replays to assess whether schema savings exceed extra discovery rounds. Usage
logs alone do not establish a provider cache benefit or an end-to-end improvement.

Redis can recover stream worker leases and finalization. It cannot resume
the model loop after losing the backend or its isolated OpenShell worker.
An already-started backend request is never automatically replayed. Drain
live runs before replacing the backend or broker. For a durable
[exploration job](sandbox-exploration.md), reconnect by run ID and inspect
its state before submitting more work. Its file checkpoints cover the
experiment workspace only.

Autonomous charter recovery persists action intent before backend dispatch.
Interrupted work becomes uncertain. Calendar reconciliation reads remote state
before considering another write, and uncertain game lighting is not replayed.
Cluster maintenance inspects fresh state before choosing another repair. The
worker does not read the retired autonomous queue, feed, or configuration. See
[Autonomous charter](autonomy.md) for scheduling and recovery contracts.

## Reproduce and validate

Read logs locally and project only content-free fields. The full log can
contain tool validation diagnostics; do not publish it as a benchmark artifact.

```bash
kubectl --context "$EXPECTED_CONTEXT" -n daedalus logs deploy/daedalus-backend-default -c backend --since=60m |
  jq -R 'gsub("\u001b\\[[0-9;]*m"; "") | fromjson? | select(.fields.event == "model_call_finished" or
    .fields.event == "tool_call_finished" or .fields.event == "run_finished") |
    {event: .fields.event, elapsed_ms: .fields.elapsed_ms,
     input_tokens: .fields.input_tokens, cached_tokens: .fields.cached_tokens,
     reported_cached_tokens: .fields.reported_cached_tokens,
     reported_cached_usage_calls: .fields.reported_cached_usage_calls,
     model_calls: .fields.model_calls,
     output_tokens: .fields.output_tokens,
     tool_calls: .fields.tool_calls, tool: .fields.tool}'
```

A missing cache count means usage is unknown. On the run summary,
`reported_cached_tokens` sums the attempts that supplied a count, and
`reported_cached_usage_calls` gives their number. Compare it with `model_calls`
before interpreting the sum as a complete run total.

```bash
make rust-check
cd builder
uv run python -m pytest tests/test_webscrape_concurrency.py \
  tests/test_webscrape_utils.py tests/test_tool_output_compaction.py
cd ..
docker buildx build --load --target backend --build-context skills=./skills \
  -t daedalus:workflow-check ./builder
docker build -t daedalus:redis-migration-check ./redis
builder/.venv/bin/python builder/migration/leaf_check.py \
  --image daedalus:workflow-check --redis-image daedalus:redis-migration-check \
  --report /tmp/daedalus-workflow-leaf.json
```

Compare serial and concurrent scrape measurements from the same candidate
image. This isolates scheduling from image/dependency changes. Synthetic peers
prove bounds and call/result correctness; live task quality, cache hits and
overall latency need subsequent matched workload measurements.
