# Tool execution contracts

The full workflow lists its local tools under `functions` and its MCP
servers under `function_groups`. The minimal chat workflow lists only the clock. Both preparation
modes use `builder/runtime/resources/tool-policy.json` for shared execution
rules. Python and Rust also read the clock description from that file.

## Configured tools

| Tool                         | Purpose and selection boundary                                       | Required evidence or inputs                                                                                               |
| ---------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `current_datetime_tool`      | Observe current date/time in the trusted request timezone            | `{}`; answer from its actual ISO timestamp                                                                                |
| `agent_skills_tool`          | Discover and load task procedures and resources                      | Explicit list/load operation; load requires `skill_name`; scripts are absent when disabled                                |
| `briefing_renderer_tool`     | Validate and render the canonical Daily Daedalus artifact            | Structured edition; renderer owns canonical HTML and delivery                                                             |
| `add_memory`                 | Persist explicitly requested, durable user information               | A declarative memory; identity comes from authenticated context                                                           |
| `get_memory`                 | Recall user-specific durable information                             | Semantic query; prefer already retrieved relevant context                                                                 |
| `visual_media_tool`          | Generate/edit images or analyze an image/video                       | Generate: prompt; edit: prompt and imageRef; analyze: question and exactly one media input                                |
| `domain_retriever_tool`      | Retrieve established reference passages from curated domains         | Query and advertised domain; recent news uses feeds or web discovery                                                      |
| `user_document_tool`         | Extract, ingest, or search uploaded documents                        | Ingest: one reference or a batch; extract: one documentRef; search: query; list: no document/search arguments             |
| `curated_feed_search_tool`   | Discover recent source-specific feed entries or retrieve one article | Query, or discovery query batch with per-query scope; no mixed single/batch inputs                                        |
| `tool_output_retriever_tool` | Recover original content behind a compacted result                   | Reference returned by compaction plus literal search or offset; required when omitted content could change an exact claim |
| `perplexity_search_tool`     | Discover public web sources and candidate URLs                       | Standalone query or bounded related queries; snippets are discovery evidence                                              |
| `webscrape_tool`             | Fetch source content from one known public URL                       | URL; read the page before treating its content as evidence                                                                |
| `nws_weather_tool`           | Observe official US forecasts and active alerts                      | Coordinates and bounded days; unavailable data is not an all-clear                                                        |
| `llm_sandbox_tool`           | Run bounded isolated commands and manage/publish files               | Explicit operation; execute takes argv or command; write requires path and content; read/publish require path             |
| `sandbox_exploration_tool`   | Run offline experiments and recover accepted files across sessions   | The Agent signs a grant for the user and conversation. Artifact reads need a run with an accepted output snapshot.        |
| `nvidia_docs_tool`           | Search the official documentation supported by its configured routes | Documentation query and supported product; no implicit access to local hosts or GPUs                                      |
| `source_verifier_tool`       | Plan sources, check a public claim against a URL, or audit citations | Plan: research question; verify: claim and source_url; audit: answer_markdown; these operations have separate arguments   |

MCP names, schemas, discovery, read/write classification, and authorization remain
owned by the configured server group and execution gate. Group `include` and
`exclude` names match remote tool names after trimming and casefolding, the same
way approval policies match them. Loading a skill never
adds permissions. Unknown tools are not executed. Discovery may add definitions;
it cannot silently replace an existing definition with a conflicting schema or
description. Missing MCP descriptions require a configured override; duplicate
remote names fail discovery rather than silently overwriting an earlier tool.

## Enforcement

When a user names an available tool explicitly, the first model request exposes
that tool plus the skill and original-output helpers. A named deferred MCP
operation exposes its connector. This reduces schema distraction; it does not
force a call, interpret quoted text as authorization, or change permissions.
The full authorized catalog returns on the next iteration, including after a
rejected proposal for an initially hidden tool. Questions without tool names
retain the complete catalog. Explicit API tool-choice requirements take priority.
Steering also restores the complete catalog so a redirected request is not limited
by names in the original message.

For an automatic first response to a request naming an available tool, text is
held until tool selection completes. If the model proposes an answer without any
calls, it gets one evidence review before answering. The unverified draft is
discarded. The review keeps automatic selection and explicitly permits answering
without tools for discussion, quoted instructions, prohibitions, or clarification.
It neither infers authorization nor forces a call. This adds a model round for
such no-call responses; semantic correctness still requires evaluation.

During chat, the Agent checks short English replies that announce an immediate
step such as “Let me read it.” If the model ends its turn there while tools are
available, the Agent keeps the run open for another model call. The model gets
the earlier tool results and can take the next authorized step, answer, or
explain a blocker. It can also confirm that the user asked for the wording
itself. Two consecutive progress-only replies end with an incomplete-response
error. These checks count toward the run's iteration limit.

The shared policy tells the model to answer a hypothetical from the supplied
facts and the relevant procedure. Users can also ask about their actual data
or request a live check. When a short English question asks what follows from
a stated situation, the runtime gives the model one chance to reconsider a
proposed lookup or action before it runs.

In interactive chat with automatic tool selection, the first such batch gets
a `scope_review` result with `executed: false` for each affected call. This
covers MCP operations, explicit memory access, document and domain retrieval,
web scraping and Perplexity searches. Discovery, skill loading and independent
calls such as the clock can still run. The result uses the proposed call ID
and stays in the tool conversation. It consumes no argument correction.
The model can answer immediately or request a real operation with a fresh ID.
That call goes through the usual validation and approval checks.

Steering starts a new scope decision. Caller-required tools, daily summaries
and autonomous work skip this review. The review leaves the advertised tools
and automatic memory recall unchanged. It can cost a model round on a genuine
request. The wording check can miss a scenario and the model can reissue a
call, so keep authorization and isolation checks in place.

`daedalus_runtime/tool_contracts.py` projects each native dispatcher's actual
parameter types into operation-specific constraints. The published schema and
Python invocation validator are the same contract. Disabled operations and their
unused fields disappear. Required values cannot be null, blank, or empty;
`write_file` intentionally permits empty content. Irrelevant fields and ambiguous
input alternatives are rejected before leaf I/O. The existing tool-specific
ownership, URL, capability, and service checks still apply.

The Rust loop caches validators by schema and checks every call
in a completed model batch before scheduling calls. Invalid calls receive
structured correction feedback and never execute; valid siblings execute under
the usual authorization and approval gates. The correction guidance travels
inside each rejected call's tool result, so the next request remains a tool
continuation for the current provider rather than a new user turn that a
routing gateway would classify again. Ordinary tools get one correction.
A second invalid proposal disables that tool for the remainder of the run while
other tools and synthesis continue. A successful correction restores its allowance
before disabling, but a disabled tool stays disabled until the next run.
Unrelated successes cannot reset an invalid tool's allowance. For a missing
required field, the correction lists the omitted keys once per object. The
Agent takes those names from the advertised schema. It keeps argument values
and private object keys out of rejection logs.
Missing facts must be resolved from supplied context, existing results or
available memory rather than guessed. Required-tool requests still fail if the
required capability cannot succeed. The final charter submission uses the bounded
report repair described in [Autonomy](autonomy.md#validation).

During automatic chat the model can recover from asking for an unavailable
tool by choosing an advertised alternative. If the same service advertises
a connector and the operation still allows correction, the first rejected
batch names the connector so the model can discover the operation. After two
consecutive batches containing only unavailable tools, the next round has
no tools. The model must use completed results, explain what remains
unverified and give the user a concrete next step. This round counts toward
the existing iteration limit. An attempted call or progress-only reply in
that round fails without dispatching or publishing the reply.

An advertised call in the batch interrupts the streak, even if it needs
argument correction. Steering resets the count. Tools hidden only for the
initial menu do not count. Daily briefings, autonomous tasks and explicit
tool requirements keep their own completion rules.

The two HTML delivery tools have separate allowances for arguments and
validation. Each tool can receive up to six rejected argument batches per
request. An unreadable proposal and a schema rejection count against the
same allowance. Neither starts validation. Each tool can check six drafts,
including the first, while time and model rounds remain.

For a standalone page, `sandbox_html_response_tool` checks the file from
the current conversation. A failed file check reports `attempts_remaining`
so the model can fix the workspace file and submit it again. An unreadable
preview call can be corrected in automatic chat when it was the only call
in the response. The Agent never replays file writes or publication for it.

Executed calls have a separate loop guard. When the same tool, arguments and
error recur `workflow.loop_guard.repeated_error_limit` times, the runtime
disables only that tool for the rest of the run. The limit accepts integers
from 0 to 100, with 0 disabling the guard. Reordering object keys in the
arguments has no effect on the count. Changing an array's order or an
argument value starts a separate count.

Calls already started finish and report their results. Queued calls of the
disabled tool are marked as skipped. Valid siblings of a call that exhausted
its argument corrections still run. The failed call's result directs the
model to continue with other tools and report the gap. A required tool that
can no longer run still causes an explicit failure.
Missing, duplicate, and reused provider call IDs end
the run immediately. IDs from rejected batches must not be reused. Interrupted
or undecodable model responses still never execute proposed calls.

For Sandbox v1, both adapters keep the execution details in the receipt.
A nonzero exit, timeout or explicit failure in a JSON report on stdout
counts as an error. The loop guard ignores request IDs and duration when
comparing failed commands. Changed diagnostics or file contents can justify
another attempt. A truncated preview alone does not indicate command failure.

`read_file` requires one file at the normalized workspace path and an empty
or omitted `missingFiles` list. The Agent withholds unrelated bytes from
both the tool event and the next model turn. An empty file or a labeled
preview is a valid read. `publish_file` also requires a successful collection
command and complete bytes before sending anything to the frontend.

Tool errors reach the model as an explicit `status: error` envelope. Repeating an
identical failure reaches the configured loop limit even when other successful
calls intervene. Approval, cancellation, and uncertain-write protections are
unchanged; schema validation does not authorize an action or prove semantic
success.

Memory tools keep the original text in the tool event. A failed recall or
write reaches the next model turn in the error envelope and counts toward
the repeated failure limit. A lost write response leaves the autonomous
reservation in progress. The Agent cannot confirm that write or repeat it
on the next attempt. A confirmed write still counts as successful if saving
the local receipt fails.

NVIDIA Docs includes the MCP result alongside the endpoint and product.
The Agent treats `result.isError` as a failed search even when the HTTP
exchange succeeds. An identically named field inside a document's
`structuredContent` is ordinary data.

An explicitly read-only MCP tool whose destructive metadata or arguments
conflict with that policy returns a nonterminal source error without executing.
It never creates an approval that the direct-execution endpoint would reject.
Other sources and synthesis can continue. Correct the connector metadata before
retrying the read; remote hints still cannot authorize a locally unapproved tool.
The approval UI retains backend rejection details rather than replacing them
with a generic failure. Exact-action credentials and mutation non-replay remain
required.

The briefing renderer advertises `edition` as an object. Rust preparation also
accepts a provider's serialized JSON object in that field by decoding it once
before catalog validation, only for locally configured `briefing_renderer`
tools. Decoding is bounded by the configured `max_edition_bytes` (200,000 bytes
by default, capped at 1,000,000). The full tool schema and the renderer's sourcing
and HTML checks still apply. Plain text, JSON fences, malformed JSON, arrays,
and recursively encoded strings remain invalid. Other tools and direct Python
renderer inputs retain their existing types; Python preparation does not apply
this compatibility decoding. The original provider call remains in model history,
and a valid decoded edition executes once with the same call ID.

For an interactive briefing, the Agent can also receive a valid edition
with extra fields beside it. It rebuilds the one-argument envelope only
for a single call to the local renderer. Recognized sections move inside
the edition. Conflicting values, invalid sections and oversized envelopes
remain subject to normal rejection. The runtime drops unrelated wrapper
metadata only after the reconstructed call passes the full tool schema.
Content validation and HTML checks still run before delivery.

The same check handles a v1 edition with a redundant masthead title or a
null lead image. It preserves titles inside the newspaper. Fantasy rows
supplied beside the scoreboard can move into `scoreboard.fantasy`. The
Agent accepts the spellings `league_name`, `current_score`, `projected_final`
and `projection` when their values agree with any existing fields. A number
becomes display text, a null score or projection becomes “Unavailable” and
a blank alert disappears. A missing required field still fails. The Agent
never creates an ESPN reference, drops a row or chooses between conflicting
scores. The renderer still requires ESPN evidence for every fantasy row.

[Daily Daedalus](../skills/daily-summary/SKILL.md) uses the same local
calendar bounds in Rust and Python. The exclusive end is midnight after
the same weekday next week. Today’s agenda and three-day preview remain
separate from dated follow-ups. A follow-up cites the checked Calendar or
Gmail source alongside supporting public pages. Memory helps identify
connections, while the latest confirmation or cancellation governs the plan.

The [editorial policy](../skills/daily-summary/references/edition-policy.json)
gives local news, photography and birding, sci-fi and music a daily search
alongside engineering. The model supplies a headline and a one-sentence
takeaway for each story. Only personally applicable alerts qualify for
Health. The renderer checks for a confirmation flag without collecting
health details. It checks source references and dates for personal updates,
links each team row to its schedule and requires ESPN for fantasy scores.
The model remains responsible for checking the facts against those sources.

For a standard interactive request such as “Fetch my daily summary,”
the [sourcing guide](../skills/daily-summary/references/research-and-sourcing.md)
directs the model to request permitted RSS and web searches together.
After the skill loads, the Agent handles the two requests independently.

- The first RSS discovery keeps the model’s named feeds and queries. If
  every scope is `auto` or omitted, the Agent uses the public topic and
  feed pairs in `workflow.daily_summary_feed_queries` when configured.
  Keep the pairs within the feed tool’s batch limit. Article reads and
  later discovery calls keep their arguments.
- The first broad web search uses `workflow.daily_summary_discovery_queries`
  for local news, field conditions, music, science fiction and engineering.
  Targeted lookups with domain or date filters keep their scope.

The Agent checks both batches against the advertised schemas. These
defaults never initiate a call and do not apply to focused requests or
after steering. Discovery yields leads. The model must check the publication
date and article, combine duplicate coverage and fill material gaps from
permitted sources.

For a standard interactive edition, the Rust runtime keeps up to three
reranked links per successful discovery result, capped at 30 for the run.
It checks the RSS publication time against the last seven days and skips
direct links cited in earlier editions visible in the conversation. It passes
these fields to each renderer attempt through executor state. Steering
disables the supplement. The runtime stores no reading history across chats.

The renderer stages these links separately from the model's edition JSON.
“From your feeds” shows up to four publisher headlines with dates, one per
publisher, ordered by rank and then recency. The script checks each host
against the feed scope and removes repeated titles and cited URLs. Maintain
`_PUBLISHERS` in `render_daybook.py` when a publisher's article host changes.
These links carry no excerpts and cannot satisfy desk coverage. Compare
`briefing_feed_candidates` with `briefing_rendered` to check whether links
reached the validated page without logging article titles or personal data.

Once ESPN exposes `get_matchups` during standard briefing research, the
Agent prompts the model to check both in-season leagues in parallel. Use
confirmed IDs from the request or authorized personal context. An account
default covers only one league. Report unresolved mappings as gaps. With
one distinct league checked, the reminder asks for the other league. A bye,
a failed read or two weeks of results for one league still leave the second
league open. The reminder stops after both attempts, on steering or when
research ends. Only verified results belong on the scoreboard.

In interactive chat and briefings with automatic tool choice, an MCP server
can return the same object as text and as `structuredContent`. The Agent keeps
both in the activity event and sends the model just the structured copy with
its envelope metadata. This applies only to a successful result with one plain
text block that parses to the same JSON object. Annotations, additional
blocks, distinct text and ambiguous JSON keep the full result.

Large briefing pages can use excerpts after the user-scoped
archive accepts the original. Schedule excerpts prioritize nearby games
using the skill’s local date. The retriever can reopen omitted content.
A cache failure leaves the full page available.

After a successful read, an opened interactive briefing stream gets one
extra inactivity interval capped at 60 additional seconds. The first event
still has the usual deadline. The Agent records item counts and maximum
gaps without logging content. A silent retry with no published answer
triggers one tool-free synthesis from completed receipts. If that also
times out, an unredirected run can still show a current sourced NWS
forecast. Unsupported or stale forecasts stay out. The Agent discards
incomplete tool arguments and keeps the overall run deadline.

During a daily briefing, the model can finish a Responses turn with unreadable
function arguments after research has succeeded. The Agent discards every
proposal in that turn. If the renderer is available and a model round remains,
the Agent requests a fresh edition using the collected evidence. It names
the renderer, sets `parallel_tool_calls` to `false` for that request and
accepts exactly one renderer call. Research keeps its usual concurrency.

The Agent keeps prior validation feedback across unreadable responses and
schema rejections. The renderer reports `attempts_remaining` for the edition
it checked. A successful render ends the request immediately.

The renderer checks copy at the original edition paths before embedding
photos or arranging departments. In Sports reporting it expands a month
or date followed by “(TBD)” to “(details pending)”. Other unfinished copy
comes back with field paths. The independent HTML check inspects decoded
text, accessible labels and the description. It checks template syntax
throughout the document. Source links and embedded image bytes keep their
own checks. Each correction must still pass the sourcing and HTML checks.

If either allowance runs out, the renderer is unavailable or a required
repair returns something other than a single renderer call, the Agent asks
for a sourced text briefing. If the last research round ends with a
read or a rejected batch, an unsteered interactive briefing with automatic
tool selection and a successful receipt gets one final text request.
The Agent keeps the original call IDs and error receipts. The final
request has tools disabled and is capped by
`workflow.daily_summary_synthesis_retry_timeout_seconds` (75 seconds as shipped).

The chat API accepts `tool_choice: "auto"`, `"none"`, `"required"`, or a named
function in Chat Completions or Responses form. Required/named choices require
one successful matching tool execution before accepting answer text; after that,
selection returns to auto. While pending, proposed answer text is withheld. A
provider that ignores the requirement gets one correction, then the run fails.
Errors and approval pauses do not satisfy this requirement. A pending approval
still terminates at the existing approval boundary. This is a caller contract,
not a natural-language parser or a permission grant. Ordinary chat continues to
stream normally and relies on guidance plus semantic evaluation for tool selection.

## Final-only answers

The backend chat API accepts `response_mode: "auto"` (default), `"streaming"`, or
`"final_only"`. Auto recognizes common English exact-output requests in the
current user message or subsequent steering, such as “return only” and “without
commentary.” It does not inspect tool results or older conversation messages.
Once selected, final-only presentation lasts for the rest of that run. Callers
can select an explicit mode to avoid natural-language inference.

Final-only presentation buffers each model round. Text accompanying tool calls
remains in model history but is excluded from the visible answer. Only a complete
answer with no tool calls, no pending steering and a successful completion fence
is emitted. Failed, interrupted and incomplete rounds never expose partial text.
Tool events and activity heartbeats still arrive during execution. Ordinary chat
continues to stream; explicit streaming also overrides auto detection. Existing
tool-choice withholding and approval boundaries still apply.

Ordinary streaming separates successive model rounds and terminal tool output
with paragraph breaks. The runtime owns these boundaries; the stream worker and
browser append its deltas verbatim. Chunks within a round and retries continuing
already visible text remain contiguous, including words split across chunks.
Silent or withheld rounds add no empty paragraphs.

The buffer is capped at 1 MiB; exceeding it fails the run. Final-only presentation
delays the first answer text until completion. It does not validate JSON, remove
prose from the final answer, prove factual correctness or grant tool permissions.
If the final answer itself violates the requested format, semantic evaluation
still fails. `builder/migration/response_check.py` exercises the built image in
both preparation modes, including retries, cancellation, steering, heartbeat
delivery and incremental streaming.

## Compatibility boundaries

Use recoverable output previews and `tool_output_retriever_tool` to retrieve
exact evidence before summarizing it. Ask necessary questions and present plans
in chat; source policy that requires plan approval still waits for the user's
response. No tool deletes durable memory; the user clears it in the Memory
Center, which requires a typed confirmation.
Unsupported tool names and legacy `max_options`, model identity/target, and MCP
argument fields are rejected rather than reinterpreted.

Deploy the image and workflow configuration together. A rollback requires both
from the same supported version; a workflow cannot register a package absent
from its image. Frozen migration fixtures retain the catalog of their baseline
so they can check compatibility independently of the current implementation.

## Validation and evaluation

- Python regression tests check invalid calls before I/O, disabled capabilities,
  timezone observations, and authenticated ownership.
- `tool_catalog_contract_check.py` checks every active native factory, schema,
  configured description, and lifecycle; it also runs in the image build.
- `runtime_http_check.py --image ... --redis-image ...` exercises the actual
  runtime, native tools, deterministic model/MCP peers, approval, recovery,
  steering/cancellation, invalid batches, IDs, and required-tool omission.
- `evaluation/tool-correctness/run.py` freezes 25 workflow cases by default and alternates
  baseline/candidate images through a real gateway. It retains every attempt,
  exact call arguments/results, ID binding, dependency, and answer assertions.
  The fixture exposes only synthetic MCP reads. No production memory or tool
  service is connected. Credentials come from an environment variable and are
  not included in the saved configuration.

Require every candidate correctness assertion to pass. Report latency for all
attempts and separately for pairs where both versions succeed. At rollout,
exercise the deployed image digest with the mounted configuration and check
the tool calls and answers on representative requests.
