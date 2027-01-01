# Capability and prompt ownership

Paths are relative to the repository root. These are navigation aids, not a frozen
capability catalog. Verify ownership against current code and refresh this map
when it changes. Start with `docs/architecture.md` and the affected YAML sections.

| Surface                    | Current source and what to trace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Primary workflow           | `backend/tool-calling-config.yaml`: functions, function groups, workflow tools, instructions, source registry, model profiles, and special-purpose tool subsets. This file is a home deployment with personal integrations.                                                                                                                                                                                                                                                                                                                                                          |
| Minimal workflow           | `backend/local-chat-config.yaml`: starting configuration. Keep shared behavioral contracts consistent where applicable, without copying home integrations into it.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Configuration loading      | `builder/runtime/src/config.rs`, `builder/runtime/src/yaml.rs`: inheritance, environment expansion, validation, native ownership, and policy handling. Use the workflow's `instructions` field; inspect current support before adding any alternative key.                                                                                                                                                                                                                                                                                                                           |
| Model-visible preparation  | `builder/runtime/src/preparation.rs`, `builder/runtime/src/agent.rs`, `builder/runtime/src/provider.rs`: selected tools, instructions, request-specific menus, and actual provider payloads.                                                                                                                                                                                                                                                                                                                                                                                         |
| Added runtime instructions | `builder/runtime/resources/tool-policy.json` supplies the shared tool execution rules. `builder/runtime/src/tool_contracts.rs` selects the first tool menu and recognizes short progress updates. `builder/runtime/src/agent.rs` attaches recovery guidance to tool results for invalid calls, repeated failures, and autonomy completion. It also reviews a tool-free turn that announces work. These instructions are assembled at runtime. Count them separately from the workflow YAML.                                                                                          |
| OpenShell worker           | `builder/runtime/src/worker.rs` and `builder/runtime/src/worker/host.rs` run the same Rust loop over a private pipe. Check projected workflow fields and the host's schema checks when adding a capability. Both v1 clients and the briefing renderer accept `openshell` and `bubblewrap` discovery. Preserve the `bubblewrap-agent-workflow` skill ID.                                                                                                                                                                                                                              |
| Native tool schemas        | `builder/runtime/src/` tool modules and `builder/runtime/resources/`: follow preparation into the actual schema/default description and dispatch implementation. A YAML description need not be the entire emitted definition.                                                                                                                                                                                                                                                                                                                                                       |
| Python tools and fallback  | `builder/daedalus_runtime/tools.py`, `builder/daedalus_runtime/service.py`, and the selected tool package: explicit factories, schemas, description overrides, and fallback preparation. Do not assume a similarly named Python implementation is unused.                                                                                                                                                                                                                                                                                                                            |
| MCP capabilities           | `builder/runtime/src/mcp.rs`, `builder/runtime/src/authorization.rs`: include/exclude filters, `initial_tools`, `defer_discovery`, connect descriptions, tool overrides, schemas, authorization, and `max_concurrency` (overlap for `read_only` tools only). MCP descriptions can be overridden per tool; verify the emitted definition.                                                                                                                                                                                                                                             |
| Runtime skills             | `skills/AGENTS.md`, `builder/runtime/src/agent_skills.rs`, `builder/agent_skills/`: task routing and on-demand instructions. Runtime skills do not create tools or permissions. Follow their local guide before changing them.                                                                                                                                                                                                                                                                                                                                                       |
| Background work            | `builder/autonomous_agent/src/autonomous_agent/prompt.py`, `builder/autonomous_agent/src/autonomous_agent/backend_client.py`, `builder/autonomous_agent/src/autonomous_agent/worker.py`: charter task prompts, user-scoped Google MCP, independent schedules, durable action records, and concise owner handoffs. `builder/autonomous_agent/src/autonomous_agent/charter.py` owns strict configuration/results; `builder/autonomous_agent/src/autonomous_agent/scheduling.py` owns task identities and recovery; `builder/runtime/src/autonomy_policy.rs` enforces task tool limits. |
| Human-facing behavior      | `frontend/server/chat/`, `frontend/pages/api/chat/async.ts`, `frontend/server/compat/`, `frontend/types/sourcePolicy.ts`: request controls, source selection, receipts, and final responses. Compatibility agent runs add a subordinate `[CALLER_INSTRUCTIONS]` message and request `response_mode: final_only`; `daedalus-model` instead forwards caller tools/history through `builder/runtime/src/model_endpoint.rs`, without the agent catalog or prompt. Follow the owning path when a prompt assumption depends on UI behavior.                                                |
| Configuration delivery     | `deploy.sh`, `docker-compose.yaml`, `helm/daedalus/templates/config-backend-default.yaml`, `helm/daedalus/values.yaml`: which file is mounted and how overrides reach the runtime. Editing YAML is not a rollout.                                                                                                                                                                                                                                                                                                                                                                    |

In isolated connector mode, `builder/runtime/src/worker/connectors.rs`
replaces the YAML menu with `connectors/catalog.py` entries permitted by
`connectors/policy.py`. Trace scheduled plans in
`builder/autonomous_agent/src/autonomous_agent/connector_jobs.py` and
retention in `frontend/server/chat/retentionAuthority.ts`. The normal site
workflow remains separate. Check `docs/connector-permissions.md` before
changing either catalog.

For deferred `mcp_client` groups with a static API key and `initial_tools`,
compare the readiness catalogue with the first menu for a new user. Verify
the same schema filters are applied. A real call must validate against the
caller's own session. Keep OAuth and per-user discovery as controls in
`builder/runtime/src/mcp_tests.rs`.

For GitHub, compare the remote `X-MCP-Tools` header with the local `include`
list and the menu after `github_mcp_server__connect`. Keep pull request search
read-only and creation unavailable. Test `fork_repository`, `create_branch`,
`create_or_update_file` and `push_files` with an isolated MCP peer. Each
write needs its own approval. Verify the fork owner and new branch in the
approved arguments and check that replay sends no second write. Follow a
successful result through `frontend/components/chat/McpApprovalCard.tsx` and
`frontend/server/chat/submission.ts`. The approving tab starts the next chat
job only from the latest saved result. Exercise the approval sequence in
`frontend/e2e/tests/agentic-app.spec.ts` and check that reload stays idle.

For geocoding, check that chat starts with `geocoding_mcp_server__connect`
and discovers only `find_places` and `reverse_geocode`. Both are read-only.
When testing a round trip, pass GeoJSON coordinates in longitude, latitude
order to the matching named arguments. A nearby match can be approximate.

Scheduled jobs identify themselves as daedalus/autonomy in
`builder/runtime/src/preparation.rs` and use the main connection. Change
workload destinations in Switchyard's config/routing/workloads.toml.
Plan previews in `builder/runtime/src/model_endpoint.rs` use the main model.
When evaluating recovery, include real tool receipts. In particular, the stage
router can treat a negated timeout line as a failure.

For owner-saved instructions, trace `frontend/server/procedures.ts` into chat
submission. An automation discussion uses the snapshot created in
`frontend/server/autonomy/discussion.ts` and the stream worker’s top-level
`tool_choice`. The Rust discovery loop tracks repeated source receipts in
`builder/runtime/src/search_progress.rs`.

Search narrowly from the affected surface, for example:

```sh
rg -n 'instructions|description|discovery_description|tool_overrides|initial_tools' backend builder/runtime/src builder/daedalus_runtime
rg -n 'workflow|daily_summary_tools|daily_summary_final_tools|source_registry' backend/tool-calling-config.yaml builder/runtime/src/preparation.rs
```

For affected capabilities, record a small local comparison: source/schema,
workflow exposure, description owner, dependent consumers, availability evidence,
and required checks. Use current emitted tool names after discovery; group names
and remote operation names are not interchangeable.

The deployed workflow has separate general-chat and daily-summary menus. Source
families also map to frontend policies; charter tasks have a separate runtime capability boundary. Preserve these consumers
when aligning a tool; `builder/tests/test_tool_skill_alignment.py` checks several
cross-surface contracts. A source-planning result does not prove its tools are
reachable, and a read-only label does not override the execution gate.

Check `daily_summary_discovery_queries` against the Perplexity Search array
and `daily_summary_feed_queries` against the RSS factory’s named scopes and
batch limit. The interactive Agent applies these defaults independently in
`builder/runtime/src/briefing.rs`. Test both call orders, explicit feed scopes,
a filtered web lookup, a scoped request, exact MCP duplicates and a schedule
excerpt. Exercise partial feed failures in `builder/tests/test_rss_feed_discovery.py`. In
`builder/runtime/src/agent.rs` check a long gap after the first event,
a fully silent retry and a stalled text fallback with current weather.
With ESPN connected, check the standard edition prompts for two distinct
league reads. A bye counts for one league. Scoped requests, steering and the
renderer-only phase must stay free of matchup prompts.

Follow RSS candidates through `Discovery::record_feeds`, the renderer's
executor state in `builder/daedalus_runtime/service.py` and the publisher
host checks in `skills/daily-summary/scripts/render_daybook.py`. Test a
corrected sparse edition in both rendering paths. Count the actual
`data-feed-headline` links in validated HTML and check that focused,
steered and empty cases add no section. See
`builder/tests/test_briefing_renderer_tool.py`.

Test `MatchupChecks` in `builder/runtime/src/briefing.rs` with fictional
league IDs. Check that unresolved mappings stay out of public searches.

For daily summaries, `daily_summary_final_tools` keeps the renderer available
after research. `builder/runtime/src/agent.rs` controls recovery after unreadable
arguments. Check the next tool menu as well as the error message. The
`RENDERER_WIRE_CASES` in `builder/runtime_http_check.py` exercise a fresh
edition, repeated unreadable replies, schema errors and successive renderer
corrections. `RENDERER_AFTER_VALIDATION` checks that two unreadable replies
after a rejected draft preserve its feedback. Check
the remaining attempts in the receipts, delivery on the last attempt and
text fallback after exhaustion. Verify that a forced repair names only the
renderer and disables parallel calls. Keep parallel research as a control.
Test a final successful read, a final rejected batch and a delayed text
response under the same synthesis limit in both preparation modes.
`RENDERER_WRAPPER` exercises a valid draft
with unrelated outer metadata. `RENDERER_OPTIONALS` checks a null lead
image, redundant masthead and two misplaced fantasy rows through both
preparation modes. Count the model calls and check both league names, the
projection and the action in the HTML. Check that conflicting fields fail in
`builder/runtime/src/tool_contracts.rs`. Completed lookups must run only once.

`skills/daily-summary/references/edition-schema.json` supplies the nested
renderer schema through `builder/nat_helpers/src/nat_helpers/briefing_renderer.py`.
An unavailable personal section requires empty agenda, actions and lookahead
arrays. For partial coverage, test each source alone as well as both together
in `builder/tests/test_daily_summary_renderer.py`. The renderer uses the cited
Gmail and Calendar group IDs to distinguish missing access from empty results.

The daily-summary clock in `builder/runtime/src/agent_skills.rs` and
`builder/agent_skills/src/agent_skills/agent_skills_function.py` supplies
the calendar bounds and next week's occasion date. Match the memory query
expansion in `builder/nat_helpers/src/nat_helpers/daedalus_memory_tools.py`
and `builder/runtime/resources/memory-tools.json`. For an explicit health policy
lookup, check `builder/runtime/resources/memory-policy.json` and
`builder/runtime/src/memory_tools.rs`. It keeps the requested search size and
skips the whole edition topic list. Run
`builder/migration/memory_tools_check.py` against the retained migration
baseline and both current images. Preserve the baseline's query suffix
when updating the current recall terms. Keep the displayed agenda
separate from the longer research window. Exercise sourced follow-ups, the
Health confirmation and team and fantasy score rows through both HTML gates.

Google Docs waits for discovery, so document tasks connect first. Gmail and
Calendar send their schemas on every request. The shared tool policy tells the
model to answer a described scenario from its supplied facts. In interactive
auto mode, `builder/runtime/src/tool_contracts.rs` recognizes some questions
about a stated situation. Before dispatch, `builder/runtime/src/agent.rs`
can return one round of `scope_review` results without executing the proposed
access. The menu stays available. Test a what-if alongside a request that
also asks for a real lookup. Trace the actual operation and any fresh call ID.
Discovery alone does not show that a record was read.

The skill dispatcher points Hue API and behavior questions to `use-hue-api`.
Test a worked example and a requested bridge read together. The example can use
the shipped procedure. The device lookup needs a successful Hue read.

Image generation and editing share `builder/nat_helpers/src/nat_helpers/image_brief.py`
(`ImageOptions`) and `builder/nat_helpers/src/nat_helpers/openai_images.py`.
Chat exposes them through `builder/visual_media/src/visual_media/visual_media_function.py`;
Create uses `builder/image_api.py` and
`frontend/utils/app/imageModelCapabilities.ts`. `.env.template` and standalone
tool defaults select `gpt-image-2.6-sunburst`; explicit deployment overrides
remain authoritative. Complexity is separate from quality and travels through
the pinned SDK's `extra_body`, as do GIF generation's `frame_count` and
`frame_duration_ms`, including multipart edits. Image-to-GIF accepts 2–16
frames and no masks. GIF output cannot stream; Create checks the prepared
format before selecting transport and rejects masks with GIF output. GIF previews/downloads
serve the signed animation, bypassing JPEG thumbnails. First-frame GIF inputs
in Create and chat share `builder/nat_helpers/src/nat_helpers/image_edit_source.py`.
Keep these contracts, automatic chat quality, Create controls, and
`skills/image-creation/SKILL.md` aligned.

For assisted edits, `render_image_brief` keeps the instruction to preserve
faces even when planning fails. Exact prompts bypass it. Check
`frontend/utils/app/imagePresets.ts` too. Create keeps the draft when an
upload switches it to Edit, so test presets before and after adding a photo.

For Sandbox v1, `builder/migration/llm_sandbox_http_check.py` checks the
model receipt and the publisher requests. Include a failed command with
changing request IDs, a missing workspace file, a valid preview and
complete bytes collected after a timeout. Check the call ID, error status
and upload count independently of agreement between the two adapters.
Run `builder/tests/test_briefing_renderer_tool.py` through render, validation
and collection. The renderer needs explicit timing evidence. It accepts
`Within time limit: True` and the legacy `Timed out: False`. Only a real
timeout should produce `Timed out: True`. Keep stdout and stderr intact.

For live public pages, `browser_tool` is a Python tool in
`builder/llm_sandbox/src/llm_sandbox/browser.py`. Check its operation contracts,
the `known_url_scrape` source registry and the built catalog fixture together.
Chat uses an authenticated conversation scope. A saved custom task needs
explicit tool access and its own scope based on the account and rule revision.
Compare the planning and execution menus in `builder/runtime/src/autonomy_policy.rs`.
Check the signed `follow` operation against the browser worker. Verify that
a fresh link works, a form is refused and a second task cannot see the page.
Both paths use the configured visual comprehension model for screenshots.
Test navigation, a click with a fresh reference and a
visual observation alongside a plain text scrape. Include a delayed search
inside a visible iframe. A link that would open another tab can supply
`navigateUrl` for an explicit `navigate` in the current tab. Check that the
model can distinguish a pending search from a confirmed empty result.

Test `options`, `select`, `check` and `read` against a dynamic form. Count
requests from a POST search and an explicitly authorized submission. For
`submit`, trace `frontend/components/chat/WebsiteActionReview.tsx` through
`frontend/pages/api/chat/website-review.ts` to `/v1/browser/review`. The
model can request a review. Only the owner can retrieve it or decide.
Verify a single click, a separate read of the website response and a
cancellation with no click. Include a stale form and a lost response.
Keep owner decisions out of the tool schema and the review ID out of chat.

Check the transition from a text fetch to Firefox on a temporary
verification page. The agent can use another source. For a site that
needs the user, trace `handoff` to `frontend/components/chat/WebsiteCheck.tsx`
and its private view. Test a check that clears before handoff, an expired
tab and a return to the agent without resubmitting the form. Verify a
click-only return with a result held only in the document and a clean
return after private typing, including after reconnect.

For website sign-in, follow `frontend/components/chat/WebsiteSignIn.tsx` and
`frontend/pages/api/chat/website-sign-in.ts` to `/v1/browser/sign-in` in
`builder/daedalus_runtime/service.py`. Only the interactive UI can send the
encrypted form. Keep the private operations out of `BrowserInput`. Check that
the assistant leaves the login tab open, follows the latest `signIn` guidance
and verifies access after submission. Test a direct form, a scripted form
requiring fresh consent, a private verification step and a missing tab.
Only the owner can open a new private page from the sign-in dialog.
Reopen the dialog after switching origins and check that the old fields,
key and consent cannot carry over.

For a staged site, `visual_media_tool` resolves the `sandboxHtml` path in an `imageRef` against the current conversation and sends the WebKit screenshot to its comprehension model. The `sandbox_tool` setting selects the execution service. For a requested standalone page, `sandbox_html_response_tool` reads the final file from that conversation and sends it directly to the chat preview. Use the [HTML review example](../../../../builder/visual_media/README.md#review-a-sandbox-site) to exercise the full path.

Test rejected preview arguments separately from file checks. The Rust loop
counts unreadable proposals and schema rejections together. The Python
adapter counts checked files. Use `builder/tests/test_llm_sandbox.py` to
verify the final allowed correction, exhaustion and a fresh request.

Autonomous completion also has a runtime-owned tool: the worker sends the schema
from `builder/autonomous_agent/src/autonomous_agent/prompt.py` as
`autonomy_output_schema`. `builder/runtime/src/autonomy_output.rs` adds
`submit_autonomous_result` only for that scoped request, and
`builder/runtime/src/agent.rs` validates and serializes its terminal arguments.
This tool is not a YAML function or an external action. Preserve the worker's
completion instruction and strict publication validation; final formatting must
not replay research. Charter completions additionally call the authenticated
`/runtime/v1/autonomy/validate` endpoint in `builder/daedalus_runtime/service.py`,
which calls `check_task` on the worker's `CharterOutput` model with the
runtime's `task_kind` before terminal publication. When `validated_findings`
confirms that only the note needs correction, the runtime advertises only
the outcome summary and merges that field into the original findings.
Test a missing or blank draft separately from one that exceeded the character limit.
Both preserve findings, but only the latter can receive a `fallback_summary`
for a completed, evidenced read. Check the entire result again, including
identity and task ownership, and retain the runtime's write guard. The scheduler
enforces the current queue limit and game identity during the fenced commit.
Compare a changed draft with an identical retry for the same error. A changed
read-only report without a fallback can use the remaining correction. For
note-only repairs compare the editable note. Match `run_committed` in the
worker to the backend run before crediting a completed result. The
diagnostics from `builder/autonomous_agent/src/autonomous_agent/prompt.py` expose
only safe schema locations and fixed guidance. The autonomous cases in `builder/runtime_http_check.py`
exercise this path against the built image for both preparation modes.
`builder/migration/autonomy_http_check.py` additionally verifies user-scoped
Google grants, background authorization failure, task write limits, partial
lighting results, mutation replay rejection, call budgets, cluster backup/read
binding before patches, and constrained application health probes.

For a rendered response, trace `autonomy_document` through the worker’s
`builder/autonomous_agent/src/autonomous_agent/backend_client.py`,
`builder/autonomous_agent/src/autonomous_agent/store.py` and the frontend’s
`getRunDocument`. Exercise
an edition larger than the report limit, rejected reports and run expiry.
A successful submission alone does not establish HTML delivery.

The Autonomy dashboard (`frontend/components/autonomy/AutonomyDashboard.tsx`)
shows current work, public results and bounded idea pages. The API projects
stored state through `frontend/server/autonomy/presentation.ts`; it excludes
briefings, run history, evidence, recommendations, notes and observed state.
`frontend/utils/app/autonomyPresentation.ts` bounds legacy text and carries a
legacy blocked report's first recommendation into its public note. No control
expands a result into raw diagnostics. A held custom rule requires explicit
owner confirmation for its current attempt through `verifyAutomation` in
`frontend/server/autonomy/store.ts`. Keep the worker's hold predicate aligned
with `needsVerification` in the dashboard projection. The briefing scheduler and publisher are
removed; legacy briefing jobs cannot dispatch and old data remains inert.
`frontend/components/autonomy/AutonomyJson.tsx` imports/exports supported settings.
While visible, the dashboard reloads through the authenticated API on
`autonomy_status`. In chat, `frontend/server/autonomy/discussion.ts` saves the
bounded note and optional display fields. `frontend/server/chat/submission.ts`
uses the stored run ID and note for follow-ups and keeps tools disabled.

**Run Now** in `frontend/components/autonomy/RuleInventory.tsx` queues one saved
custom task through `requestAutomation` in `frontend/server/autonomy/store.ts`.
Keep its rule revision aligned with `revision` in
`builder/autonomous_agent/src/autonomous_agent/charter.py`. Check a manual
run outside the calendar window and the next regular start. The worker still
enforces pauses, holds, revisions, personal scheduling and the saved tools.

In `builder/autonomous_agent/src/autonomous_agent/prompt.py`, tasks know they run
inside the human's Daedalus/Kubernetes environment with partial access. Blocked
notes give the owner a supported next step and verification in two or three
sentences. The worker prompt covers this directly. Reuse unchanged handoffs
and keep evidence and recovery context private.
`builder/autonomous_agent/src/autonomous_agent/charter.py` allows up to 16,000
characters in the public result. Match the detail and layout to the task.
Check multiline results in the dashboard, history and discussion. Only later
model prompts use excerpts. Keep the short proposal fields separate. The release CI
charter check exercises successive field corrections with the submission tool
alone, preserves the attempted-write receipt on exhaustion and checks an
overlapping interactive stream. See [Autonomy](../../../../docs/autonomy.md#validation).
Evolution still samples six actions per responsibility and respects task scope;
feedback is preference data, never permission for self-deployment or new actions.

For [personal scheduling](../../../../docs/autonomy.md#personal-scheduling),
compare the operator list in Helm with the [session policy](../../../../frontend/server/autonomy/worker.ts)
used by `frontend/pages/api/autonomy/state.ts`. Verify the restricted `personal_tools`
catalog at `/internal/autonomy/plan`, then check the actual dispatch in
`builder/autonomous_agent/src/autonomous_agent/store.py`. Include an imported
rule outside the list and a revocation. The [Chat notice](../../../../frontend/pages/api/autonomy/attention.ts)
uses `frontend/server/autonomy/presentation.ts`. Check the closed-browser
result, the account that sees it and the state after acknowledgement.

Natural-language automation authoring uses
`frontend/components/autonomy/AutomationComposer.tsx`,
`frontend/pages/api/autonomy/plan.ts` and
`frontend/server/autonomy/planning.ts`. The private planning endpoint in
`builder/runtime/src/model_endpoint.rs` uses the main model with the current service catalog as context, without tool
execution or persistence, independently of public model compatibility. Preview never activates
work; the frontend validates the model output against the generated charter
contract before applying a reviewed plan. Exercise
`frontend/server/autonomy/planResponse.ts` with a plain draft, a short
introduction and an ambiguous second object. Check the stream terminal events
and the separate save. Custom automations carry selected tool
names and instructions, interval or daily-time schedules, and independent lifecycle
controls. The authenticated capabilities endpoint rechecks tool availability at
save; runtime service authorization still applies. Lighting rules have independent IDs,
teams, notes and schedules; `builder/autonomous_agent/src/autonomous_agent/scheduling.py`
and the store/worker gates enforce Eastern weekday/month windows. Keep the
supported planner fields, worker capabilities and UI preview aligned. Run
`builder/runtime_http_check.py` with `--autonomy-plan-only` against a built image
to verify private inference with public compatibility disabled; the normal HTTP
suite also covers this endpoint. Planning checks include a Python-owned schema
to exercise the loopback catalogue request as well as native and MCP discovery.
The catalogue client rebuilds HTTP framing for its own payload while retaining
authenticated identity; callers must not supply its body length or destination.
Use real model samples to check interpretation separately.

For scheduled checks, follow the signed-in account's feedback from
`frontend/server/autonomy/store.ts` to
`builder/autonomous_agent/src/autonomous_agent/learning.py`. Check the next
worker claim after a corrected submission and a clean report in
`builder/migration/autonomy_http_check.py`. Inspect the first model request
for each claim. The correction event may precede a successful completion.
Verify removal, account separation and rule edits before attributing learning
to a model change.

For built-in and custom tasks, `builder/runtime/src/autonomy_policy.rs` filters initial
and discovered schemas. Inspect connection descriptions and the next model
request. Check an unselected sibling write and an allowed write with verification.
Try a malformed report immediately after a write. Only authorized reads of the
affected service and the report tool should remain. Count writes at the target
and check that the next report contains fresh evidence. A failed read must
leave the effect unresolved. Exercise both Rust and Python preparation.
`builder/runtime/src/agent.rs` reports remaining calls after half the budget
and switches to submission at exhaustion. In the worker, verify that only
tasks with the selected Kubernetes listing tool get its coverage guidance.

Both chat workflows share six writing rules in the paragraph before the
answer instructions. Keep the rules within 50 words and preserve the
exception for awkward or unclear prose. The default of one sentence under
25 words applies to interactive chat. Keep a caveat when
it changes the answer or what the user should do. Requested depth, voice
and exact formats take precedence. The home workflow answers from a
sufficient excerpt without looking for the full document. Check both workflows in
`builder/tests/test_backend_config_contracts.py`.

The shipped Kubernetes group preauthorizes its explicit allowlist with
`approval_policy: auto_approve`, including mutation/command tools. Results stay
in the agent loop; exact-call approval would terminate that run. Task scope and
compatibility guidance for interactive work live in the workflow instructions.
Server authentication and RBAC still apply.
Autonomous requests additionally require a charter task and pass the scoped
capability checks in `builder/runtime/src/autonomy_policy.rs`. Skill scripts,
generic shell/delegation, and software upgrades are unavailable to built-in
responsibilities. User-created automation tasks use their saved tool list and the
service's existing unattended permissions. Catalog discovery grants no new authority.
Do not restore per-call gating as a wording cleanup. The deployed-policy cases
in `builder/tests/test_mcp_approval_gate.py` and the Kubernetes sequences in
`builder/runtime_http_check.py` cover this contract; the latter exercises both
preparation paths against local model/MCP peers with the shipped group policy.

For recovery and evaluation identity, read `docs/research-workflows.md` and
`docs/tool-correctness.md`. `builder/runtime/src/harness.rs` fingerprints selected
configuration/catalog inputs. Inspect what a digest includes before using it as
evidence that two runs used identical conditions.

In automatic chat, `builder/runtime/src/agent.rs` gives the model a tool-free
round to hand control back after two consecutive batches of unavailable
calls. Check `CONTRACT_UNAVAILABLE` and the single-miss recovery control
`CONTRACT_UNKNOWN` in `builder/runtime_http_check.py`. Compare those with an
advertised call that needs argument correction, a tool hidden only in the first
menu, and a steering request during recovery. For executed failures, compare
the effective repeated error limit in the harness digest and check that
reordering object keys cannot extend the allowance.

MCP recovery distinguishes server-reported errors from uncertain transport
outcomes in both `builder/runtime/src/mcp.rs` and the retained
`builder/daedalus_runtime/mcp.py`. Received RPC errors preserve bounded diagnostics
and the session; neither client retries the call. Partial effects still require
verification. The shipped chat prompt keeps routine calls private, summarizes
recovery once, and verifies completion. `builder/runtime_http_check.py` includes a
legacy Kubernetes RPC-error continuation in both preparation modes. These fixtures
prove result delivery, not real-model wording. Context owns dynamic Kubernetes
resource resolution and command exit status; keep those mechanics out of prompts.

For pressure-dependent `manage_context` exposure, follow the advertised menu
through `builder/runtime/src/agent.rs` and
`builder/runtime/src/context_management.rs`. Check
both preparation modes using `builder/migration/context_management_check.py`.
The [runtime policy](../../../../docs/long-running-workflows.md#context-during-a-run)
gives the capacity, source and exact-retrieval contracts.
