---
name: daedalus-review-and-remediate
description: Audit and remediate Daedalus bugs, dead code, conflicting contracts, latency, tests and hooks across the Agent repository.
---

# Daedalus review and remediation

Fix confirmed issues by default. Honor review-only and focused requests.
Read applicable instructions, `CONTRIBUTING.md`, `docs/architecture.md` and
the [repository guide](references/repository-guide.md). Verify against current
code. Record revisions, local edits, available services and baseline failures.
Preserve unrelated changes.

Inventory routes, workers, tools, schemas, storage, deployment wiring, tests
and hooks. Track review status and blockers for each subsystem, test module
and hook privately. Cover all five areas where applicable. Prioritize data
loss, incorrect results, lifecycle races and visible stalls. For each finding
record location, trigger, expected vs actual behavior, cause, impact, fix
and verification. Distinguish hypotheses. If work is divided, review first
and assign disjoint edits without shared build or tree-wide changes.

## Review areas

1. **Bugs.** Reproduce through real callers and configuration or identify
   the violated contract. Trace state through failure, timeout, cancellation,
   retries, reconnects, duplicates and concurrent users. Fix the owner.
   Preserve identity, error semantics and durable state. Show the regression
   fails before and passes after, including recovery and adjacent paths.
2. **Dead code.** Check Next.js file routes, YAML and dynamic registrations,
   factories, package data, CLI, Docker stages, generated code, optional
   configurations, migrations and compatibility readers. Remove only proven
   unreachable code and exclusively owned tests, assets and dependencies.
   Regenerate manifests and locks with repository tools. Verify supported
   configurations and flag uncertain reachability.
3. **Conflicts.** Compare UI, API, worker, Rust, Python, schemas, persistence,
   tests and docs. Distinguish intentional layer differences. Choose by public
   behavior, ownership, compatibility, measured performance and maintenance
   cost. Update callers together. Preserve stored and wire formats or supply
   an explicit migration.
4. **Latency.** Trace browser → Next.js → Redis queue → worker → Rust →
   provider, tools and Python → SSE → Redis/WebSocket → browser. Measure
   first feedback, useful content, completion and durable recovery separately.
   Attribute queueing, setup, repeated I/O, copying, buffering and renders.
   Match inputs, builds, model, services, cache and load. Report sample size
   and justified distributions. Preserve bounded concurrency, order,
   backpressure, cancellation, deadlines, user scope and recovery. Never
   replay actions for speed. Limit claims to the measured path.
5. **Tests and hooks.** Read every in-scope module. Compare discovery, CI,
   Make targets, markers, fixtures, mocks, environment gates and coverage
   against production. Check assertions actually execute and catch controlled
   faults. Inspect async handling, shared state, timers, skips and stale
   snapshots. Verify each hook's filters, stages, dependencies, filenames,
   working directory, failures and autofixes with disposable valid and invalid
   cases. Preserve coverage floors, meaningful checks and CI parity. Remove
   tests only for retired behavior or equivalent coverage.

## Finish

Update affected docs, examples, schemas and generated bindings with code.
Verify commands and defaults. Keep repository facts in the linked guide,
workflow changes here and dated measurements in local reports. Update the
guide for changed ownership, paths, toolchains, tests or gates. Use full
paths and Make targets checked by `scripts/check_maintenance_skills.py`.

Run focused regressions then applicable gates with disposable services.
Test registration, provider and runtime changes against the built backend.
Check protocol drift. Run pre-commit on changed files, inspect fixes and
repeat to stability. For full audits cover all CI jobs, whole-suite coverage
and all-files hooks. Live writes, publication and deployment require their own
authorization.

Review the final diff for stranded consumers, stale docs and weakened checks.
Continue through the inventory. Report coverage, fixes, removals, tradeoffs,
measurements, validation, documentation and workflow changes, failed or
skipped checks, residual risks and blockers. Limit conclusions to reviewed scope.
