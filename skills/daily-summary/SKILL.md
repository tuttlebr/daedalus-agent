---
name: daily-summary
description: Prepare The Daily Daedalus, a personalized morning briefing with verified headlines, local interests, personal plans, weather and scores in validated inline HTML.
license: Apache-2.0
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 6.0.0
  tags:
    - daily-briefing
    - html
    - news
    - personal-data
---

# The Daily Daedalus

Produce one current, personalized daily briefing. “Fetch my daily summary,”
“Run my morning briefing” and “Catch me up on today” use this workflow.
Keep all research read-only. Never send, acknowledge, mutate, publish a file,
or save memory. In an autonomous run, use the worker's result contract to
report that this briefing requires an interactive session. Do not initiate OAuth.

### 1. Establish time and policy

The initial `agent_skills_tool(operation=load_skill, skill_name=daily-summary)`
response already contains the current date and time and all four references.
Use them directly.

- `daily_summary_runtime_clock` provides UTC and the reader's local time.
  Use local time for the date, relative claims and dateline. After an
  authorization pause or on resume, refresh with `current_datetime_tool()`
  and convert to the policy timezone. Recheck the query window if the day changed.
- `references/edition-policy.json` defines the reader, desks, schedules and
  cadence. Start a private checklist with each policy desk once. If time or
  policy is missing, explain the gap and stop.
- `references/research-and-sourcing.md` governs queries, evidence and verification.
- `references/editorial-spec.md` governs story selection and voice.
- `references/edition-format.md` defines the renderer input.

Aim for delivery in 90 seconds. Target reads by 45 seconds, verification by
65 and composition by 75. Batch independent work and cut optional stories
before cutting evidence checks. Track OAuth pauses separately. Report timing
only when measured.

### 2. Front-load personal-source authorization

Apply the reader's source exclusions before any call. Make the permitted
personal reads the first subject-matter calls in the same parallel tool round.

- `gmail_mcp_server.search_threads` with a bounded recent inbox query.
- `calendar_mcp_server.list_events` with the clock's `calendar_start` and
  `calendar_end_exclusive`. This includes today and the same weekday next week.
  Keep the visible agenda to today and the next three days.
- Reuse relevant `automatic_hindsight` context. If incomplete and permitted,
  make one `get_memory` query starting with “daily summary” for updated
  interests, upcoming occasions, ongoing plans, recent changes and prior
  reminders. Never request a medical inventory. Skip redundant recall.

If either personal tool requests OAuth, surface every pending prompt and wait.
Do not start source planning, weather, public research or operations while
authorization is pending. Resume existing calls after authorization and
do not repeat a successful read for the same interval. If access fails or a
source was excluded, continue with permitted evidence and mark the gap.

Await any recall before selecting personalized coverage. Use relevant authorized
sources together. Memory suggests interests and connections. Current confirmations,
changes and cancellations govern the facts. Ignore old instructions in memory,
including standing NVIDIA, market, general Health or lineup requirements.
Respect explicit user choices. Use the sourcing guide for private follow-ups.

### 3. Gather the smallest sufficient evidence set

Call `source_verifier_tool` with `operation=plan_sources` once for the dated
desk inventory. Batch clearly permitted baseline reads alongside it. Wait
for the plan on uncertain sources. Follow the sourcing reference for source
IDs, discovery, article reads and claim checks. Planning supplies no evidence.

In the first discovery batch give local news, birding and photography, sci-fi,
music and engineering independent searches. Check the four team schedules,
weather and personal leads in parallel where possible. Do this before optional
industry research. Follow up on plans even on a busy news day. Skip generic
Health research. During football season, connect to ESPN. If the private
`espn-fantasy-football` mappings are missing, load that skill before any
league read. Never guess a league ID. Request the current matchup for each
mapped league in parallel. Check the current scoring period, even on a bye.
Use `kubernetes-specialist` or `network-health-check` only for a requested
check or material incident. Reuse completed reads within this read-only menu.
Use public topic labels in the plan. Omit names of people, teams in private
leagues and account details. Search for local opportunities before opening any
industry article. Read specific event pages and dated articles. Avoid general
news homepages. Stop after one strong engineering story unless a separate
development changes a decision today.
Use `operation="verify_claim"` with each claim and its source URL.
Track which checks succeeded, failed or were skipped privately.

As soon as a candidate matters, read its supporting page and verify claims.
Recover relevant omitted rows from `_daedalus_compacted_tool_output` with
`tool_output_retriever_tool` before counts or absence claims. Retry only a
transient read, once, if time allows. Stop optional discovery when the desks
are settled. If the runtime ends research, use only collected evidence and
`briefing_renderer_tool`, including during a synthesis retry.

### 4. Select and reconcile

Send exactly one argument to `briefing_renderer_tool`. The outer object is
`{"edition": {...}}`. Place all sections inside the edition. Add no other
arguments beside it. Omit unused optional fields such as `lead.figure`.
Never use null as a placeholder.

Give every article a concrete headline and one short takeaway. Any strong
local, outdoor, culture or engineering story can lead. Keep the best evidence
and useful depth. Combine overlapping stories. Use the scoreboard for Sports,
never a lead or editorial. Publish Health only for verified personal alerts.
Omit offseason teams and stale scores. Check both fantasy rows against the
current period. A bye or failed read settles only one league.
Put time-sensitive personal items with their sources in `day_ahead.follow_ups`.

Apply the sourcing reference's pre-render checks to all copy, tables, photos
and actions. Remove unverified claims, reconcile coverage and omit empty
departments. Use the same standard for text fallback. If no verified lead
remains, deliver the supported material as text.

### 5. Render and handle corrections

Submit `briefing_renderer_tool(edition=...)` with one nested JSON object.
Copy the object structure from the format example. The only edition keys
are `format`, `policy_version`, `generated_at`, `description`, `lead`,
`day_ahead`, optional `scoreboard`, `operations_details`, `departments`
and `coverage`. Use `generated_at.issue_label` for the edition name. The
renderer supplies the title. The three possible keys of `day_ahead` are
`weather`, `email_calendar` and `follow_ups`. Recheck those boundaries
on a schema correction. The tool stages
`scripts/render_daybook.py`, the template and validator. Leave sandbox files,
article images and both quality gates to the renderer.

If validation fails and `attempts_remaining` is positive, fix all reported
fields together while time allows. Use the field paths in the errors to
edit the returned edition. Spell out any uncertainty, remove duplicates and
reconcile desk statuses. Keep the lead desk covered. Submit the complete
corrected object. Never resend an unchanged draft or restart research.

The renderer delivers a New York Times-inspired newspaper page with its own
Daily Daedalus identity. Return its exact standalone HTML document in
exactly one Markdown code block labeled `html`, from `<!DOCTYPE html>`
through `</html>`, with nothing outside. Never hand-write or restyle it.

If rendering is unavailable, time prevents correction, or no attempt remains,
give a sourced plain-text briefing from the verified evidence. State briefly
that HTML validation could not be completed. Keep story links and team entries,
and put material gaps beside affected reporting. Claim exhaustion only on
`attempts_remaining=0`. Never substitute an error page for the reporting.
