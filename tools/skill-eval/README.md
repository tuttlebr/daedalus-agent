# Offline skill evaluation

`make eval` runs paired cases and writes `.cache/skill-eval/report.json` plus a
terminal summary. Prepare the runtime once with `make skill-eval-image`; the suite
itself uses `--pull=never --network=none`. Override `SKILL_EVAL_IMAGE` for an already
cached compatible Python 3.12 image. Measurements record the digest pinned in
`runtime.json`, not the local image ID, which differs between Docker's
containerd and classic image stores; an unpinned override records the local ID. No source credentials, home directory, Docker
socket, evaluator, assertions, or sibling skills are mounted into the executor.

The [scoreboard fixture](tests/fixtures/scoreboard/) preserves the helper and
public cases from the retired fantasy recap skill. The adapter measures its
output and exit status with the helper present and absent. An absent helper
reports `not run` with exit code 2. The private gate replays the original
holdouts against the same fixture. These results cover the evaluator only.
The fixture stays outside the runtime catalog and the automatic edit policy.

For active skills, run the builder tests in
[test_skill_catalog.py](../../builder/tests/test_skill_catalog.py) and
[test_tool_skill_alignment.py](../../builder/tests/test_tool_skill_alignment.py)
to check discovery, loading, resources and enabled tools.

Case files use JSON-form YAML (the strict JSON subset of YAML, parsed without a
third-party YAML dependency). Each has `id`, `prompt`, `input`, and nonempty
`assertions`. Assertions carry a behavioral `claim`, `kind` (`exit_code` or
`json_equal`), `equals`, and a JSON `path` for equality. Optional `workspace`
assertions use `kind: file_json_equal`, a relative `file`, `path`, `equals`, and
`claim`. Every claim must pass to earn the case's single rubric point. Unknown
assertions fail closed. Tests passing can be represented by the task process's
exit code; arbitrary verifier commands from cases are never executed.

The committed absent baseline is measured first. The separate installed reference
records which cases already pass. Regression means losing a previously passing
case or changing the absent baseline. A known failing regression case may exist
before its fix; it earns zero until an observed run passes. A broken helper fails
against the installed reference even when it cannot score below the absent floor.

The evaluator, adapter, case files, baseline, and installed reference are protected
inputs, outside the optimizer's editable surface. The optimizer may propose only
bounded replacements in one skill, excluding `evals/`. It must call the trusted
host evaluator, mounting only the candidate skill into the isolated executor.
Changing any protected input requires separate human review, never an optimization
round. Public regression cases do not substitute for private held-out tasks.

An independent judge authors held-out cases in `tools/skill-eval/heldout/`, outside
the skill and optimizer surfaces. Editors must never load that directory; the
gate returns only aggregates. The deterministic editor accepts bounded textual
replacements and cannot access judge data or change the judge.
Run with `--private --cases /judge/cases` to emit only aggregate results; any failing
held-out assertion rejects the candidate. Never send case contents or diagnostics
to the editor. If exposed, retire that holdout and obtain an independently authored
replacement. A general editor with unrestricted host access is outside this trust
boundary; production enforcement needs a separate judge account/runner and a
required branch check. A local report file is evidence, not an unforgeable approval.

The repository maintenance skill has a separate
[reviewed optimization path](../skill-loop/README.md#repository-maintenance-skill).
`maintenance_bridge.py` supplies registered candidate skill bytes to the unchanged
maintenance evaluator. Its output paths are restricted to fresh controller-owned
cache files; it cannot overwrite a committed baseline or reference. The reviewed
gate keeps human approval outside the editor, binds it to the measured diff, and
validates the resulting commit receipt in the existing CI admission command.
