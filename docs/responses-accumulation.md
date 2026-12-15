# Responses accumulation

The Rust runtime accumulates OpenAI Responses items by `output_index`, with
content and reasoning parts ordered by their respective indexes. Text/refusal
and function-argument deltas extend a part; `.done` events and nonempty terminal
output snapshots replace it. Text-only terminal replies and whole-response SSE
payloads follow the same path. Empty terminal output retains previously received
items for compatible gateways that omit the repeated output.

Both reasoning and assistant messages can emit `response.content_part.added`
and `response.content_part.done`. The runtime assigns a `reasoning_text` part
to the reasoning item at its output index, even if the provider starts the
answer before closing that part. Only message text and refusals contribute
to the visible answer.

Visible message parts concatenate within an item; separate message items and
model/tool rounds have paragraph boundaries. Final function calls are validated
before execution, and original call IDs and encrypted reasoning remain available
for continuation. Reasoning and incomplete tool arguments do not enter the chat
text. Missing terminal events, provider failures, incomplete responses and invalid
completed function calls cannot produce a successful UI completion.

## Worker and browser contract

Ordinary backend deltas remain Chat-shaped SSE. A correction emits
`event: response_snapshot` with `{ "content": "the complete run text" }`, including
an empty string when earlier text is withdrawn. The worker replaces the Redis
response and increments its revision in one atomic operation, then publishes a
`chat_token` with `replace: true` and `responseRevision`. Later deltas carry that
revision and UTF-16 `responseStart` offsets; Redis append offsets remain UTF-8
bytes. Revision and text are read atomically for status polling.

The browser ignores older revisions, repairs a missed replacement from status,
and accepts shorter or empty authoritative text. Conversation finalization and
reload use the corrected text. The public compatibility Responses API uses the
same completed job record; its SDK stream remains completion-buffered as described
in [the compatibility API](compatibility-api.md).

Deploy the worker/frontend support before enabling runtime snapshot events, or
roll out the matching application image together. Old workers ignore the new SSE
event and cannot apply corrections. New clients continue to accept old workers'
append-only events at revision zero. No Redis data migration is needed.

Native Responses routes also need Switchyard's `responses-native-snapshots` patch:
its append-only translation projection must not terminate native snapshot replay.
Chat/Anthropic translation still rejects a conflicting snapshot because those
outbound delta formats cannot retract text already delivered.

## Regression coverage

The shared synthetic corpus is
[`responses-accumulation.json`](../builder/runtime/tests/fixtures/responses-accumulation.json).
Runtime tests cover multiple items/parts, interleaved output, Unicode, every text
snapshot boundary, replacement/empty replacement, refusal, terminal-only output,
whole responses, function calls, reasoning continuation and terminal failures.
Frontend tests cover Redis byte offsets, atomic replacements, stale polls,
missed-correction repair, finalization and render batching.

The [Responses browser suite](../frontend/e2e/README.md#responses-accumulation)
exercises the built runtime and gateway with the worker, Redis, WebSocket
server, Next.js, and official OpenAI JavaScript SDK. A synthetic provider
sends text, refusals and function calls. The browser renders the result and
reloads it. Hosted tools, audio, images and custom output types fall outside
that workflow. Test deployed images with their configured provider.

The event boundaries follow the
[OpenAI streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses).
