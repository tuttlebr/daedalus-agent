//! Accept Responses gateways that omit non-content stream bookkeeping.
//!
//! Keep Rig's decoder and terminal/argument validation. Only absent sequence
//! numbers, timestamps, and message IDs already observed in this reply are
//! restored; never invent content, tool call IDs, output indices, or success.

use std::cell::RefCell;
use std::collections::HashMap;

use rig_core::completion::CompletionRequest;
use rig_core::error::{EncodeError, ProviderError};
use rig_core::operation::Completion;
use rig_core::providers::openai::responses_api::streaming::ResponsesEvent;
use rig_core::providers::openai::wire::OpenAiEvent;
use rig_core::providers::openai::wire::OpenAiWire;
use rig_core::wire::{Decoder, Descriptor, Encoded, Flow, Mode, Out, Wire, WireEvent, WireFrame};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub mod responses;

pub const PROGRESS_HEADER: &str = "x-daedalus-progress";
const GENERATION: &str = "daedalus.generation";

/// Managed requests can select a Switchyard alias for a profile or a workload.
pub fn progress_model(model: &str) -> bool {
    model == "daedalus" || model.starts_with("daedalus/")
}

/// Opaque OpenAI-compatible `user` value for provider prompt-cache affinity.
/// Conversation IDs are scoped by authenticated user. Requests without a
/// conversation use their run ID, so unrelated runs never share a fixed key.
pub fn cache_affinity_key(user: &str, conversation: &str, run_id: &str) -> String {
    identity_digest(&[
        "daedalus-cache-v1",
        user,
        if conversation.is_empty() {
            "run"
        } else {
            "conversation"
        },
        if conversation.is_empty() {
            run_id
        } else {
            conversation
        },
    ])
}

fn identity_digest(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

/// A gateway routing task is narrower than a conversation's provider affinity.
pub fn routing_task_id(user: &str, conversation: &str, run_id: &str) -> http::HeaderValue {
    identity_digest(&["daedalus-routing-task-v1", user, conversation, run_id])
        .parse()
        .expect("SHA-256 hex is a valid header")
}

/// Direct-inference callers own their tool loop. Keep their chosen key separate
/// from managed runs and from the same key presented by another principal.
pub fn direct_task_id(user: &str, task: &str) -> String {
    identity_digest(&["daedalus-direct-task-v1", user, task])
}

/// State of this agent run's automatic route. Each run attaches its own
/// middleware to a clone of the shared HTTP connection pool.
#[derive(Clone)]
pub struct TaskRoute {
    id: http::HeaderValue,
    state: std::sync::Arc<std::sync::Mutex<RoutingState>>,
    automatic: bool,
}

#[derive(Default)]
struct RoutingState {
    target: Option<http::HeaderValue>,
    window: Option<(String, usize)>,
}

impl TaskRoute {
    pub fn new(model: &str, user: &str, conversation: &str, run_id: &str) -> Self {
        Self {
            id: routing_task_id(user, conversation, run_id),
            state: Default::default(),
            automatic: model == "daedalus",
        }
    }

    pub fn window(&self) -> Option<(String, usize)> {
        self.state.lock().unwrap().window.clone()
    }

    fn observe(&self, model: Option<&str>) {
        // The inbound automatic alias is never an answering target. Ignore it
        // and malformed metadata rather than replacing an established choice.
        if let Some(model) = model
            && model != "daedalus"
            && !model.is_empty()
            && model.len() <= 512
            && model.bytes().all(|b| b.is_ascii_graphic())
            && let Ok(value) = http::HeaderValue::from_str(model)
        {
            self.state.lock().unwrap().target = Some(value);
        }
    }

    pub fn apply(&self, headers: &mut http::HeaderMap) {
        headers.remove("x-switchyard-previous-target");
        headers.remove("x-switchyard-task-id");
        if !self.automatic {
            return;
        }
        headers.insert("x-switchyard-task-id", self.id.clone());
        let state = self.state.lock().unwrap();
        if let Some(target) = state.target.as_ref() {
            headers.insert("x-switchyard-previous-target", target.clone());
        }
    }

    pub fn record(&self, status: http::StatusCode, headers: &http::HeaderMap) {
        // Switchyard owns this header and stamps it before the first SSE frame,
        // including when a fallback served the request.
        let target = headers
            .get("x-model-router-selected-model")
            .and_then(|v| v.to_str().ok());
        let capacity = headers
            .get("x-switchyard-context-window")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<std::num::NonZeroU32>().ok());
        self.state.lock().unwrap().window = if status.is_success() {
            target
                .zip(capacity)
                .map(|(t, n)| (t.to_owned(), n.get() as usize))
        } else {
            None
        };
        if self.automatic && status.is_success() {
            self.observe(target);
        }
    }
}

impl rig_core::http_client::HttpMiddleware for TaskRoute {
    fn before_request_headers<'a>(
        &'a self,
        _: &'a http::Method,
        _: &'a http::Uri,
        headers: &'a mut http::HeaderMap,
    ) -> rig_core::wasm_compat::WasmBoxedFuture<'a, rig_core::http_client::Result<()>> {
        self.apply(headers);
        Box::pin(std::future::ready(Ok(())))
    }

    fn after_response<'a>(
        &'a self,
        _: &'a http::Method,
        _: &'a http::Uri,
        status: http::StatusCode,
        headers: &'a http::HeaderMap,
    ) -> rig_core::wasm_compat::WasmBoxedFuture<'a, rig_core::http_client::Result<()>> {
        self.record(status, headers);
        Box::pin(std::future::ready(Ok(())))
    }
}

/// Switchyard relays upstream transport failures as an SSE error inside HTTP
/// 200, without a status or retry hint. Recognize only its transport envelope;
/// translation failures and other provider errors must keep their own policy.
pub fn is_gateway_transport_error(error: &ProviderError) -> bool {
    if error
        .provider_response_status()
        .is_some_and(|status| !status.is_success())
    {
        return false;
    }
    let Ok(Some(body)) = error.provider_response_json() else {
        return false;
    };
    body["error"]["type"].as_str() == Some("SwitchyardError")
        && body["error"]["message"]
            .as_str()
            .is_some_and(|message| message.starts_with("upstream transport error: "))
}

pub fn retryable(error: &ProviderError) -> bool {
    error.is_retryable() || is_gateway_transport_error(error)
}

/// Chat wraps the validation error in `error`; a Responses SSE error can put
/// the same message at the top level. Never log or match the request body.
pub fn context_length_exceeded(error: &ProviderError) -> bool {
    let Ok(Some(body)) = error.provider_response_json() else {
        return false;
    };
    if error
        .provider_response_status()
        .is_some_and(|status| !status.is_success() && !matches!(status.as_u16(), 400 | 413 | 422))
    {
        return false;
    }
    let detail = body
        .pointer("/response/error")
        .or_else(|| body.get("error"))
        .unwrap_or(&body);
    if detail["code"] == "context_length_exceeded" || detail["type"] == "context_length_exceeded" {
        return true;
    }
    static DECODER_LIMIT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"^The decoder prompt \(length \d+\) is longer than the maximum model length of \d+\.",
        )
        .unwrap()
    });
    detail["message"]
        .as_str()
        .is_some_and(|message| DECODER_LIMIT.is_match(message))
}

pub fn error_kind(error: &ProviderError) -> &'static str {
    if context_length_exceeded(error) {
        "context_length_exceeded"
    } else if malformed_tool_arguments(error) {
        "malformed_tool_arguments"
    } else if is_gateway_transport_error(error) {
        "upstream_transport"
    } else {
        error.kind().code()
    }
}

// Keep private argument fragments out of both the error and its telemetry.
const MALFORMED_TOOL_ARGUMENTS: &str = "Malformed function call arguments in terminal response";
const MALFORMED_HTML_PREVIEW: &str = "Malformed standalone HTML preview arguments";

pub fn malformed_tool_arguments(error: &ProviderError) -> bool {
    matches!(error, ProviderError::Response(message) if message == MALFORMED_TOOL_ARGUMENTS)
        || malformed_html_preview(error)
}

pub fn malformed_html_preview(error: &ProviderError) -> bool {
    matches!(error, ProviderError::Response(message) if message == MALFORMED_HTML_PREVIEW)
}

// Preserve the fact that private output grew without forwarding any of it.
fn private_delta(event: &Value) -> bool {
    matches!(
        event["type"].as_str(),
        Some(
            "response.reasoning_text.delta"
                | "response.reasoning_summary_text.delta"
                | "response.function_call_arguments.delta"
        )
    ) && event["delta"].as_str().is_some_and(|s| !s.is_empty())
}

fn validate_function_calls(event: &Value, response: &Value) -> Result<(), &'static str> {
    let Some(items) = response["output"].as_array() else {
        return Ok(());
    };
    let mut calls = items.iter().filter(|item| item["type"] == "function_call");
    if calls
        .clone()
        .any(|item| item["call_id"].as_str().is_none_or(str::is_empty))
    {
        return Err("Invalid completed function call");
    }
    if calls.clone().any(|item| {
        item["arguments"]
            .as_str()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .is_none_or(|args| !args.is_object())
    }) {
        // A filter or other terminal rejection must retain its failure policy.
        let repairable = (event["type"] == "response.completed"
            && response["status"] == "completed")
            || (event["type"] == "response.incomplete"
                && response["status"] == "incomplete"
                && response["incomplete_details"]["reason"] == "max_output_tokens");
        if repairable {
            tracing::warn!(
                event = "model_tool_arguments_rejected",
                output_limit = response["status"] == "incomplete",
                input_tokens = response["usage"]["input_tokens"].as_u64(),
                output_tokens = response["usage"]["output_tokens"].as_u64(),
            );
        }
        let reason = if !repairable {
            "Invalid completed function call"
        } else if calls
            .next()
            .is_some_and(|call| call["name"] == crate::tool_contracts::SANDBOX_HTML)
            && calls.next().is_none()
        {
            MALFORMED_HTML_PREVIEW
        } else {
            MALFORMED_TOOL_ARGUMENTS
        };
        return Err(reason);
    }
    Ok(())
}

/// A rejected model response is safe to regenerate before any of its tools
/// execute. Keep this separate from transport retries: one decode recovery is
/// allowed for the entire run, within the configured model retry budget.
pub fn stream_decode_error(error: &ProviderError) -> bool {
    matches!(error, ProviderError::Json(_))
}

#[derive(Clone)]
pub struct CompatibleOpenAi(
    pub OpenAiWire,
    pub Option<http::HeaderValue>,
    pub Option<http::HeaderValue>,
);

/// Opaque per-attempt identifier, independent of conversation/cache affinity.
pub fn model_call_id(run_id: &str, model_call: u64) -> String {
    let mut hash = Sha256::new();
    hash.update(b"daedalus-model-call-v1");
    hash.update((run_id.len() as u64).to_be_bytes());
    hash.update(run_id.as_bytes());
    hash.update(model_call.to_be_bytes());
    format!("dc-{:x}", hash.finalize())
}

impl CompatibleOpenAi {
    fn progress(&self) -> bool {
        self.2.is_some()
            && matches!(self.0, OpenAiWire::Responses(_))
            && self.describe().model.is_some_and(progress_model)
    }

    /// Routing affinity is scoped like provider cache affinity, but sent as a
    /// gateway header. Keep it on this run's wire rather than a shared client.
    pub fn for_session(wire: OpenAiWire, user: &str, conversation: &str, run_id: &str) -> Self {
        let key = cache_affinity_key(user, conversation, run_id);
        Self(
            wire,
            Some(key.parse().expect("SHA-256 hex is a valid header")),
            None,
        )
    }
    pub fn with_call_id(mut self, call_id: &str) -> Self {
        self.2 = Some(
            call_id
                .parse()
                .expect("generated call ID is a valid header"),
        );
        self
    }
}

impl Wire for CompatibleOpenAi {
    type Op = Completion;
    type Payload = Encoded;
    type Frame = WireFrame;
    type Decoder<'id> = CompatibleDecoder<'id>;

    fn describe(&self) -> Descriptor<'_> {
        self.0.describe()
    }

    fn encode(&self, request: CompletionRequest, mode: Mode) -> Result<Encoded, EncodeError> {
        let mut encoded = self.0.encode(request, mode)?;
        if mode == Mode::Streaming && self.progress() {
            encoded
                .request
                .headers_mut()
                .insert(PROGRESS_HEADER, http::HeaderValue::from_static("1"));
        }
        if let Some(session) = &self.1 {
            encoded
                .request
                .headers_mut()
                .insert("x-switchyard-session-id", session.clone());
        }
        if let Some(call_id) = &self.2 {
            encoded
                .request
                .headers_mut()
                .insert("x-request-id", call_id.clone());
            encoded
                .request
                .headers_mut()
                .insert("x-switchyard-request-id", call_id.clone());
        }
        Ok(encoded)
    }

    fn decoder<'id>(&self) -> Self::Decoder<'id> {
        CompatibleDecoder {
            inner: self.0.decoder(),
            metadata: RefCell::new(EnvelopeMetadata::default()),
            responses: matches!(self.0, OpenAiWire::Responses(_)),
            accumulator: responses::Accumulator::default(),
            generated: self.progress().then_some(0),
        }
    }
}

pub struct CompatibleDecoder<'id> {
    inner: <OpenAiWire as Wire>::Decoder<'id>,
    metadata: RefCell<EnvelopeMetadata>,
    responses: bool,
    accumulator: responses::Accumulator,
    generated: Option<u32>,
}

#[expect(
    clippy::large_enum_variant,
    reason = "Rig already moves OpenAiEvent by value. Boxing it would allocate per streamed fragment."
)]
pub enum ManagedEvent {
    Provider(OpenAiEvent),
    Generation(u32),
}

impl<'id> Decoder<'id, Completion> for CompatibleDecoder<'id> {
    type Event = ManagedEvent;

    fn classify(&self, frame: WireFrame) -> WireEvent<Self::Event> {
        let frame = if self.responses {
            self.metadata.borrow_mut().normalize(frame)
        } else {
            frame
        };
        // Rig surfaces unrecognized events as stream items. Consume this
        // extension here so rejected counters never reach the idle timer.
        if self.metadata.borrow().event_type == GENERATION {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Progress {
                #[serde(rename = "type")]
                _kind: String,
                output_tokens: u32,
            }
            let count =
                serde_json::from_str::<Progress>(&frame.as_str()).map_or(0, |p| p.output_tokens);
            return WireEvent::Known(ManagedEvent::Generation(count));
        }
        let classified = self.inner.classify(frame);
        if let WireEvent::Corrupt(error) = &classified {
            let category = match error.classify() {
                serde_json::error::Category::Io => "io",
                serde_json::error::Category::Syntax => "syntax",
                serde_json::error::Category::Data => "schema",
                serde_json::error::Category::Eof => "eof",
            };
            // Parser messages can quote private values. Log only fixed labels
            // and numeric positions, never the frame or the error's Display.
            tracing::warn!(
                event = "model_frame_rejected",
                event_type = if self.responses {
                    self.metadata.borrow().event_type
                } else {
                    "chat_completion"
                },
                category,
                line = error.line(),
                column = error.column(),
            );
        }
        classified.map(ManagedEvent::Provider)
    }

    fn decode(
        &mut self,
        event: Self::Event,
        mut out: Out<'id, Completion>,
    ) -> Result<Flow, ProviderError> {
        let event = match event {
            ManagedEvent::Generation(count) => {
                // Each attempt has its own decoder, including retries. Counts
                // prove private progress but never contribute to billed usage.
                if let Some(previous) = &mut self.generated
                    && count > *previous
                {
                    *previous = count;
                    out.unknown(
                        json!({"type":"daedalus.responses_activity","generating":true}).into(),
                    );
                }
                return Ok(Flow::More);
            }
            ManagedEvent::Provider(event) => event,
        };
        let response_event = match &event {
            OpenAiEvent::Responses(ResponsesEvent::Frame { raw, .. }) => {
                Some(serde_json::from_str::<Value>(raw)?)
            }
            OpenAiEvent::Responses(ResponsesEvent::Whole(response)) => {
                Some(json!({"type":"response.completed", "response":response}))
            }
            _ => None,
        };
        if let Some(value) = response_event
            && value["type"] != "response.failed"
        {
            let (update, completed) = self.accumulator.apply(&value)?;
            // Activity and visible text travel separately from the final
            // typed turn. Never expose reasoning or incomplete arguments.
            out.unknown(
                update
                    .unwrap_or_else(|| {
                        json!({"type":"daedalus.responses_activity",
                        "generating":private_delta(&value)})
                    })
                    .into(),
            );
            if let Some(completed) = completed {
                // Completed invalid arguments are a rejected response, not
                // a corrupt SSE envelope eligible for decode recovery. Rig
                // otherwise silently drops malformed whole-body calls.
                validate_function_calls(&value, &completed)
                    .map_err(|reason| ProviderError::Response(reason.into()))?;
                return self.inner.decode(
                    OpenAiEvent::Responses(ResponsesEvent::Whole(Box::new(
                        serde_json::from_value(completed)?,
                    ))),
                    out,
                );
            }
            return Ok(Flow::More);
        }
        self.inner.decode(event, out)
    }

    fn eof(&mut self, out: Out<'id, Completion>) -> Result<Flow, ProviderError> {
        self.inner.eof(out)
    }
}

#[derive(Default)]
struct EnvelopeMetadata {
    sequence: u64,
    message_ids: HashMap<u64, String>,
    event_type: &'static str,
}

impl EnvelopeMetadata {
    fn message(&mut self, item: &mut Value, index: u64) {
        if item.get("type").and_then(Value::as_str) != Some("message") {
            return;
        }
        let Some(item) = item.as_object_mut() else {
            return;
        };
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            self.message_ids.insert(index, id.to_owned());
        } else if !item.contains_key("id")
            && let Some(id) = self.message_ids.get(&index)
        {
            item.insert("id".into(), json!(id));
        }
    }

    fn normalize(&mut self, frame: WireFrame) -> WireFrame {
        self.event_type = "invalid_json";
        let Ok(Value::Object(mut event)) = serde_json::from_str(&frame.as_str()) else {
            return frame;
        };
        // Select static strings; an upstream discriminator is untrusted text.
        self.event_type = match event.get("type").and_then(Value::as_str) {
            Some(GENERATION) => GENERATION,
            Some("response.created") => "response.created",
            Some("response.in_progress") => "response.in_progress",
            Some("response.completed") => "response.completed",
            Some("response.incomplete") => "response.incomplete",
            Some("response.failed") => "response.failed",
            Some("response.output_item.added") => "response.output_item.added",
            Some("response.output_item.done") => "response.output_item.done",
            Some("response.content_part.added") => "response.content_part.added",
            Some("response.content_part.done") => "response.content_part.done",
            Some("response.output_text.delta") => "response.output_text.delta",
            Some("response.output_text.done") => "response.output_text.done",
            Some("response.refusal.delta") => "response.refusal.delta",
            Some("response.refusal.done") => "response.refusal.done",
            Some("response.function_call_arguments.delta") => {
                "response.function_call_arguments.delta"
            }
            Some("response.function_call_arguments.done") => {
                "response.function_call_arguments.done"
            }
            Some("response.reasoning_summary_part.added") => {
                "response.reasoning_summary_part.added"
            }
            Some("response.reasoning_summary_part.done") => "response.reasoning_summary_part.done",
            Some("response.reasoning_summary_text.delta") => {
                "response.reasoning_summary_text.delta"
            }
            Some("response.reasoning_summary_text.done") => "response.reasoning_summary_text.done",
            Some("response.reasoning_text.delta") => "response.reasoning_text.delta",
            Some("response.reasoning_text.done") => "response.reasoning_text.done",
            _ => "other",
        };
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return frame;
        };
        if !kind.starts_with("response.") {
            return frame;
        }
        let lifecycle = matches!(
            kind,
            "response.created"
                | "response.in_progress"
                | "response.completed"
                | "response.incomplete"
                | "response.failed"
        );
        let sequence = event
            .entry("sequence_number")
            .or_insert(json!(self.sequence));
        self.sequence = sequence.as_u64().unwrap_or(self.sequence).saturating_add(1);
        if let Some(index) = event.get("output_index").and_then(Value::as_u64)
            && let Some(item) = event.get_mut("item")
        {
            self.message(item, index);
        }
        if lifecycle && let Some(Value::Object(response)) = event.get_mut("response") {
            // Zero means unknown metadata; it is not used to decide completion.
            response.entry("created_at").or_insert(json!(0));
            if let Some(Value::Array(output)) = response.get_mut("output") {
                for (index, item) in output.iter_mut().enumerate() {
                    self.message(item, index as u64);
                }
            }
        }
        WireFrame::Text(Value::Object(event).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rig_core::providers::openai::{OpenAIConfig, Route};

    #[test]
    fn cache_affinity_is_stable_scoped_and_opaque() {
        let key = cache_affinity_key("alice", "conversation-1", "run-1");
        assert_eq!(key.len(), 64);
        assert!(key.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(key, cache_affinity_key("alice", "conversation-1", "run-2"));
        assert_ne!(key, cache_affinity_key("bob", "conversation-1", "run-1"));
        assert_ne!(key, cache_affinity_key("alice", "conversation-2", "run-1"));
        assert_ne!(
            cache_affinity_key("alice", "", "run-1"),
            cache_affinity_key("alice", "", "run-2"),
        );
        assert_ne!(
            cache_affinity_key("alice", "run-1", "run-1"),
            cache_affinity_key("alice", "", "run-1"),
        );
        assert_ne!(
            cache_affinity_key("ab", "c", "run"),
            cache_affinity_key("a", "bc", "run"),
        );
    }

    fn wire() -> CompatibleOpenAi {
        CompatibleOpenAi(
            OpenAiWire::new(
                OpenAIConfig::new("fixture").with_route(Route::Responses),
                "fixture",
            ),
            None,
            None,
        )
    }

    #[test]
    fn generation_progress_is_requested_only_for_managed_responses_streams() {
        for (name, managed) in [
            ("daedalus", true),
            ("daedalus/low", true),
            ("daedalus-model", false),
            ("fixture", false),
        ] {
            for route in [Route::Responses, Route::Chat] {
                let wire = CompatibleOpenAi::for_session(
                    OpenAiWire::new(OpenAIConfig::new("fixture").with_route(route), name),
                    "alice",
                    "thread",
                    "run",
                )
                .with_call_id(&model_call_id("run", 1));
                for mode in [Mode::Streaming, Mode::Unary] {
                    let encoded = wire
                        .encode(CompletionRequest::new("fixture"), mode)
                        .unwrap();
                    let enabled =
                        managed && matches!(route, Route::Responses) && mode == Mode::Streaming;
                    assert_eq!(
                        encoded
                            .request
                            .headers()
                            .get("x-daedalus-progress")
                            .map(|v| v.as_bytes()),
                        enabled.then_some(b"1".as_slice())
                    );
                }
            }
        }
    }

    #[test]
    fn routing_session_header_is_scoped_and_keeps_provider_auth() {
        for route in [Route::Responses, Route::Chat] {
            let mut previous = None;
            for (user, conversation, run) in [
                ("alice", "thread", "run-1"),
                ("alice", "thread", "run-2"),
                ("bob", "thread", "run-1"),
                ("alice", "other-thread", "run-1"),
                ("alice", "", "run-1"),
                ("alice", "", "run-2"),
            ] {
                let key = cache_affinity_key(user, conversation, run);
                let wire = CompatibleOpenAi::for_session(
                    OpenAiWire::new(OpenAIConfig::new("fixture").with_route(route), "fixture"),
                    user,
                    conversation,
                    run,
                )
                .with_call_id(&model_call_id(run, 1));
                for mode in [Mode::Streaming, Mode::Unary] {
                    let encoded = wire
                        .encode(CompletionRequest::new("fixture"), mode)
                        .unwrap();
                    assert_eq!(encoded.request.headers()["x-switchyard-session-id"], key);
                    assert_eq!(encoded.request.headers()["authorization"], "Bearer fixture");
                    assert_eq!(
                        encoded.request.headers()["x-request-id"],
                        model_call_id(run, 1)
                    );
                    assert_eq!(
                        encoded.request.headers()["x-switchyard-request-id"],
                        model_call_id(run, 1)
                    );
                }
                if run == "run-2" && !conversation.is_empty() {
                    assert_eq!(previous, Some(key.clone()));
                } else if let Some(prior) = &previous {
                    assert_ne!(prior, &key);
                }
                previous = Some(key);
            }
        }
    }

    #[test]
    fn routing_ids_scope_tasks_and_direct_callers_independently_of_affinity() {
        let first = routing_task_id("alice", "thread", "run-1");
        for (user, conversation, run) in [
            ("alice", "thread", "run-2"),
            ("alice", "other", "run-1"),
            ("bob", "thread", "run-1"),
        ] {
            assert_ne!(first, routing_task_id(user, conversation, run));
        }
        assert_ne!(
            first,
            cache_affinity_key("alice", "thread", "run-1").as_str()
        );
        assert_ne!(
            routing_task_id("alice", "", "key"),
            direct_task_id("alice", "key").as_str()
        );
        assert_ne!(direct_task_id("alice", "key"), direct_task_id("bob", "key"));
        let route = TaskRoute::new("daedalus", "user", "thread", "run");
        let mut headers = http::HeaderMap::new();
        headers.insert(
            "x-switchyard-previous-target",
            http::HeaderValue::from_static("injected"),
        );
        route.apply(&mut headers);
        assert!(!headers.contains_key("x-switchyard-previous-target"));
        route.observe(Some("daedalus"));
        route.observe(Some("invalid\r\nheader"));
        assert!(route.state.lock().unwrap().target.is_none());
        route.observe(Some("custom/tier"));
        assert_eq!(
            route.state.lock().unwrap().target.as_ref().unwrap(),
            "custom/tier"
        );
    }

    #[test]
    fn model_call_ids_distinguish_attempts_and_runs() {
        assert_ne!(model_call_id("one", 1), model_call_id("one", 2));
        assert_ne!(model_call_id("one", 1), model_call_id("two", 1));
        assert_eq!(model_call_id("one", 1), model_call_id("one", 1));
        assert_eq!(model_call_id("private\nrun", 1).len(), 67);
    }

    #[test]
    fn context_limit_errors_require_a_provider_code_or_the_decoder_limit_diagnostic() {
        let message =
            "The decoder prompt (length 281343) is longer than the maximum model length of 262144.";
        for body in [
            json!({"type":"error","message":message}),
            json!({"error":{"message":message,"type":"invalid_request_error","code":400}}),
            json!({"type":"response.failed","response":{"error":{"code":"context_length_exceeded"}}}),
        ] {
            let error = ProviderError::from_provider_body(body.to_string());
            assert_eq!(error_kind(&error), "context_length_exceeded");
            assert!(!retryable(&error));
        }
        for error in [
            ProviderError::from_http_response(http::StatusCode::FORBIDDEN, json!({"error":{"message":message}}).to_string()),
            ProviderError::from_provider_body(json!({"error":{"code":"invalid_request_error","message":"other validation error"}}).to_string()),
            ProviderError::from_provider_body(json!({"error":{"message":format!("the input mentions: {message}")}}).to_string()),
        ] {
            assert!(!context_length_exceeded(&error));
        }
    }

    #[test]
    fn gateway_transport_errors_are_retryable_without_retrying_permanent_errors() {
        let transport = json!({"type":"error","error":{
            "type":"SwitchyardError",
            "message":"upstream transport error: error decoding response body"
        }});
        assert!(retryable(&ProviderError::from_provider_body(
            transport.to_string()
        )));
        assert!(retryable(&ProviderError::Truncated));
        assert!(!retryable(&ProviderError::from_http_response(
            http::StatusCode::BAD_REQUEST,
            transport.to_string()
        )));
        for body in [
            json!({"type":"error","error":{
                "type":"SwitchyardError","message":"failed to translate request"
            }}),
            json!({"error":{
                "type":"invalid_request_error","message":"upstream transport error: invalid input"
            }}),
            json!({"error":{"type":"SwitchyardError","message":"unknown"}}),
            json!({"type":"response.failed","response":{"error":{
                "code":"invalid_prompt","message":"invalid prompt"
            }}}),
        ] {
            assert!(!retryable(&ProviderError::from_provider_body(
                body.to_string()
            )));
        }
    }

    #[test]
    fn malformed_preview_recovery_is_limited_to_one_unfiltered_preview_call() {
        let preview = json!({"type":"function_call", "call_id":"p1",
            "name":"sandbox_html_response_tool","arguments":"{"});
        let sibling = json!({"type":"function_call","call_id":"s1",
            "name":"llm_sandbox_tool","arguments":"{}"});
        for (items, filtered, expected) in [
            (json!([preview]), false, true),
            (json!([preview]), true, false),
            (json!([sibling, preview]), false, false),
            (json!([preview, sibling]), false, false),
        ] {
            let status = if filtered { "incomplete" } else { "completed" };
            let reason = validate_function_calls(
                &json!({"type":format!("response.{status}")}),
                &json!({"status":status,"output":items,
                    "incomplete_details":{"reason":"content_filter"}}),
            )
            .unwrap_err();
            assert_eq!(
                malformed_html_preview(&ProviderError::Response(reason.into())),
                expected
            );
        }
    }

    #[test]
    fn only_nonempty_private_deltas_show_generation() {
        for kind in [
            "response.reasoning_text.delta",
            "response.reasoning_summary_text.delta",
            "response.function_call_arguments.delta",
        ] {
            assert!(private_delta(&json!({"type":kind,"delta":"test"})));
            assert!(!private_delta(&json!({"type":kind,"delta":""})));
        }
        for kind in [
            "response.created",
            "response.in_progress",
            "ping",
            "response.completed",
        ] {
            assert!(!private_delta(&json!({"type":kind,"delta":"test"})));
        }
    }

    #[test]
    fn terminal_malformed_arguments_are_distinct_from_filters_and_missing_call_ids() {
        for (event, status, reason, id, recoverable) in [
            ("response.completed", "completed", "", "c1", true),
            (
                "response.incomplete",
                "incomplete",
                "max_output_tokens",
                "c1",
                true,
            ),
            (
                "response.incomplete",
                "incomplete",
                "content_filter",
                "c1",
                false,
            ),
            ("response.incomplete", "incomplete", "unknown", "c1", false),
            ("response.completed", "completed", "", "", false),
        ] {
            let reason = validate_function_calls(
                &json!({"type":event}),
                &json!({"status":status,
                "incomplete_details":{"reason":reason}, "output":[{"type":"function_call",
                "call_id":id, "arguments":"{\"private-fragment"}]}),
            )
            .unwrap_err();
            let error = ProviderError::Response(reason.into());
            assert_eq!(malformed_tool_arguments(&error), recoverable);
            assert_eq!(
                error_kind(&error) == "malformed_tool_arguments",
                recoverable
            );
            assert!(!error.to_string().contains("private-fragment"));
            assert!(!retryable(&error) && !stream_decode_error(&error));
        }
    }

    #[test]
    fn decode_recovery_is_separate_from_transport_and_request_failures() {
        let malformed = ProviderError::from(serde_json::from_str::<Value>("{").unwrap_err());
        assert!(stream_decode_error(&malformed));
        assert!(!retryable(&malformed));
        for error in [
            ProviderError::from_http_response(http::StatusCode::BAD_REQUEST, "private"),
            ProviderError::from_http_response(http::StatusCode::UNAUTHORIZED, "private"),
            ProviderError::Truncated,
        ] {
            assert!(!stream_decode_error(&error));
        }
    }

    #[test]
    fn gateway_metadata_is_restored_without_replacing_content_or_status() {
        let decoder = wire().decoder();
        for value in [
            json!({"type":"response.created","response":{
                "id":"resp_fixture","object":"response","status":"in_progress","model":"fixture","output":[]
            }}),
            json!({"type":"response.output_item.added","output_index":2,"item":{
                "type":"message","id":"msg_original","role":"assistant","status":"in_progress","content":[]
            }}),
            json!({"type":"response.output_text.delta","output_index":2,"content_index":0,"delta":"answer"}),
            json!({"type":"response.output_item.done","output_index":2,"item":{
                "type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"answer"}]
            }}),
        ] {
            assert!(matches!(
                decoder.classify(WireFrame::Text(value.to_string())),
                WireEvent::Known(_)
            ));
        }
        let mut metadata = decoder.metadata.borrow_mut();
        let raw = json!({"type":"response.completed","sequence_number":80,"response":{
            "id":"resp_fixture","object":"response","created_at":123,"status":"incomplete","model":"fixture",
            "output":[{"type":"message","id":"msg_other","role":"assistant","status":"incomplete","content":[]}]
        }});
        let normalized: Value = serde_json::from_str(
            &metadata
                .normalize(WireFrame::Text(raw.to_string()))
                .as_str(),
        )
        .unwrap();
        assert_eq!(normalized, raw);
    }

    #[test]
    fn missing_content_identity_and_malformed_known_frames_still_fail() {
        let decoder = wire().decoder();
        for value in [
            json!({"type":"response.output_text.delta","content_index":0,"delta":"answer"}),
            json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":42}),
            json!({"type":"response.output_item.done","output_index":0,"item":{
                "type":"message","role":"assistant","status":"completed","content":[]
            }}),
            json!({"type":"response.output_item.done","output_index":0,"item":{
                "type":"function_call","name":"tool","arguments":"{}","status":"completed"
            }}),
            json!({"type":"response.completed","response":{"id":"resp_fixture","object":"response","model":"fixture","output":[]}}),
            json!({"type":"response.created","sequence_number":"invalid","response":{
                "id":"resp_fixture","object":"response","status":"in_progress","model":"fixture","output":[]
            }}),
        ] {
            assert!(matches!(
                decoder.classify(WireFrame::Text(value.to_string())),
                WireEvent::Corrupt(_)
            ));
        }
        assert!(matches!(
            decoder.classify(WireFrame::Text("{invalid".into())),
            WireEvent::Corrupt(_)
        ));
    }
}
