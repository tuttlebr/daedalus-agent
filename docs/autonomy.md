# Autonomy

Autonomy opens on **Custom automations** by default. Choose a saved task to
read its latest result. On small screens, choose the category and task from
the two menus. Use **View fullscreen** on a response to read it in Chat’s
document viewer. **Run history and evidence** opens earlier attempts.
**Task settings** contains instructions, notifications and the controls to
edit, pause or remove the task. **Add automation**, **Ideas** and
**Automation JSON** expand on demand.

A blocked task should explain what is affected, what the owner can do and how
to verify the fix. Missing repository, deployment or service access should
produce useful guidance.

The dashboard reads the latest result for each area and saved rule, running
actions, queued work and up to 30 pending ideas. **Run history and evidence**
requests up to ten recent results on demand from the signed-in user's
`GET /api/autonomy/state?history=<area>`. A custom rule requires a `ruleId`.
A named Home rule can also supply one. Each result includes up to three short
evidence descriptions and the first recommended step when available. A saved
action may outlive its detailed run. Raw service responses, evidence references,
skipped actions, worker diagnostics and continuity notes stay on the server.

Refresh, checks, pause/resume, cancellation, import and feedback actions show
progress and completion or failure. A queued check stays distinct from running
work and verified completion. When you return to Autonomy, the dashboard reads
the current settings and work. While visible, it refreshes on status updates and
polls every 15 seconds in case the connection drops. A failed refresh keeps the
last successful view. Reads started before a settings change cannot undo it.

Open **Add automation**, then use **Describe an automation** to write a request in plain language. **Preview
automation** translates it into supported settings without running tools or
saving changes. The progress indicator shows elapsed time. **Cancel preview**
keeps the draft and invalidates the request, including a response already
being parsed. **Edit preview** changes the interpreted task, tools, interval
or local times, weekdays, months and missed-start window. Game-lighting previews
include the team and scene. **Review changes** returns to the preview. To revise
a built-in settings patch, change the instructions and preview again. Missing
details produce a question. Unsupported requirements produce a limitation. **Save automation** applies the reviewed plan. Failed requests retain
the draft and any clarification answer. Planning failures identify unavailable
services, access failures, timeouts or invalid model output and give a next step.
Intentional limitations and model refusals display **Automation blocked** with
the reason. An unavailable operation found during validation also explains the
block; retrying alone does not grant access. Saving while Autonomy or Home is
paused does not resume it.

For example:

> At Steelers kickoff, set the house lights to the "Go Steelers!" scene. Only
> check on Sundays, Mondays and Thursdays from September through February.

This adds a separate football lighting rule with weekdays `[6, 0, 3]` and months
`[9, 10, 11, 12, 1, 2]`. It preserves the existing MSU rule. Discovery and game
activation both obey these filters in Eastern time, including daylight saving.
The default preview checks hourly and allows a 15-minute missed-start window.
The worker verifies the game start and resolves the named Hue scene at runtime;
the preview does not claim the scene exists. Home lists saved rules with pause,
resume and removal controls. Removing a rule cancels its pending work; stopping
an in-flight request does not undo effects already applied.

Natural-language requests can create independent custom automations using the
configured service tools. For example, a weekday weather check can use the weather
tool, and a calendar task can use the connected calendar service. The planner
reads the current tool catalog for the signed-in user, including deferred MCP
schemas and configured unattended approval policies. Missing access or tools
produce a concrete limitation; the built-in lighting recipe does not restrict
other tasks to Hue or particular sports.

Custom automations run at a regular interval (five minutes to seven days) or at
specified daily times in Eastern time, with weekday and month filters. Conditions
are evaluated when the task runs; this is polling, not continuous monitoring or
an event subscription. Daily times have a configurable one-to-sixty-minute
missed-start window, defaulting to fifteen minutes. Nonexistent spring-forward
times are skipped and repeated fall-back times run once. The planner asks for
missing scheduling details and must preserve all requested conditions.

Choose **Run Now** on a saved custom automation to queue one extra run,
even outside its usual hours, weekdays or months. Its regular schedule stays
in place. For example, running an hourly task at 8:40 leaves its 9:00 run due.
The worker still checks the saved conditions and tool permissions. Pauses,
verification holds and personal scheduling settings still apply. If the task
is queued, waiting to retry or running, wait for it to finish before requesting
another run.

The preview records the necessary tool names and complete task instructions.
Saving rechecks tool availability. Runtime calls remain scoped to that saved
list and pass the existing exposure, schema, service authorization and
non-interactive approval gates. Discovery of a selected service does not authorize
its other operations. The model sees the saved operations, their connection
tools, and the available clock, skill, output lookup and reporting helpers.
The runtime filters the list again after each connection. If the service
provides none of the selected operations, the model receives an error.
New tools become eligible through the service catalog
without adding a domain-specific acceptance rule. Existing game-lighting rules
and built-in responsibility settings retain their behavior.

### Check a website

Include **Browse websites and allow private sign-in** (`browser_tool`) when
editing a custom task that needs a live page. Check for that tool in a new
preview before saving. A plain text scrape alone cannot control a tab. A
personal schedule also needs the tool in the account’s approved list.

For a public website, the task can open the URL, read text and controls,
ask about a screenshot and follow links or navigation buttons using fresh
references. The scheduled menu excludes typing, coordinate clicks, downloads
and form submissions. A site can still run scripts when clicked. Only give
access to sites and accounts you trust.

For a private lookup such as a mileage balance, open Daedalus over HTTPS.

1. Choose **Website sign-in** on the saved task. If the task already reached
   the site, this opens its tab. Otherwise enter the site’s HTTPS address.
2. Confirm the address in the private view. Sign in or complete the site’s
   human check yourself. Do not put passwords or verification codes in task
   instructions. The agent cannot observe or operate the private view.
3. Choose **Return to agent**, then **Run Now**. Returning control alone does
   not request another run. The task can now read signed-in information.
   After typing, only the site’s cookies move to a fresh tab at its home page.
   A click-only check may let you share the current page.

The tab belongs to the signed-in account and the exact saved rule. Chat and
other tasks cannot reuse it. The browser closes it after five idle minutes,
30 minutes total or a worker restart. A successful lookup should close it
sooner. A later run may need another login. Some sites reject this browser
or rely on more than cookies. In that case the report should describe the
limitation without claiming the lookup succeeded.

### Manage a saved task

**Custom automations** puts holds and uncertain results first. **Reviewed by
you** records acknowledgement of the exact attempt. The execution result stays
visible after review. If a write might have happened, reconcile the affected
service before taking another action. The worker's report rejection flag and
known legacy worker messages distinguish validation failures and interruptions.
An ongoing retry leaves the previous attempt's note and time visible.

**Pause all**, **Pause category** and **Pause task** change separate settings.
A task may also be blocked by worker availability, personal scheduling, tool
access or a hold. **Edit** preserves the rule ID, pause setting and untouched
schedule values. The plan API compares the original rule inside the atomic
update and rejects a stale edit. A rejected edit keeps the draft. **Remove**
asks for confirmation. There is no undo or rollback of remote effects.

### What the controls can establish

- The scheduler supports only `America/Detroit`. An interval of 86,400 seconds
  stays an elapsed day even when clocks change. A local clock time uses the
  configured missed-start window. The worker records due times for queued work,
  without forecasting future dispatch. The next run is unknown until queued.
- Preview checks the interpretation. There is no dry-run API for a custom rule.
  The tool list describes permitted operations. The result has no separate
  service name or structured effect receipt. Read the summary and evidence for
  reported changes. Missing fields are unavailable.
- A completed System health inspection says nothing about whether every job
  passed. The view highlights explicit failed-job language in the summary and
  evidence. Individual check states are unavailable as structured data.
- Discuss in chat preserves a snapshot. Reopen Autonomy for current review
  and scheduling state. History expires with worker retention.
- **Settings → Advanced → Connections** reads saved authorization only.
  Google Workspace provides no connection test or verification timestamp
  through this API. Refresh rereads storage. Reconnect clears the saved
  authorization.
- **Settings → Advanced → Memory Center → Needs attention** opens the failed
  and timed-out operations from the same window as its counts. A retention
  operation has no reliable link to an individual memory or source document.

The signed-in frontend calls `POST /api/autonomy/plan` to preview and `PUT` to
save. The private Rust route `/internal/autonomy/plan` uses the configured main
model with discovered schemas as context, without tool execution, persisted
conversation or activation. `/internal/autonomy/capabilities` returns the current
unattended tool names for preview and save validation. It requires Rust
preparation and does not require enabling the optional public model endpoint.
The frontend accepts one complete JSON object. If the model writes a short
introduction first, the frontend discards the introduction and validates the
entire remainder. Multiple objects, trailing text, incomplete streams and tool
calls fail the preview. A successful validation logs the request ID, plan type
and whether an introduction was present. Saving appends each new rule atomically.
Repeated saves of the same plan do not duplicate a rule. Settings edits reject a preview if the configuration changed.
Planning errors return a stable `code` and a public `error` message. Server logs
record the failure stage, code, upstream HTTP status when available, and an
opaque request ID also returned in `X-Request-Id`; they omit instructions,
credentials and raw provider responses. These diagnostics stay out of the UI.

Expand **Automation JSON** to download the current configuration as a template,
then upload a complete configuration or a partial settings object (up to 128 KB).
Uploads are validated against the same generated contract as the API and shown
for review before **Apply JSON**. Omitted fields are preserved, invalid fields
are rejected, and failed saves retain the upload for retry. JSON configures built-in responsibilities and custom tasks through the same
schema. Tool availability and service permissions are checked again at execution.

The saved task determines the detail and format of the result. A routine check
can use one sentence. A report can include paragraphs, lists, sources and
qualifications. Put a text answer in `outcome.summary`, up to 16,000
characters. The dashboard, run history and new chat discussions use
Chat's renderer for Markdown, tables, code, math and sanitized inline HTML.
Standalone HTML opens in a sandboxed preview with a code view. Paragraphs
retain line breaks. For long reports saved as a single line of plain text,
the viewer separates sentences and displays consecutive findings marked
`(1)`, `(2)` as a numbered list. The saved result stays unchanged.
Evidence and next steps remain plain text.

For an HTML daily summary, include **Render the Daily Summary in HTML**
(`briefing_renderer_tool`) and the necessary source tools. The runtime keeps
the validated page from this tool or `sandbox_html_response_tool` separate
from the report. The model gets a short receipt and still submits the result,
including any gaps. After report validation, the runtime sends the complete
fenced page in `autonomy_document` on the worker’s stream. The delivery
limit is 4 MiB including the fence. A renderer error or oversized page should
yield a sourced explanation instead of a truncated document.

For a custom standalone HTML page, select `llm_sandbox_tool` and
`sandbox_html_response_tool`. The sandbox writer and HTML collector use
the same workspace for that account and execution ID. Each attempt starts
with a different workspace. The browser and Chat use separate scopes.
Chat file publication stays unavailable to the worker.

The worker commits a completed or partial task’s document with its run.
The dashboard lists only its run ID. The viewer fetches
`GET /api/autonomy/state?document=<run_id>` for that account when opened.
It verifies the retained run and document digest before returning content.
The text report stays available if loading fails. Removing the run removes
the document. Earlier reports saved without a document keep their original
text until a new run produces a page.

For a blocker, explain the impact, the next step and
how to check it worked. Proposal titles allow ten words and 80 characters.
Benefits allow 35 words and 240 characters.

A rejected standalone charter report gets up to two
correction attempts using only the submission tool and the evidence already
collected. Submitting the same invalid draft twice stops correction. If a
read-only task has no safe fallback, a changed draft can use the remaining
attempt even when it breaks the same rule. After a write attempt,
a repeated error ends correction even when the draft changed.

The validator also checks which observations belong to the task. For example,
calendar discovery can correct a report containing games before publication.
The scheduler checks the current game identity and available space when it saves
the result. If it rejects the observations, the worker discards the entire batch
and closes that attempt under the same lease. It never repeats the action to
repair a report.

When only the note fails validation, the runtime keeps the original findings
and asks for `outcome.summary` alone. This also applies to a missing, blank or
non-text note. The worker rechecks the other fields and task ownership before
allowing this repair. The runtime checks the combined report against the
original schema. A revision cannot silently remove a game or calendar event.

A missing, blank or non-text note requires a valid replacement. Only a draft
that exceeds the character limit can qualify for a [fallback note](#fallback-notes)
after correction ends.

For other exhausted reports, the backend sends an error event
with code `invalid_autonomy_report` and a boolean `mutation_attempted`. The
worker saves a failed outcome if the runtime recorded no attempted mutation.
After an attempted mutation it saves an uncertain outcome and asks the owner to
check the affected service before another run. Older workers and untyped stream
failures use the existing uncertain interruption record.

To check what the user received, match the worker's `run_committed` event to
the Agent run ID in `backend_run`. The worker emits it after saving the result.
A successful backend request can still yield a partial run or a failed save.
The entry contains only the task kind, status, mutation flag and run ID.
Older workers may log only rejected reports.

For example, this partial upload changes only cluster-check cadence:

```json
{
  "responsibilities": {
    "cluster": { "intervalSeconds": 1800 }
  }
}
```

The autonomous worker owns built-in responsibilities and user-created tasks:

- **Custom automations:** execute the saved instructions with selected service
  tools, according to each rule’s own schedule.
- **Local calendar:** discover practical dates and community activities, then
  reconcile individual events through the user's connected Google MCP account.
- **Game lighting:** discover configured teams’ football and men's basketball schedules and apply
  the configured scene once at each game start. Unreachable lights are skipped.
  MSU is the default; additional rules can target other teams. There is no
  end-of-game action.
- **Cluster maintenance:** investigate unhealthy workloads, preserve diagnostics,
  clean up failed pods, restart workloads and perform bounded configuration or
  resource repairs. Software upgrades are recommendations only.
- **Continual improvement:** use preferences and outcomes to propose additional
  responsibilities. A proposal does not grant new execution authority.

### How scheduled work learns

Use **Give feedback** beside a retained result to choose **Helpful** or
**Needs work** and optionally leave a comment of up to 300 characters.
**Edit feedback** lets you revise or clear it while that result is displayed.
For example, you can tell a forecast check to compare hourly readings.
Keep secrets out of comments. Future checks send relevant feedback to the
configured model. The worker takes a snapshot when it claims a task, so a
change applies to later claims. Feedback expires with its detailed run.

The worker builds a comparison from the signed-in account's run history.
It matches the task kind and rule, including the saved version for custom
automations and the event identity for calendar updates and game activations.
Each check can see the three most recent ratings and comments for that scope.
It counts outcomes across the last eight matching attempts. After a partial,
failed, deferred, uncertain or negatively rated result, the next check can
compare a previous completed result and a short description of its evidence.
After two consecutive setbacks it checks the missing prerequisite first and
looks for another permitted approach. A clean completion resets the streak.

If a report needed a correction, the next matching check gets specific
guidance for checking the result field or validating the report. A clean report
ends that reminder. The worker derives these signals from stored outcomes,
including corrections on successful runs. It never uses a rejected draft as
an example. Feedback and past results cannot authorize changes, verify a
write, clear a hold or alter a schedule. The worker includes at most 1,000
characters of each prior result in later prompts. It keeps the full saved text.

The improvement review gets counts for up to 30 attempts per responsibility,
up to six recent action summaries per area, settings and continuity notes.
It sees aggregate ratings from other tasks. Their comments, raw observations
and evidence references stay out of this comparison. Up to ten prior idea
decisions have reserved places in its list of 30 ideas. A matching title and
benefit cannot revive a dismissed or accepted idea under a new ID.

From **Ideas**, choose **Draft automation** to copy the displayed title and
benefit into an empty composer. Add the schedule and any conditions, preview
the plan and review its tools before saving. Drafting and **Mark useful**
leave scheduling unchanged.

Cluster checks include Daedalus's own services when within configured scope.
They discover actual workloads, correlate logs with previous outcomes, recheck
prior repairs and retain bounded follow-up notes. Improvement reviews can inspect
that evidence through read-only tools and propose a hypothesis with a validation
plan. Repairs remain within the existing cluster task boundary; code, prompts,
deployment changes and additional permissions remain proposals. The agent does
not autonomously rewrite or deploy itself, or change its evaluation criteria.

Dates and schedule windows use `America/Detroit`, including daylight-saving
changes. All-day calendar entries remain date-only; timed entries use explicit
offsets and the Michigan timezone.
Calendar and sports discovery default to six-hour intervals, cluster checks to
15 minutes, and improvement review to daily. Individual intervals and pauses are
configurable; **Pause all** also stops an active backend request. **Check now**
queues eligible checks without creating duplicate pending work. Home checks each
enabled rule that is within its configured days and months.

### Discussing a scheduled result

Choose **Discuss in chat** beneath a result to open a saved conversation for
that attempt. The server looks up the run under the signed-in account and copies
its timestamp, status, full public result and up to three evidence descriptions. Raw
service responses and evidence reference fields stay in the run record.
Reopening the same result returns the same chat. While a retry is running, the
button still opens the completed attempt shown in the dashboard. A result whose
run record has expired has no discussion button.

The chat shows when the check finished in Eastern time. **Copy result** copies
the original note. Older discussions still show their plain note. Follow-up
questions use the saved snapshot. The stream worker sends `tool_choice: "none"`
on every turn. **Open Autonomy** returns to the controls for that area without
starting a check. For older notes without an area, it opens the last area viewed.

## Personal scheduling

The primary account keeps its existing schedule and built-in responsibilities.
An operator can also assign the worker to other accounts for custom tasks.
A saved task alone cannot start a personal schedule.

1. In **Autonomy**, check the available tools under **Personal scheduling**.
   If no worker is assigned, you can still save a draft or a task.
2. Open **Add automation**. For example, ask “Every weekday at 7 AM Eastern,
   check the forecast for Ann Arbor. Mention whether I need a raincoat.”
   Review the schedule, instructions and tools, then choose **Save automation**.
3. Review all the saved tasks. **Enable my automations** lets the worker run
   enabled custom tasks while the browser is closed. This covers future tasks
   saved within the same tool list. Pauses still apply. If another tab edits
   the list during confirmation, refresh and review it again.
4. Select **Notify me in Chat when the result changes** on any task you want
   to follow. **Turn off scheduling** stops future checks and keeps your tasks.
   Cancellation of in-flight work is best effort. Check the connected service
   if an action might already have happened.

### Chat notices

Chat shows counts for custom tasks that need verification and for changed
results you follow. Choose **Review in Autonomy** to read the latest note.
You can discuss a retained run in Chat. **Mark result as seen** acknowledges
only the version you read. If a task needs verification, confirm the actual
outcome using its verification controls. Turning off notices cannot release a
hold.

Following a task starts with its current result marked seen. If the task has
never run, its first result counts as a change. The comparison uses the status,
the public note and the rendered document’s digest when present. A new timestamp alone stays quiet, but different wording
can trigger a notice. Multiple changes between visits collapse to the current
result. The worker preserves the latest result for each saved rule beyond
the detailed history limit, subject to the one-year cutoff. Once the full run
expires, the note remains readable but cannot start a new discussion.

Chat reads `GET /api/autonomy/attention` when opened, on return to the tab,
on socket connection and after `autonomy_status` events. It receives counts
only. A disconnected browser catches up on return. This sends no external
messages and makes no extra model calls. Per-rule preferences and the digest
of the last seen result live in the account's `chatAlerts` state.

### Assigning the worker

Keep `autonomousAgent.userId` set to the existing primary login. Add the
following list under the existing `autonomousAgent` section of the site values.
Use exact, case-sensitive login names and tool names from this installation.

```yaml
personalUsers:
  - userId: 'alex'
    allowedTools: ['nws_weather_tool']
```

The default list is empty. The chart accepts up to eight distinct extra
accounts, each with 1–100 unique tools. Start with a single read-only check.
Each account gets its own lease, polling loop and failure backoff. They share
backend and inference capacity. The assignment displayed in Autonomy reflects
deployment settings. Verify operation with a completed check. Avoid promoting
a personal login to primary as a workaround. The primary runs the full charter
and does not require personal activation.

The frontend derives the account from the session. It sends the personal tool
list to the private planner, which filters the discovered catalog. The frontend
checks the plan again on save. The worker masks built-ins and rules outside
that list even for imported JSON. The runtime still enforces its own tool
policy, service permissions and required approvals. Its internal scheduling
helpers remain available.

The chart gives the frontend and worker the same `AUTONOMOUS_USER_ID` and
`AUTONOMOUS_PERSONAL_USERS` (JSON). Standalone operators should set both on
both processes. The frontend also reads `AUTONOMY_WORKER_SUSPENDED`. Without
account settings a legacy standalone frontend cannot display assignments.
`AUTONOMY_RUN_ONCE` supports the single-account setup only.

The signed-in account enables personal scheduling separately from config
imports. The frontend checks the reviewed custom settings and stores the exact
tool set in `autonomy:<user>:charter:personal`. A missing permission or a
different set blocks scheduling. Removing a login from the deployment leaves
its data intact. Restoring the same login and tools can reactivate its prior
permission. Use **Turn off scheduling** before removal, or **Remove previous
permission** afterward, to require a fresh confirmation. Allow old workers to
exit before relying on a changed policy.

## Configuration and identity

Set `autonomousAgent.userId` in the Helm chart to the actual account that owns the
Google MCP connection. The worker sends that authenticated identity to the
backend; the model never supplies a user ID to tools. An existing valid or
refreshable Google grant is reused without a chat session. If the grant is
unavailable, the run records the limitation without opening interactive consent.

`GET/PUT /api/autonomy/config` reads or patches the signed-in user's charter.
Unknown keys, retired modes, invalid timezones and out-of-range settings are
rejected. The Python model in
`builder/autonomous_agent/src/autonomous_agent/charter.py` owns the config schema;
regenerate the frontend contract with:

```sh
builder/.venv/bin/python scripts/generate_autonomy_contract.py
```

JSON settings include calendar selection, local sources/preferences/reminders, lighting
team, sports, scene and device selection, extra `lighting.rules`, weekdays
(Monday=0 through Sunday=6), months (January=1 through December=12),
missed-start allowance, cluster contexts and excluded
namespaces, cluster-managed configuration, non-node LAN verification source,
maintenance boundaries, tool-call budget and run deadline. Defaults limit each
run to 40 tool calls and 600 seconds. The missed-start allowance is 15 minutes.
A game that is already beyond that window is recorded as expired.
Custom tasks live in `responsibilities.automations.rules`. Each requires `id`,
`title`, `instructions` and `allowedTools`; `dailyTimes: []` selects interval
checks. Daily times are `HH:MM` strings. Rule IDs must be unique within their area.
The area itself has an `enabled` switch and its rule list. JSON arrays replace
existing arrays, while natural-language creation appends one rule atomically.
Each extra lighting rule needs a unique `id` and a `title`; omitted optional
fields use the standard lighting defaults. JSON arrays replace the existing
array, so include all rules when uploading `lighting.rules`. Use natural-language
creation to append one rule without replacing others.

Calendar destination selection uses the configured ID, a saved user preference,
or the only writable calendar. Multiple writable calendars with no preference
require a selection before a write. Existing calendar events are read before
writing and source changes are compared with previously observed remote state so
user edits can be preserved. Event descriptions carry a stable source marker.

## Execution boundaries and recovery

Once a custom task uses half its tool budget, the runtime shows the remaining
calls on each research turn. Connections count toward the limit. Report
submissions are exempt. At the limit the model can only report what it verified
and identify gaps. A Kubernetes check that covers all namespaces can use
one compact `listResources` call per kind. Check `matched`, `returned` and
`truncated` before claiming full coverage. Keep narrower scope restrictions.

The frontend and autonomous worker share Redis. The frontend derives the
account from the signed-in session. The worker uses the configured login,
with one lease per account. The Helm chart grants the worker access to
`autonomy:*` across accounts. The backend and chat stream worker cannot
read those keys directly. Application code separates users within that
shared keyspace. See [Redis access rules](../helm/daedalus/templates/redis-init-configmap.yaml).

| Redis key                          | Contents                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| `autonomy:<user>:charter:state`    | Actions, retained runs and their feedback, calendar records, notes, ideas and alert preferences |
| `autonomy:<user>:charter:config`   | Saved settings and rules                                                                        |
| `autonomy:<user>:charter:personal` | Tools approved for personal scheduling                                                          |
| `autonomy:<user>:charter:lease`    | Current worker's lease token                                                                    |

Worker transactions check the lease and configuration again before commit.
The frontend uses compare-and-set writes against the same state. Feedback
attaches to an exact completed attempt. The worker does not copy it into a
shared knowledge base or train model weights. Explicit memory calls still
use the authenticated account's Hindsight bank.

After a custom task changes, the worker excludes advice from other revisions
and older notes without a recorded revision. It keeps identifiers for earlier
possible changes so it can check for duplicate effects. Holds still apply
across revisions.

An idle worker poll checks the state, configuration and lease at commit time.
It skips the state write when the serialized contents already match Redis.
Recovery and expiry still persist on polls that find no due action.

The worker records intent before contacting the backend. A restarted worker
marks interrupted dispatched work uncertain. Lighting is not replayed after an
unknown outcome. Calendar reconciliation searches the stable remote event marker
before any write. Cluster checks inspect fresh state before choosing another
repair. Deferred work is bounded by the configured attempt count and backoff;
a result cannot classify an attempted mutation as deferred for automatic retry.
Calendar work deferred without a mutation can be reconsidered on a later source
check after the discovery interval, allowing restored Google access to unblock it.
Explicit pre-stream admission refusals from the internal backend use bounded
deferred retries, including during rolling deployments. Interrupted streams and
server/gateway failures remain uncertain and do not authorize blind replay.
After a mutation, the runtime requires a successful state read from the affected
service before accepting completed or partial status. The agent still must
compare that evidence with the intended result; a successful read alone does not
establish application recovery.

If the agent tries to finish too soon, the runtime closes write access for
the rest of the run. It offers the report tool and only authorized reads of
services that still need verification. This check comes before correcting
report fields. It uses the remaining tool and iteration budgets, with one
turn per outstanding service and one spare turn for a failed read. For
`add_memory`, use `get_memory` after the last write to check the saved facts.
An earlier search, an empty result or a write acknowledgement cannot verify
the change. When the reads finish, the agent submits a fresh report using the
new evidence. If verification is unavailable, report the effect as uncertain.

Custom tasks also retain their own notes and recent outcomes. Editing a rule
invalidates queued work from its previous configuration; removal cancels pending
work and stops an active request. An uncertain result, or a failed run that
attempted a mutation, holds that rule to avoid repeating unknown effects.
**On hold until verified** means the scheduler will skip that rule. Check the
affected service for missing or duplicate changes. Once it is safe to run again,
confirm the displayed attempt and select **Clear hold**. This preserves the
original result and pause settings. Daily rules wait for their next scheduled
time. Interval rules wait one full interval from confirmation. A stale
confirmation cannot release a newer attempt. Other rules continue independently.

### Fallback notes

After [report correction](#validation) ends, a completed read with evidence
can use a factual note based on the saved findings. The original note must
have exceeded the character limit. Attempted changes,
skipped work and recommendations rule out a fallback. This applies to sports
and calendar discovery, system health, learning and custom checks. A discovery
count describes the returned observations, including an empty result. The
scheduler still validates ownership, identity and capacity.

A rejected report records its reason, submission count and backend request ID
privately when available. Failed calendar event reports with a confirmed
no-write receipt can be reconsidered after the discovery interval if a fresh
discovery returns the same event. The attempt limit, dismissal and remote
marker checks still apply.

The runtime filters the initial and discovered tool lists for each built-in
responsibility. It checks actual arguments again before execution. A cluster
check can use `getRolloutStatus` to read workload state after a restart.
Service authorization still applies. Discovery
cannot execute calendar or lighting writes. The built-in responsibilities cannot use generic
shell/delegation tools or skill scripts, Helm mutations, software image changes or
persistent-volume deletion. Custom tasks can use explicitly selected tools that
the service permits unattended; saving a rule never changes service permissions. Cluster repairs use workload restarts, pod cleanup, ConfigMap data merge
patches, or strategic patches of named containers' resource requests/limits.
Strategic patches preserve container images and unmentioned containers.
Built-in cluster application checks may use `execInPod` only for a bounded HTTP(S) GET with
`curl --fail --silent --show-error --max-time 10 <health-url>`. Shells, uploads,
redirects and arbitrary commands remain unavailable to built-in cluster tasks. A pod-origin health check
does not qualify as non-node LAN verification.

Cluster-managed configuration is the durable source. Before a configuration or
resource patch, read the current object, create a `daedalus-autonomy-backup-*`
ConfigMap containing its JSON snapshot in the same namespace, and read it back.
The runtime binds that successful backup to the source object, namespace, and
explicit Kubernetes context before allowing a patch. Backup ConfigMaps cannot
be overwritten or deleted by charter tasks. Retain the backup identity and a
rollback patch in the action evidence. If a required namespace is unwritable,
leave the repair deferred.

Inspect ownership before changing desired state. For Helm/GitOps-managed fields,
use an available authoritative in-cluster source or report the external-owner
limitation. The charter does not edit repositories or Helm release records and
does not claim direct patches will survive external reconciliation. Preserve fixed
NodePorts, ingress routes, ordinary LAN client access and inter-service
connections. Changes to network behavior require inventory of affected consumers
and verification from a non-node LAN source. If those prerequisites cannot be
satisfied, defer that change rather than claiming a successful repair. Never
interpret failed-pod deletion as root-cause recovery without verification.

`GET /api/autonomy/state` returns the compact dashboard projection.
For **Run Now**, POST `{"operation":"run","responsibility":"automations","ruleId":"weather"}`
with the saved rule ID. The server queues the current revision under the signed-in
account and returns the action ID. The same endpoint accepts built-in checks,
cancellations and idea feedback. Marking an idea useful does not grant new execution
authority. Cancellation closes the backend stream; uncertain remote effects
remain recorded. Periodic action and
run histories use `maxRunsStored`; event identities remain for a year or while
their calendar event is still upcoming. Expired calendar snapshots are removed,
while user dismissal identities remain. Prompt context includes the selected
calendar record or at most 100 discovery records.

## Retired implementation

The research-feed modes, exploratory lanes, feed similarity dedupe, goal cadence
scheduler, model-authored workspace personas, and their HTTP endpoints are
removed. The charter uses a separate namespace and does not read or migrate old
queued research into executable tasks. Old Redis data remains inert so replacing
code does not delete user history. No compatibility switch activates the retired
worker.

## Rollout compatibility

For personal scheduling, roll out matching runtime, worker and frontend
versions with `personalUsers: []` first. Verify the primary account, then add
a personal login. For rollback, turn off personal schedules, let active work
finish and restore the prior roster and release. Keep the Redis state for
reconciliation. Never move a personal account into the primary slot to retry
a failed run.

Deploy the updated backend/runtime and autonomous worker before the frontend.
The new worker reads existing version-2 configurations with an empty custom-rule
list by default. Older workers and frontends reject the new `automations` field,
so upgrade them before saving a configuration with custom tasks. Keep a copy of
the pre-upgrade configuration for rollback; pause custom work and restore a
compatible configuration before reverting application versions.

## Validation

The charter unit tests cover date-only windows, daylight-saving offsets, stale
announcements, schedule changes, repeated observations, missed starts and digest
deduplication. `builder/tests/test_autonomous_store.py` runs against disposable
Redis to exercise real transactions, lease transfer, concurrent claims,
cancellation and restart handling. Enable it with `PYTEST_USE_REAL_REDIS=1` and a
disposable `REDIS_URL`, or run `make test-integration`. Frontend config, API, store
and dashboard tests cover the same user-facing contracts. Runtime changes require
`make rust-check` and an HTTP request against the built image; unit checks alone
do not prove a real connected calendar, Hue bridge or cluster is reachable.
`builder/migration/autonomy_http_check.py --image <backend-image> --redis-image
<redis-image> --preparation rust` exercises the charter against synthetic MCP
and model peers; repeat with `--preparation python` for the alternate preparation
path. It verifies per-user Google grants, read/write task separation, partial
lighting, bounded calls, and upgrade/duplicate-mutation rejection. It checks the
custom tool list before and after discovery, an unavailable operation, and the
last permitted read. Completion
checks use the actual worker schema and Pydantic validators, including safe
correction of invalid fields, timestamps, source URLs, duplicate identities,
missing evidence, event ordering and oversized observed state. Successful
reports also pass through the scheduler. The check covers task ownership and
recovery of completed checks after repeated formatting errors. It verifies
that a summary correction cannot remove an observation or repeat a write.
The memory and calendar cases exercise a premature report, a blocked extra
write, missing and failed reads, and verification across two services. Correction
reuses completed research within the same run. Three successive worker runs
verify that the next request includes the correction and rating, then drops
the reminder after a clean report and omits the cleared rating.
The Docker / Compose Smoke CI job runs
this check on the built backend with both preparation modes before release. It
holds an interactive chat open across a failed automation and verifies the chat
still delivers its answer.

The former autonomy briefing publisher and schedule are removed. Pending legacy
`daily_summary` jobs are cancelled without model dispatch or publication. Old
`summary` and `maxSummariesStored` configuration fields are ignored on read/import
and omitted from exports. Historical briefing data stays inert in storage for
compatibility and is never returned to the dashboard. Both Chat and saved
custom automations can still use the daily-summary skill on request.
