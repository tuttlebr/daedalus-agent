# Shared protocol contracts

`model-profile.schema.json` defines the optional interactive chat `model_profile`
enum. The same generator produces `frontend/types/modelProfile.ts` and
`nat_helpers/model_profile_types.py`; API and backend policy code validate JSON
at runtime. The effort levels are `max`, `xhigh`, `high`, `medium`, `low`,
and `instant`. Omit the field to use the configured main model (`daedalus` for
Switchyard automatic routing). `default`, `deep`, `deep_max`, and `none` are rejected,
including in stored jobs; remove or replace them before resubmission. No legacy
profile aliases or environment variables are translated silently.

The full workflow lists `low`, `high` and `max` in `workflow.model_profiles`.
The Agent validates an explicit client choice against this list and forwards
`<main model>/<profile>` unchanged for the run. Switchyard defines the alias,
target and provider reasoning settings. The minimal workflow has no profile
list. The generic schema also accepts `instant`, `medium` and `xhigh`. Each
requires an advertised profile and a matching gateway alias. An unavailable
profile fails before model invocation.

Set the main model to `daedalus` for Switchyard. A tier alias is invalid as a
server default. Only authenticated scheduled jobs use `daedalus/autonomy`.
The gateway owns the mapping from that workload name to a target. Skill
loads and request types cannot promote a profile.

Upgrade Switchyard before the Agent. An older `workflow.model_routes` table
still advertises choices when each value is exactly `<main model>/<key>`.
Replace it with `model_profiles` before editing the list. Combining the two
keys, remapping a name or supplying a nonempty `request_model_profiles` or
`skill_model_profiles` table fails startup. Resubmit queued requests with
retired profiles using an available choice or automatic routing.

`source-policy.schema.json` is the canonical source selection shape for Chat
and the autonomous worker. Generate the TypeScript interfaces, Python
TypedDict/constants, and Rust enums/structs for both schemas with
`python3 scripts/generate_protocol_types.py`. Commit all generated outputs,
including `builder/runtime/src/protocol.rs`. Run
`python3 scripts/generate_protocol_types.py --check` to detect drift; the builder
test suite and `make rust-check` enforce this check. Builder tests also check
source catalog membership.

The generation step needs only Python's standard library and does not run when
serving requests. It preserves the existing optional JSON fields and IDs.
Generated types are not runtime authorization: the existing sanitizers,
source-policy planner and approval gate remain responsible for their own
boundaries. Unknown stored fields remain compatible with current readers.

Streamed intermediate steps retain their compatibility envelope and tolerant UI
fallbacks; this generator does not define or validate the entire streaming API.
