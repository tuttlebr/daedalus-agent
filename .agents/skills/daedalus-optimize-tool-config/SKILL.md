---
name: daedalus-optimize-tool-config
description: Align backend/tool-calling-config.yaml with exposed capabilities and reduce prompt and tool-description costs.
---

# Optimize Daedalus tool configuration

Use the [repository map](references/repository-map.md) to trace affected
schemas, registrations, workflow exposure, discovery, overrides and callers.
Save the current files, revision and baseline privately, including local
edits. Preserve unrelated work.

## Establish the contract

Compare configured, advertised, authorized and reachable operations. Inspect
the effective instructions and tool menus before and after discovery, including
runtime additions, loaded procedures and worker prompts. A service outage
cannot establish a missing capability. Mark inaccessible schemas unverified.

For each change identify the owning contract, mismatch or repetition,
intended behavior and a test that could reject it. Edit the YAML or directly
responsible source. Keep mechanics in code, specialized procedures on demand
and a short routing cue in the advertised description.

## Reduce prompt cost

- Keep selection cues, exact identifiers, argument traps, units, JSON encoding,
  dependencies, recovery handles and consequential side effects. Remove prose
  that repeats the schema. Check independent callers before deduplicating.
- Keep global guidance focused on completion, evidence, scope, isolation,
  authorization, recovery and delivery. Keep ordinary replies short, requested
  deliverables complete and failures explicit. Preserve compacted evidence
  retrieval, publication checks and untrusted-content boundaries.
- Preserve infrequent tools, limits, source choices, credentials, permissions,
  routing and working connections. Require implementation evidence and task
  authorization to change exposure. Get approval for compatibility breaks.

## Validate

Follow [validation and comparison](references/validation.md). Compare matched
builds, model, route and cases. Measure configured text separately from emitted
schemas and model input. Check selection, arguments, completion, effects,
rounds, latency and usage. Replay the motivating case and an independent
regression. Use independent evaluation for substantial changes when authorized.
Static checks alone cannot establish performance or deployment.

Retain supported improvements only. Correct demonstrated failures or undo
only rejected edits. Stop when evidence or progress runs out. Update stale
paths, commands, helpers and guidance from verified findings. Keep baselines,
approval gates and evaluator rules independent. No automatic promotion,
scheduling, publication or deployment. Report changes, measured results,
checks, gaps and rollback location in local Markdown.
