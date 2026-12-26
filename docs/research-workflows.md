# Research output and evaluation

Research mode sends excerpts and lets the agent fetch omitted passages as
needed, reducing how much text it resends on later model calls. It defaults
to disabled, including in `backend/tool-calling-config.yaml`. The full workflow manages accumulated reads separately when the serving model approaches its context limit.

## Repeated source searches

During one run the Rust agent compares the source identifiers and passages
returned by native Perplexity search and read-only MCP repository searches.
The first code-search receipt explains the index’s coverage. When another query returns only material already seen, the next model round
receives a reminder to answer from a verified source or open the source itself.
For a question about a pinned repository, that can mean checking its README and
the relevant implementation before reporting an evidence gap. A new source or
passage resets the reminder. Polling tools keep their normal behavior, and user
steering starts a new comparison.

## Output contract

Set `enable_research_mode: true` on the webscrape function to expose
`output_mode: research`; also register `tool_output_retriever_tool`. Both Rust
and Python preparation support the mode, including renamed scrape tools.
The default `full` mode uses its configured output-token limit.

Research mode retains the complete converted Markdown and source attribution
before the output layer selects verbatim excerpts. The user-scoped cache and
exact retriever recover omitted evidence. Archive failure preserves the source.
References expire; missing or expired evidence must be reported as unavailable.
A preview cannot establish absence. Full-text, verbatim, count and absence
questions retain the full-content path.

The per-result excerpt and later grouped archive both use the identity-bound output retriever. For the grouped policy, see [long-running workflows](long-running-workflows.md#context-during-a-run).

For exact-output requests, [final-only presentation](tool-correctness.md#final-only-answers)
withholds text accompanying tool calls and publishes the completed final model
answer. Tool receipts and control events remain available. The evaluator scores the
final answer as returned.

## Checking a public claim

`source_verifier_tool` fetches the URL and asks its configured model to check
the claim. Only a [completed model answer](responses-accumulation.md#text-responses-for-python-tools)
can supply a verdict. A corrected verdict replaces the draft before the next
Agent turn. The critic must return one JSON verdict. Conflicting objects,
repeated keys, arrays and malformed wrappers leave the claim unresolved.
The critic can quote JSON in its evidence.

An unsupported claim and an unreachable source are valid findings.
A failed critic leaves the claim unresolved. Its receipt carries `status` and
`verdict` set to `error`. The Agent wraps the receipt in the standard
[tool error envelope](tool-correctness.md) and counts identical failures toward
the run's retry limit. The error identifies the failure category and omits
the provider's response body. The [built-image check](../builder/migration/leaf_check.py)
checks the receipt and continuation after a correction and a provider failure.

## Configuration identity

Preparation logs include a versioned digest of selected instructions, schemas,
tool policy and context settings. Version 2 includes the effective repeated
error limit alongside the iteration limit. Each model-call log identifies its
advertised catalog digest, including schemas added by discovery. Digest inputs exclude API
keys and conversation messages. Evaluation manifests record source and image
identity as well as the effective workflow and workload.

The [paired evaluator](../evaluation/tool-correctness/README.md) accepts
allowlisted workflow overlays and checks routing identity. Keep the model,
workload and routing fixed when comparing candidates. Missing provider identity,
usage or cache-hit evidence remains unknown. Exercise the model and check
which tool it selects and how it uses the result.

## Validation and promotion

The deterministic built-image checks exercise actual conversion, storage,
retrieval and preparation with scripted external source/model transports:

```bash
builder/.venv/bin/python builder/migration/research_check.py \
  --image <candidate-image> --redis-image <redis-image> \
  --report /tmp/research-contracts.json
builder/.venv/bin/python builder/migration/response_check.py \
  --image <candidate-image> --redis-image <redis-image>
```

They check omitted Unicode evidence, attribution, final-answer binding,
cross-user isolation, expired references and preservation on archive failure.
Response checks also cover retries, cancellation, steering, heartbeat delivery
and incremental streaming. `make migration` includes both checks.

Before enabling research mode, run the real-model comparisons in the
[evaluation guide](../evaluation/tool-correctness/README.md#research-evidence-recovery)
as well as the broader paired correctness suite. The workloads cover multiple
sources, unavailable evidence, exact JSON, citation binding and steering after
completed reads. Required evidence must be retrieved without repeating source
fetches. A smaller payload does not compensate for a failed assertion.

Freeze acceptance limits before collecting results, retain every failed or
stopped attempt, and use a fresh output directory for each candidate. Store
manifests, logs, measurements and promotion decisions outside repository
documentation. Report serialized input, model/tool rounds, latency and usage
separately: a retrieval round can reduce recurring input while increasing
latency. To assess cost, tail latency or briefing quality in production,
measure those separately on representative workloads.
