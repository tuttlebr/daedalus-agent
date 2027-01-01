//! Application-owned model/tool loop. Steering is processed during every wait.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use futures::{StreamExt, stream::FuturesUnordered};
use http::HeaderMap;
use rig_core::completion::{CompletionRequest, FinishReason, ToolDefinition};
use rig_core::message::{Message, ToolResultContent, UserContent};
use rig_core::providers::openai::{OpenAIConfig, Route};
use rig_core::streaming::{Item, StreamEvent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::control::{RunHandle, Steering};
use crate::events::{Events, ResponseText};
use crate::logging::{Phase, label};
use crate::tool_contracts::{BRIEFING_RENDERER, SANDBOX_HTML};

#[derive(Clone, Deserialize, Serialize)]
pub struct ModelConfig {
    pub base_url: String,
    pub api_key: String,
    pub model_name: String,
    #[serde(default = "responses")]
    pub api_type: String,
    #[serde(default = "timeout")]
    pub request_timeout: f64,
    #[serde(default = "retries")]
    pub max_retries: usize,
}
fn responses() -> String {
    "responses".into()
}
fn timeout() -> f64 {
    60.0
}
fn retries() -> usize {
    3
}

#[derive(Deserialize, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Deserialize, Serialize)]
pub struct PreparedRun {
    pub model: ModelConfig,
    pub instructions: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
    pub max_iterations: usize,
    #[serde(default)]
    pub daily_summary: bool,
    #[serde(default)]
    pub final_tools: Vec<String>,
    #[serde(default = "research_budget")]
    pub research_budget_seconds: f64,
    #[serde(default = "synthesis_timeout")]
    pub synthesis_retry_timeout_seconds: f64,
    #[serde(default = "error_limit")]
    pub repeated_error_limit: usize,
    #[serde(default)]
    pub parallel_tool_calls: bool,
}
fn research_budget() -> f64 {
    300.0
}

fn synthesis_timeout() -> f64 {
    75.0
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BriefingRecovery {
    None,
    RetryRenderer(usize),
    CorrectRenderer,
    SourcedText,
    TimedOut,
    RoundsExhausted,
}

impl BriefingRecovery {
    fn text_only(self) -> bool {
        matches!(
            self,
            Self::SourcedText | Self::TimedOut | Self::RoundsExhausted
        )
    }
}

fn renderer_attempts_remaining(content: &str) -> Option<u64> {
    let report: Value = serde_json::from_str(content).ok()?;
    if report["passed"] == false
        && report["failure_type"] == "validation"
        && report["terminal"] == false
    {
        report["attempts_remaining"].as_u64()
    } else {
        None
    }
}

fn error_limit() -> usize {
    4
}

/// Reserve a submission and a follow-up when research ends at the iteration limit.
const COMPLETION_ROUNDS: usize = 2;
/// The initial submission can be followed by at most two corrections.
const MAX_REPORT_CORRECTIONS: usize = 2;
/// Give automatic chat one chance to switch to an available tool or connector.
const UNAVAILABLE_BATCH_LIMIT: usize = 2;
const TOOL_BUDGET_REACHED: &str =
    "Tool budget reached. Submit the verified outcome now. Identify unfinished work.";
const VERIFICATION_NEEDED: &str = "A mutation has no successful subsequent state read from its service. Read back each change with the available tools and compare it with the intended result. Submit a fresh report with that evidence. If verification is unavailable or inconclusive, report uncertain. Do not repeat a write.";

/// Rides in the failed call's own result, like other recovery guidance.
const REPEATED_FAILURE_GUIDANCE: &str = "This tool failed the same way repeatedly and is disabled for the rest of this run. Do not call it again. Continue with completed results and other available tools, and report the affected gap without claiming it succeeded.";

#[derive(serde::Serialize, Deserialize, Default)]
pub struct ToolOutcome {
    pub content: String,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub error_signature: String,
    #[serde(default)]
    pub terminal: bool,
    #[serde(default)]
    pub terminal_reason: String,
    #[serde(default)]
    pub tools: Vec<ToolDefinition>,
    #[serde(default)]
    pub loaded_skills: Vec<String>,
    #[serde(default)]
    pub executor_state: Value,
}

/// Decides which queued tool call of one model response may start next.
///
/// Each call has an execution group and that call's own limit for the group.
/// A group keeps its calls in proposed order. A call starts when the group
/// has room under its own limit and under the limit of the calls already
/// running there. An exclusive call (limit 1) therefore never overlaps a
/// sibling, and a later call never starts ahead of an earlier one that is
/// still waiting. Groups do not wait for each other.
#[derive(Default)]
struct Admission {
    /// Calls running in each group, and the lowest limit among them.
    active: HashMap<String, (usize, usize)>,
}

impl Admission {
    /// Index of the first queued call that may start. `bypass` marks a call
    /// that will be answered without executing, so it never has to wait.
    fn next<'a>(&self, queued: impl Iterator<Item = (&'a str, usize, bool)>) -> Option<usize> {
        let mut waiting = std::collections::HashSet::new();
        for (index, (group, limit, bypass)) in queued.enumerate() {
            if bypass {
                return Some(index);
            }
            if waiting.contains(group) {
                continue;
            }
            let (running, lowest) = self.active.get(group).copied().unwrap_or((0, usize::MAX));
            if running < limit.min(lowest) {
                return Some(index);
            }
            waiting.insert(group);
        }
        None
    }

    fn start(&mut self, group: &str, limit: usize) {
        let entry = self
            .active
            .entry(group.to_owned())
            .or_insert((0, usize::MAX));
        entry.0 += 1;
        entry.1 = entry.1.min(limit);
    }

    fn finish(&mut self, group: &str) {
        let entry = self.active.get_mut(group).expect("active group exists");
        entry.0 -= 1;
        if entry.0 == 0 {
            self.active.remove(group);
        }
    }
}

pub struct Agent {
    pub http: reqwest::Client,
    pub tools_url: String,
    pub headers: HeaderMap,
    pub events: Events,
    pub inbox: mpsc::Receiver<Steering>,
    pub handle: std::sync::Arc<RunHandle>,
    pub pending: Vec<(String, String)>,
    pub revision: u64,
    pub preparation: Option<std::sync::Arc<crate::preparation::Preparation>>,
}

/// Match the executor's json.dumps(ensure_ascii=False) framing, including its
/// separator spaces and trailing newline, without charging private P1 state.
fn legacy_tool_event_size(value: &Value) -> usize {
    fn spaces(value: &Value) -> usize {
        match value {
            Value::Object(fields) => {
                fields.len()
                    + fields.len().saturating_sub(1)
                    + fields.values().map(spaces).sum::<usize>()
            }
            Value::Array(items) => {
                items.len().saturating_sub(1) + items.iter().map(spaces).sum::<usize>()
            }
            _ => 0,
        }
    }
    value.to_string().len() + spaces(value) + 1
}

impl Agent {
    async fn finish_if_idle(&self) -> Result<bool> {
        if let Some(worker) = crate::worker::current() {
            if !self.inbox.is_empty() {
                return Ok(false);
            }
            return worker.finish(self.revision).await;
        }
        Ok(self.handle.finish_if_idle(&self.inbox).await)
    }

    async fn accept(&mut self, steering: Steering) -> Result<()> {
        let Steering {
            command_id,
            instruction,
        } = steering;
        self.revision += 1;
        tracing::info!(event = "steering_received", %command_id, revision = self.revision);
        self.events.event("steering", json!({
            "command_id":command_id,"status":"received","revision":self.revision,"instruction":instruction
        })).await?;
        self.pending.push((command_id.to_string(), instruction));
        Ok(())
    }

    async fn drain(&mut self) -> Result<()> {
        while let Ok(command) = self.inbox.try_recv() {
            self.accept(command).await?;
        }
        Ok(())
    }

    async fn apply(&mut self, history: &mut Vec<Message>) -> Result<()> {
        for (id, instruction) in self.pending.drain(..) {
            tracing::info!(
                event = "steering_applied",
                command_id = id,
                revision = self.revision
            );
            history.push(Message::user(instruction));
            self.events
                .event(
                    "steering",
                    json!({"command_id":id,"status":"applied","revision":self.revision}),
                )
                .await?;
        }
        Ok(())
    }

    /// Preserve tool-result bindings by attaching recovery guidance to the last
    /// receipt when one exists. A transcript ending in a partial assistant
    /// answer or a first-round request needs a new user message instead.
    fn attach_guidance(history: &mut Vec<Message>, guidance: &str) {
        if let Some(Message::User { content }) = history.last_mut()
            && let Some(UserContent::ToolResult(result)) = content.last_mut()
        {
            if let Some(ToolResultContent::Text(text)) = result.content.last_mut() {
                text.text.push_str("\n\n");
                text.text.push_str(guidance);
            } else {
                result.content.push(ToolResultContent::text(guidance));
            }
            return;
        }
        history.push(Message::user(guidance));
    }

    async fn compact_rejected_history(
        &self,
        history: &mut [Message],
        receipts: &HashMap<usize, usize>,
        tools: &[ToolDefinition],
    ) -> usize {
        if receipts.is_empty() || self.handle.user.is_empty() {
            return 0;
        }
        // Python preparation uses the same user-scoped Redis format. Read its
        // configured policy only on recovery, keeping startup independent.
        let legacy;
        let (config, outputs) = if let Some(p) = &self.preparation {
            (&p.config, &p.outputs)
        } else if let Some(worker) = crate::worker::current() {
            let config = worker.config.clone();
            let Ok(outputs) = crate::output::OutputStore::new(&config) else {
                return 0;
            };
            legacy = (config, outputs);
            (&legacy.0, &legacy.1)
        } else {
            let path = std::env::var("DAEDALUS_CONFIG_FILE")
                .unwrap_or_else(|_| "/workspace/config.yaml".into());
            let Ok(config) = crate::config::Config::from_path(std::path::Path::new(&path)) else {
                return 0;
            };
            let Ok(outputs) = crate::output::OutputStore::new(&config) else {
                return 0;
            };
            legacy = (config, outputs);
            (&legacy.0, &legacy.1)
        };
        let kind = |name: &str| config.raw["functions"][name]["_type"].as_str();
        let Some(retriever) = tools
            .iter()
            .find(|t| kind(&t.name) == Some("tool_output_retriever"))
        else {
            return 0;
        };
        let mut candidates = Vec::new();
        for (index, message) in history.iter_mut().enumerate() {
            let Some(original_bytes) = receipts.get(&index) else {
                continue;
            };
            let Message::User { content } = message else {
                continue;
            };
            let [UserContent::ToolResult(result)] = content.as_mut_slice() else {
                continue;
            };
            let [ToolResultContent::Text(text)] = result.content.as_mut_slice() else {
                continue;
            };
            // Keep instructions, retrieved pages and any receipt augmented
            // with control guidance inline. Errors and approvals never enter
            // the successful receipt index.
            if text.text.len() == *original_bytes
                && text.text.len() >= outputs.settings.min_chars
                && !matches!(
                    kind(result.name.as_str()),
                    Some("agent_skills" | "tool_output_retriever")
                )
            {
                candidates.push(&mut text.text);
            }
        }
        // Preserve recent evidence where possible. Halve the large receipts
        // to leave room for retrieval without guessing the model's tokenizer.
        let target = candidates
            .iter()
            .map(|s| s.len())
            .sum::<usize>()
            .div_ceil(2);
        let mut saved = 0;
        for text in candidates {
            if let Some(preview) = outputs
                .archive_for_context(&self.handle.user, text, &retriever.name)
                .await
            {
                saved += text.len() - preview.len();
                *text = preview;
                if saved >= target {
                    break;
                }
            }
        }
        saved
    }

    pub async fn run(mut self, body: Value) -> Result<()> {
        let mut requirement = crate::tool_contracts::Requirement::parse(&body)?;
        let mut response_policy = crate::response_policy::ResponsePolicy::parse(&body)?;
        let mut missing_tool_recoveries = 0;
        let preparing = Instant::now();
        tracing::info!(event = "prepare_started");
        let preparation = self.preparation.clone();
        let prepare_http = self.http.clone();
        let prepare_headers = self.headers.clone();
        let prepare_url = self.tools_url.clone();
        let worker = crate::worker::current();
        let config = preparation
            .as_ref()
            .map(|p| &p.config)
            .or_else(|| worker.map(|w| &w.config));
        let prepare = async {
            if let Some(worker) = worker {
                worker.prepared()
            } else if let Some(preparation) = &preparation {
                preparation
                    .prepare(&prepare_http, &prepare_url, &prepare_headers, &body)
                    .await
            } else {
                prepare_http
                    .post(format!("{prepare_url}/runtime/prepare"))
                    .headers(prepare_headers)
                    .json(&body)
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<PreparedRun>()
                    .await
                    .map_err(Into::into)
            }
        };
        tokio::pin!(prepare);
        let mut prepared = loop {
            tokio::select! {
                biased;
                Some(command) = self.inbox.recv() => self.accept(command).await?,
                response = &mut prepare => break response.context(Phase("prepare_request"))?,
                _ = self.events.sender.closed() => bail!("Client disconnected"),
            }
        };
        let charter_task = crate::autonomy_policy::Task::parse(&body, self.handle.autonomy)?;
        if let Some(task) = &charter_task {
            task.scope_tools(&mut prepared.tools);
            prepared.max_iterations = prepared.max_iterations.min(task.max_tool_calls + 4);
            // Independent responsibilities are separate worker requests. Within
            // one action, evidence and mutations must retain causal ordering.
            prepared.parallel_tool_calls = false;
        }
        let mut charter_tool_calls = 0;
        let mut charter_mutated = false;
        let mut charter_mutations = std::collections::HashSet::new();
        let mut charter_unverified_groups = std::collections::HashSet::<String>::new();
        let mut charter_backups = std::collections::HashSet::<String>::new();
        let mut charter_pending_backups = std::collections::HashMap::<String, String>::new();
        let autonomy_output = crate::autonomy_output::definition(&body, self.handle.autonomy)?;
        let autonomy_output = if let Some(tool) = autonomy_output {
            prepared.tools.push(tool);
            prepared.instructions.push_str("\n\n");
            prepared
                .instructions
                .push_str(crate::autonomy_output::GUIDANCE);
            response_policy = crate::response_policy::ResponsePolicy::FinalOnly;
            true
        } else {
            false
        };
        tracing::info!(
            event = "prepare_finished",
            harness_version = crate::harness::VERSION,
            harness_digest = crate::harness::identity(
                &prepared,
                &config.map_or(json!({}), |c| c.workflow().clone())
            ),
            elapsed_ms = preparing.elapsed().as_millis() as u64,
            model = label(&prepared.model.model_name),
            api_type = label(&prepared.model.api_type),
            tool_count = prepared.tools.len(),
            message_count = prepared.messages.len(),
            max_iterations = prepared.max_iterations,
            parallel_tool_calls = prepared.parallel_tool_calls
        );
        if let Some(preparation) = &preparation
            && let Some(telemetry) = &preparation.telemetry
        {
            let span = telemetry.start(&prepared, &body, self.handle.autonomy);
            tracing::info!(event = "telemetry_started", trace_id = %span.trace_id());
            self.headers
                .insert("traceparent", crate::telemetry::traceparent(&span));
            self.headers.remove("tracestate");
            *self.handle.telemetry.lock().await = Some(span);
        } else if preparation.is_some() {
            self.headers.remove("traceparent");
            self.headers.remove("tracestate");
        }
        let route = if prepared.model.api_type == "responses" {
            Route::Responses
        } else {
            Route::Chat
        };
        let provider = OpenAIConfig::new(prepared.model.api_key.clone())
            .with_base_url(&prepared.model.base_url)
            .with_route(route)
            .client();
        let model_name = prepared.model.model_name.clone();
        let task_route = crate::provider::TaskRoute::new(
            &model_name,
            &self.handle.user,
            &self.handle.conversation,
            &self.events.run_id,
        );
        let provider =
            provider.with_http(crate::worker::transport().with_middleware(task_route.clone()));
        // Python preparation uses the same configured tools and user-scoped archive.
        let legacy_context = if let Some(worker) = worker {
            let cfg = worker.config.clone();
            let outputs = crate::output::OutputStore::new(&cfg)?;
            Some((cfg, outputs))
        } else if preparation.is_none() {
            let path = std::env::var("DAEDALUS_CONFIG_FILE")
                .unwrap_or_else(|_| "/workspace/config.yaml".into());
            crate::config::Config::from_path(std::path::Path::new(&path))
                .ok()
                .and_then(|cfg| {
                    let store = crate::output::OutputStore::new(&cfg).ok()?;
                    Some((cfg, store))
                })
        } else {
            None
        };
        let charter_policies = preparation
            .as_ref()
            .map(|p| &p.config)
            .or_else(|| legacy_context.as_ref().map(|(cfg, _)| cfg))
            .filter(|_| charter_task.is_some())
            .map(|cfg| crate::authorization::Policies::new(&cfg.raw))
            .transpose()?;
        let mut evidence = preparation
            .as_ref()
            .map(|p| (&p.config, &p.outputs))
            .or_else(|| legacy_context.as_ref().map(|(cfg, store)| (cfg, store)))
            .and_then(|(cfg, store)| {
                crate::context_management::Evidence::new(
                    cfg,
                    store,
                    &self.handle.user,
                    &prepared.tools,
                )
            });
        let mut catalog = crate::tool_contracts::Catalog::default();
        if evidence.is_some() {
            catalog.add(&crate::context_management::definition())?;
        }
        for tool in &prepared.tools {
            if !catalog.add(tool)? {
                bail!("Tool catalog contains duplicate definitions");
            }
        }
        let instructions = format!(
            "{}\n\n{}",
            prepared.instructions,
            crate::tool_contracts::POLICY["instructions"]
                .as_str()
                .unwrap()
        );
        let mut history = vec![Message::system(instructions)];
        for message in &prepared.messages {
            if message.content.is_empty() {
                continue;
            }
            history.push(match message.role.as_str() {
                "user" => Message::user(&message.content),
                "assistant" => Message::assistant(&message.content),
                _ => bail!("Unsupported inbound message role"),
            });
        }
        let started = Instant::now();
        let mut searches = HashMap::<String, crate::search_progress::SourceSearch>::new();
        let mut search_revision = self.revision;
        let mut error_counts = HashMap::<String, usize>::new();
        let mut invalid_batches = 0;
        let mut unavailable_batches = 0;
        let mut validation_recovery = crate::tool_contracts::Recovery::default();
        let mut iterations = 0;
        let mut retry_attempt = 0;
        let mut context_compacted = false;
        let mut successful_receipts = HashMap::new();
        let mut decode_recoveries = 0;
        let mut retrying_decode = false;
        let mut resume_text = false;
        let mut progress_draft: Option<String> = None;
        let mut response_text = ResponseText::default();
        let mut briefing_recovery = BriefingRecovery::None;
        let mut preview_guidance = None;
        let mut briefing_fallback_started = false;
        // Model transport retries refund their iteration. After the first
        // invalid charter report, only its bounded repair window remains.
        let mut completion_limit: Option<usize> = None;
        let mut verification_until = None;
        let mut rejected_reports = 0;
        let mut first_rejection: Option<(String, Value)> = None;
        let mut document = None;
        let mut summary_repair: Option<crate::autonomy_output::SummaryRepair> = None;
        let charter_report = autonomy_output && charter_task.is_some();
        // Tools the loop guard disabled during execution. Tools disabled for
        // invalid arguments are rejected before scheduling instead, so valid
        // calls already accepted in the same batch still execute.
        let mut guard_disabled = std::collections::HashSet::<String>::new();
        let mut executor_states: HashMap<String, Value> = HashMap::new();
        // The advertised catalogue changes only when the tool menu does; the
        // log digest over its full serialisation is recomputed only then.
        let mut catalog_digest: Option<(Vec<String>, String)> = None;
        let query = prepared
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.clone())
            .unwrap_or_default();
        let initial_menu = crate::tool_contracts::initial_menu(&prepared.tools, &query);
        // Use the original tool choice. A successful required call releases
        // the choice to auto but does not make this a new interactive request.
        let interactive_auto = matches!(requirement, crate::tool_contracts::Requirement::Auto)
            && !self.handle.autonomy
            && !prepared.daily_summary;
        let interactive_briefing = prepared.daily_summary
            && !self.handle.autonomy
            && matches!(requirement, crate::tool_contracts::Requirement::Auto);
        let standard_edition = interactive_briefing && crate::briefing::standard_request(&query);
        let workflow = preparation
            .as_ref()
            .map(|p| p.config.workflow())
            .or_else(|| legacy_context.as_ref().map(|(cfg, _)| cfg.workflow()));
        let mut edition_day = None;
        let mut discovery = crate::briefing::Discovery::default();
        let mut matchups = crate::briefing::MatchupChecks::default();
        let mut weather_backup = None;
        let mut scope_pending = interactive_auto && crate::tool_contracts::review_scenario(&query);
        let mut latest_steering = None;
        response_policy.observe_user(&query);
        while (rejected_reports == 0
            && verification_until.is_none()
            && iterations < prepared.max_iterations)
            || (briefing_recovery.text_only() && !briefing_fallback_started)
            || completion_limit.is_some_and(|limit| iterations < limit)
        {
            self.drain().await?;
            for (_, instruction) in &self.pending {
                response_policy.observe_user(instruction);
                scope_pending =
                    interactive_auto && crate::tool_contracts::review_scenario(instruction);
                latest_steering = Some(instruction.clone());
            }
            // A retry continues already visible text, potentially mid-word.
            // Tool rounds and steering instead begin a new response block.
            let steered = !self.pending.is_empty();
            if !resume_text || steered {
                response_text.begin_block();
            }
            self.apply(&mut history).await?;
            if steered {
                // New direction supersedes recovery of an interrupted attempt:
                // its visible text stays in history, but the next response
                // answers the steering rather than continuing that text.
                resume_text = false;
                retrying_decode = false;
                progress_draft = None;
                preview_guidance = None;
                unavailable_batches = 0;
            }
            iterations += 1;
            let briefing_text_fallback = briefing_recovery.text_only();
            let handback = unavailable_batches >= UNAVAILABLE_BATCH_LIMIT;
            let text_only = briefing_text_fallback || handback;
            let retry_renderer = matches!(
                briefing_recovery,
                BriefingRecovery::RetryRenderer(_) | BriefingRecovery::CorrectRenderer
            );
            // Schema rejections have their own correction limit. Once a draft
            // runs, the renderer owns its remaining attempts across turns.
            let round_available = iterations < prepared.max_iterations;
            let final_synthesis = briefing_recovery != BriefingRecovery::None
                || (prepared.daily_summary
                    && started.elapsed().as_secs_f64() >= prepared.research_budget_seconds);
            // Keep verification separate from report correction. Once verification
            // ends, even a successful read must not restore the research menu.
            let recovery_read = |name: &str| {
                charter_task.as_ref().is_some_and(|task| {
                    task.recovery_read(
                        name,
                        &Value::Null,
                        &charter_unverified_groups,
                        charter_policies.as_ref(),
                    )
                })
            };
            if let Some(limit) = verification_until
                && rejected_reports == 0
            {
                if iterations <= limit
                    && charter_task
                        .as_ref()
                        .is_some_and(|task| charter_tool_calls < task.max_tool_calls)
                    && prepared
                        .tools
                        .iter()
                        .any(|t| validation_recovery.allows(&t.name) && recovery_read(&t.name))
                {
                    requirement = crate::tool_contracts::Requirement::Any;
                } else {
                    requirement = crate::tool_contracts::Requirement::Named(
                        crate::autonomy_output::TOOL.into(),
                    );
                    completion_limit =
                        completion_limit.map(|end| end.min(iterations + COMPLETION_ROUNDS - 1));
                }
            }
            // Use the runtime's dispatch count. Carry the current allowance
            // on this continuation only, keeping stale counts out of history.
            let budget_hint = if let Some(task) = &charter_task
                && charter_report
                && task.kind == "automation"
                && matches!(requirement, crate::tool_contracts::Requirement::Auto)
                && charter_tool_calls * 2 >= task.max_tool_calls
            {
                let remaining = task.max_tool_calls - charter_tool_calls;
                if remaining == 0 {
                    requirement = crate::tool_contracts::Requirement::Named(
                        crate::autonomy_output::TOOL.into(),
                    );
                    completion_limit.get_or_insert(iterations + COMPLETION_ROUNDS - 1);
                    Some(TOOL_BUDGET_REACHED.to_owned())
                } else {
                    Some(format!(
                        "Remaining tool calls: {remaining}. Reserve enough to verify changes. Submit as soon as the check is complete."
                    ))
                }
            } else {
                None
            };
            // A named capability deserves one evidence check if the model
            // answers without calling anything. This is still auto selection:
            // mentions, quotations and prohibitions never force execution.
            let review_tool_omission = iterations == 1
                && self.revision == 0
                && matches!(requirement, crate::tool_contracts::Requirement::Auto)
                && initial_menu.is_some();
            let withhold_text = text_only
                || response_policy.final_only()
                || requirement.pending()
                || review_tool_omission
                || retry_renderer
                || progress_draft.is_some();
            let available = |tool: &&ToolDefinition| {
                !text_only
                    && (!retry_renderer || tool.name == BRIEFING_RENDERER)
                    && (!final_synthesis || prepared.final_tools.contains(&tool.name))
                    && requirement.allows(&tool.name)
                    && validation_recovery.allows(&tool.name)
                    && (verification_until.is_none()
                        || tool.name == crate::autonomy_output::TOOL
                        || recovery_read(&tool.name))
            };
            let in_menu = |tool: &&ToolDefinition| {
                iterations != 1
                    || self.revision != 0
                    || requirement.pending()
                    || initial_menu
                        .as_ref()
                        .is_none_or(|names| names.contains(&tool.name))
            };
            let mut tools: Vec<_> = prepared
                .tools
                .iter()
                .filter(available)
                .filter(in_menu)
                .cloned()
                .collect();
            if summary_repair.is_some()
                && let Some(tool) = tools
                    .iter_mut()
                    .find(|t| t.name == crate::autonomy_output::TOOL)
            {
                crate::autonomy_output::SummaryRepair::advertise(tool);
            }
            let mut guidance = Vec::new();
            if handback {
                guidance.push(
                    "The last two batches requested only unavailable tools. Use completed results and hand control back to the user now. State what remains unverified and ask for the specific information or action needed to finish. Omit internal call details. Do not call tools or promise more work.",
                );
            }
            let preview_note: Option<String> = preview_guidance.take();
            if let Some(note) = preview_note.as_deref() {
                guidance.push(note);
            }
            if let Some(note) = budget_hint.as_deref() {
                guidance.push(note);
            }
            if charter_report && !charter_unverified_groups.is_empty() {
                if tools.iter().any(|t| recovery_read(&t.name)) {
                    guidance.push("Before finishing, read the affected service after its last write and compare the results. For memory writes, use get_memory to check the saved facts. Acknowledgements and earlier reads cannot verify a change.");
                } else if !matches!(requirement, crate::tool_contracts::Requirement::Auto) {
                    guidance.push("Verification is incomplete and no verification read is available. Report the unknown effect as uncertain and explain what to check.");
                }
            }
            if standard_edition
                && self.revision == 0
                && edition_day.is_some()
                && !final_synthesis
                && let Some(note) = discovery.guidance(
                    tools.iter().any(|t| t.name == crate::briefing::FEED),
                    tools.iter().any(|t| t.name == "webscrape_tool"),
                )
            {
                guidance.push(note);
            }
            if standard_edition
                && self.revision == 0
                && edition_day.is_some()
                && !final_synthesis
                && tools.iter().any(|t| t.name == crate::briefing::MATCHUPS)
                && let Some(note) = matchups.guidance()
            {
                guidance.push(note);
            }
            if progress_draft.is_some() {
                guidance.push(
                    "Your last message announced another step. Use the results already in this conversation. If the user's request needs another permitted action, call the tool now. Otherwise give the findings or explain what you need to finish. Do not repeat completed actions. If the user asked for wording such as a draft or translation and your last message is the requested text, quote that message verbatim in double quotation marks to keep it.",
                );
            }
            if resume_text {
                guidance.push(
                    "The previous model stream was interrupted. Continue from the assistant text already delivered without repeating it. Use the completed tool results in the conversation; do not repeat completed tool actions. Tool calls from the interrupted response were not executed.",
                );
            }
            if retrying_decode {
                guidance.push(
                    "The previous model response could not be decoded. None of its proposed tool calls ran. Continue from the results and text already delivered. Do not repeat completed actions. If another tool is needed, use a fresh call ID and a short, complete JSON object matching its schema. Use native JSON types for numbers and booleans.",
                );
            }
            let renderer_note;
            if briefing_recovery == BriefingRecovery::RoundsExhausted {
                guidance.push(
                    "Briefing research has ended. Give a concise plain-text briefing using only completed reads. Include source links and identify gaps. Do not write HTML, call tools, or restart research.",
                );
            } else if briefing_recovery == BriefingRecovery::TimedOut {
                guidance.push("The full edition timed out. Give a short plain-text Daily Daedalus from completed reads now. Lead with verified local changes, personal reminders and conditions. Include available scores as rows. Link each public item, preserve privacy and identify important gaps. Omit unsupported claims, HTML and tool calls.");
            } else if briefing_text_fallback {
                guidance.push(
                    "State that the HTML edition could not be validated. Give a concise plain-text briefing from the completed evidence. Cover each development once, include source links and identify material gaps. Do not write HTML, call tools, or restart research.",
                );
            } else if let BriefingRecovery::RetryRenderer(remaining) = briefing_recovery {
                renderer_note = format!(
                    "The last response had unreadable tool arguments. None of its calls ran. Argument attempts left: {remaining}. Use the collected evidence and any validation feedback to submit one compact, complete edition object with a fresh call ID. Set edition.format to the schema's exact value and use only the listed fields. Cover each development once and keep its source link."
                );
                guidance.push(&renderer_note);
            } else if final_synthesis && !retry_renderer {
                guidance.push(
                    "Finish using the evidence already collected. Render the briefing or return the sourced findings and any explicit gaps.",
                );
            }
            let mut pressure_hint = None;
            if let Some(context) = &mut evidence {
                let serving = task_route.window();
                let allow_edit = matches!(requirement, crate::tool_contracts::Requirement::Auto)
                    && !text_only
                    && !final_synthesis
                    && charter_task.is_none()
                    && validation_recovery.allows(crate::context_management::TOOL);
                let (offer, hint) = context
                    .preflight(
                        &mut history,
                        &tools,
                        serving.as_ref().map(|(_, n)| *n),
                        serving
                            .as_ref()
                            .map_or(model_name.as_str(), |(id, _)| id.as_str()),
                        allow_edit,
                        guidance.iter().map(|note: &&str| note.len() + 64).sum(),
                    )
                    .await;
                if offer {
                    tools.push(crate::context_management::definition());
                }
                pressure_hint = hint;
            }
            // These return with the full catalogue next round. Rejecting a
            // proposal for one must not spend that tool's argument correction.
            let menu_hidden: std::collections::HashSet<_> = prepared
                .tools
                .iter()
                .filter(available)
                .filter(|tool| !in_menu(tool))
                .map(|tool| tool.name.clone())
                .collect();
            if requirement.pending() && tools.is_empty() {
                bail!("Required tool did not complete successfully");
            }
            let mut params = json!({
                "store": false,
                // Renderer recovery accepts exactly one call, even if normal
                // research turns allow several calls to the same tool.
                "parallel_tool_calls": prepared.parallel_tool_calls && !retry_renderer,
                "user": crate::provider::cache_affinity_key(
                    &self.handle.user,
                    &self.handle.conversation,
                    &self.events.run_id,
                ),
            });
            if prepared.model.api_type == "responses" {
                params["truncation"] = json!("auto");
            }
            let tool_count = tools.len();
            if iterations == 1 && tool_count < prepared.tools.len() {
                tracing::info!(
                    event = "initial_tool_menu",
                    available_tools = prepared.tools.len(),
                    advertised_tools = tool_count
                );
            }
            let mut request = CompletionRequest::new("unused")
                .tools(tools.clone())
                .tool_choice(if text_only {
                    rig_core::message::ToolChoice::None
                } else if retry_renderer {
                    rig_core::message::ToolChoice::Specific {
                        function_names: vec![BRIEFING_RENDERER.to_owned()],
                    }
                } else {
                    requirement.choice()
                })
                .additional_params(params);
            request.chat_history = history.clone();
            if let Some(hint) = pressure_hint {
                request.chat_history.push(Message::user(hint));
            }
            for note in &guidance {
                Self::attach_guidance(&mut request.chat_history, note);
            }
            let context_input_bytes = evidence.as_ref().map(|_| {
                crate::context_management::Evidence::input_bytes(&request.chat_history, &tools)
            });
            let model_call = self
                .handle
                .metrics
                .model_calls
                .fetch_add(1, Ordering::Relaxed)
                + 1;
            let correlation_id = crate::provider::model_call_id(&self.events.run_id, model_call);
            let model_started = Instant::now();
            // request_timeout bounds inactivity: time to the first stream item
            // and between items. The supervisor separately tracks when
            // this run last generated content.
            let inactivity = Duration::from_secs_f64(prepared.model.request_timeout.max(1.0));
            // Responses can open immediately, then buffer private reasoning
            // until the first answer after a tool call. Briefings can also
            // batch large renderer arguments between later events.
            let after_tools = !successful_receipts.is_empty() && !resume_text;
            let can_recover_idle = interactive_briefing && !briefing_text_fallback && after_tools;
            let buffered_start =
                interactive_auto && after_tools && prepared.model.api_type == "responses";
            let opened_idle = if can_recover_idle || buffered_start {
                inactivity + inactivity.min(Duration::from_secs(60))
            } else {
                inactivity
            };
            let total_timeout = if briefing_text_fallback {
                briefing_fallback_started = true;
                // Configured and validated alongside the research budget. The
                // single text-only synthesis attempt keeps a total cap.
                Some(prepared.synthesis_retry_timeout_seconds)
            } else {
                None
            };
            let tool_names: Vec<String> = tools.iter().map(|tool| tool.name.clone()).collect();
            if catalog_digest
                .as_ref()
                .is_none_or(|(names, _)| *names != tool_names)
            {
                catalog_digest = Some((tool_names, crate::harness::digest(&json!(tools))));
            }
            tracing::info!(
                event = "model_call_started",
                correlation_id = %correlation_id,
                catalog_digest = catalog_digest.as_ref().map(|(_, digest)| digest.as_str()),
                final_only = response_policy.final_only(),
                model_call,
                iteration = iterations,
                attempt = retry_attempt + 1,
                model = label(&model_name),
                tool_count,
                timeout_seconds = prepared.model.request_timeout,
                opened_timeout_seconds = opened_idle.as_secs_f64(),
                total_timeout_seconds = total_timeout,
                final_synthesis
            );
            let model = provider.completion(&model_name);
            let wire = crate::provider::CompatibleOpenAi::for_session(
                model.wire,
                &self.handle.user,
                &self.handle.conversation,
                &self.events.run_id,
            )
            .with_call_id(&correlation_id);
            let model = rig_core::driver::Model::new(wire, model.transport);
            let mut stream = model.stream(request).context(Phase("model_request"))?;
            let mut stream_idle = opened_idle;
            let idle = tokio::time::sleep(inactivity);
            tokio::pin!(idle);
            let total = async {
                match total_timeout {
                    Some(seconds) => {
                        tokio::time::sleep(Duration::from_secs_f64(seconds.max(1.0))).await
                    }
                    None => std::future::pending().await,
                }
            };
            tokio::pin!(total);
            let mut partial = String::new();
            let mut response_start = None;
            let mut accumulated_responses = false;
            let mut interrupted = false;
            let mut inactive = false;
            let mut stream_error = None;
            let mut received_item = false;
            let mut last_activity = Instant::now();
            let mut last_item = model_started;
            let mut max_gap = Duration::ZERO;
            let mut item_count = 0u64;
            loop {
                tokio::select! {
                    biased;
                    Some(command) = self.inbox.recv() => {
                        self.accept(command).await?;
                        interrupted = true;
                        break;
                    }
                    item = stream.next() => match item {
                        None => break,
                        Some(Err(error)) => { stream_error = Some(error); break; },
                        Some(Ok(item)) => {
                            max_gap=max_gap.max(last_item.elapsed());
                            last_item=Instant::now();
                            item_count+=1;
                            if !received_item {
                                tracing::info!(event = "model_first_event", model_call,
                                    elapsed_ms = model_started.elapsed().as_millis() as u64);
                            }
                            received_item = true;
                            let visible = match &item {
                                Item::Unknown(payload) if payload.value()["type"] == crate::provider::responses::TEXT_UPDATE => {
                                    accumulated_responses = true;
                                    payload.value()["text"].as_str().map(|text| (text, payload.value()["replace"] == true))
                                }
                                Item::Unknown(payload) if payload.value()["type"] == "daedalus.responses_activity" => {
                                    accumulated_responses = true;
                                    None
                                }
                                Item::Event(StreamEvent::Text { text, .. }) if !accumulated_responses => Some((text.as_str(), false)),
                                _ => None,
                            };
                            let writing = visible.is_some_and(|(text, _)| !text.is_empty());
                            let private = match &item {
                                Item::Unknown(payload) => payload.value()["type"] == "daedalus.responses_activity"
                                    && payload.value()["generating"] == true,
                                Item::Event(StreamEvent::Reasoning { text, .. }) => !text.is_empty(),
                                Item::Event(StreamEvent::Arguments { json, .. }) => !json.is_empty(),
                                _ => false,
                            };
                            if (writing || private) && !self.handle.autonomy {
                                self.handle.metrics.record_generation();
                            }
                            if buffered_start && writing {
                                stream_idle = inactivity;
                            }
                            idle.as_mut().reset(tokio::time::Instant::now() + stream_idle);
                            if let Some((text, replace)) = visible {
                                if replace { partial.clear(); }
                                if withhold_text && partial.len().saturating_add(text.len()) > crate::response_policy::MAX_WITHHELD_BYTES {
                                    return Err(anyhow::anyhow!("Withheld response exceeded output limit").context(Phase("model_stream")));
                                }
                                partial.push_str(text);
                                if !withhold_text {
                                    if replace {
                                        if let Some(start) = response_start {
                                            response_text.replace(&self.events, start, text).await?;
                                        } else {
                                            response_text.delta(&self.events, text).await?;
                                            response_start = Some(response_text.len() - text.len());
                                        }
                                    } else {
                                        response_text.delta(&self.events, text).await?;
                                        if response_start.is_none() && !text.is_empty() {
                                            response_start = Some(response_text.len() - text.len());
                                        }
                                    }
                                    last_activity = Instant::now();
                                } else if last_activity.elapsed() >= Duration::from_secs(15) {
                                    self.events.raw(": model active\n\n".into()).await?;
                                    last_activity = Instant::now();
                                }
                            } else if last_activity.elapsed() >= Duration::from_secs(15) {
                                // Reasoning and argument fragments are private,
                                // but their arrival proves the stream is active.
                                // A silent provider emits no activity comments.
                                self.events.raw(": model active\n\n".into()).await?;
                                last_activity = Instant::now();
                            }
                        },
                    },
                    _ = &mut idle => { inactive = true; break; }
                    _ = &mut total => { inactive = true; break; }
                    _ = self.events.sender.closed() => bail!("Client disconnected"),
                }
            }
            let max_gap = max_gap.max(last_item.elapsed());
            if interactive_briefing || (buffered_start && (inactive || max_gap > inactivity)) {
                tracing::info!(
                    event = if interactive_briefing {
                        "briefing_stream_activity"
                    } else {
                        "post_tool_stream_activity"
                    },
                    model_call,
                    item_count,
                    max_gap_ms = max_gap.as_millis() as u64,
                    opened_idle_ms = opened_idle.as_millis() as u64,
                    stream_idle_ms = stream_idle.as_millis() as u64,
                    inactive
                );
            }
            if interrupted {
                tracing::info!(
                    event = "model_call_interrupted",
                    model_call,
                    reason = "steering",
                    elapsed_ms = model_started.elapsed().as_millis() as u64,
                    output_bytes = partial.len()
                );
                // The incomplete provider response never contributes tool calls.
                // Keep text already shown to the user in the next request.
                drop(stream);
                retry_attempt = 0;
                if !partial.is_empty() && !withhold_text {
                    history.push(Message::assistant(partial));
                }
                continue;
            }
            // `None` is a silent provider: no stream item within the
            // inactivity timeout. Like a transport failure it is retryable.
            let completion = match stream_error {
                Some(error) => Err(Some(error)),
                None if inactive => {
                    drop(stream);
                    Err(None)
                }
                None => stream.finish().await.map_err(Some),
            };
            if let Err(Some(error)) = &completion
                && crate::provider::context_length_exceeded(error)
                && !context_compacted
                && !briefing_text_fallback
                && partial.is_empty()
                && retry_attempt < prepared.model.max_retries
            {
                let saved_bytes = if let Some(context) = &mut evidence {
                    context.recover(&mut history, &tools).await
                } else {
                    self.compact_rejected_history(&mut history, &successful_receipts, &tools)
                        .await
                };
                if saved_bytes > 0 {
                    context_compacted = true;
                    retry_attempt += 1;
                    iterations -= 1;
                    tracing::warn!(
                        event = "model_context_compacted",
                        model_call,
                        retry_attempt,
                        saved_bytes
                    );
                    continue;
                }
            }
            // A rejected terminal batch has no admitted calls. Recover only
            // in an interactive continuation with prior evidence. Briefings
            // and standalone previews have their own correction policies.
            let rejected_arguments = interactive_auto
                && !successful_receipts.is_empty()
                && !tools.is_empty()
                && matches!(&completion, Err(Some(error))
                    if crate::provider::malformed_tool_arguments(error)
                        && !crate::provider::malformed_html_preview(error));
            let completed = match completion {
                Ok(completed) => completed,
                Err(Some(error))
                    if prepared.daily_summary
                        && !autonomy_output
                        && matches!(requirement, crate::tool_contracts::Requirement::Auto)
                        && !briefing_text_fallback
                        && !successful_receipts.is_empty()
                        && (partial.is_empty() || withhold_text)
                        && crate::provider::malformed_tool_arguments(&error) =>
                {
                    // No call from the rejected batch was admitted. Keep the
                    // last successful receipts and never replay its arguments.
                    let remaining = validation_recovery.reject(BRIEFING_RENDERER);
                    if round_available
                        && remaining > 0
                        && prepared
                            .final_tools
                            .iter()
                            .any(|name| name == BRIEFING_RENDERER)
                        && tools.iter().any(|tool| tool.name == BRIEFING_RENDERER)
                    {
                        briefing_recovery = BriefingRecovery::RetryRenderer(remaining);
                        tracing::warn!(
                            event = "briefing_renderer_retry",
                            model_call,
                            remaining,
                            reason = "malformed_tool_arguments"
                        );
                    } else {
                        briefing_recovery = BriefingRecovery::SourcedText;
                        tracing::warn!(
                            event = "briefing_text_fallback",
                            model_call,
                            reason = "malformed_tool_arguments"
                        );
                    }
                    continue;
                }
                Err(Some(error))
                    if interactive_auto
                        && round_available
                        && (partial.is_empty() || withhold_text)
                        && crate::provider::malformed_html_preview(&error)
                        && tools.iter().any(|tool| tool.name == SANDBOX_HTML) =>
                {
                    // Only the preview call was proposed. Never replay a
                    // workspace write or a publication to repair its arguments.
                    let remaining = validation_recovery.reject(SANDBOX_HTML);
                    preview_guidance = Some(if remaining == 0 {
                        "The HTML preview arguments remained unreadable. Preview delivery is disabled. Report the gap without claiming delivery.".into()
                    } else {
                        format!(
                            "The HTML preview call had unreadable arguments and did not run. Argument attempts left: {remaining}. Submit the checked workspace path as file_path with a fresh call ID. Do not repeat completed actions."
                        )
                    });
                    continue;
                }
                Err(error)
                    if !briefing_text_fallback
                        && error.as_ref().is_none_or(|error| {
                            crate::provider::retryable(error)
                                || (decode_recoveries == 0
                                    && (rejected_arguments
                                        || crate::provider::stream_decode_error(error)))
                        })
                        && retry_attempt < prepared.model.max_retries =>
                {
                    if rejected_arguments
                        || error
                            .as_ref()
                            .is_some_and(crate::provider::stream_decode_error)
                    {
                        decode_recoveries += 1;
                        retrying_decode = true;
                    }
                    retry_attempt += 1;
                    iterations -= 1;
                    // Tools only execute after a complete model response. Keep
                    // prior results and visible text, but discard every tool
                    // proposal from this failed attempt, even a finished item.
                    let output_bytes = partial.len();
                    if !partial.is_empty() && !withhold_text {
                        history.push(Message::assistant(partial));
                        // Text before a rejected call is a progress update.
                        // Start a new block with the usual post-tool allowance.
                        resume_text = !rejected_arguments;
                    }
                    let delay = Duration::from_millis(250 * (1 << retry_attempt.min(5)));
                    tracing::warn!(
                        event = "model_retry_scheduled",
                        model_call,
                        retry_attempt,
                        decode_recoveries,
                        delay_ms = delay.as_millis() as u64,
                        error_kind = match &error {
                            None => "inactivity_timeout",
                            Some(error) => crate::provider::error_kind(error),
                        },
                        http_status = error
                            .as_ref()
                            .and_then(|error| error.provider_response_status())
                            .map(|status| status.as_u16()),
                        elapsed_ms = model_started.elapsed().as_millis() as u64,
                        received_item,
                        output_bytes,
                        resuming = resume_text
                    );
                    tokio::select! {
                        biased;
                        Some(command) = self.inbox.recv() => { self.accept(command).await?; retry_attempt = 0; },
                        _ = tokio::time::sleep(delay) => {},
                        _ = self.events.sender.closed() => bail!("Client disconnected"),
                    }
                    continue;
                }
                Err(None) if can_recover_idle && (partial.is_empty() || withhold_text) => {
                    briefing_recovery = BriefingRecovery::TimedOut;
                    tracing::warn!(
                        event = "briefing_text_fallback",
                        model_call,
                        reason = "inactivity_timeout"
                    );
                    continue;
                }
                Err(None)
                    if briefing_text_fallback
                        && weather_backup.is_some()
                        && self.revision == 0
                        && self.finish_if_idle().await? =>
                {
                    tracing::warn!(event = "briefing_forecast_fallback", model_call);
                    response_text
                        .delta(&self.events, weather_backup.as_deref().unwrap())
                        .await?;
                    self.events.usage(self.handle.metrics.snapshot()).await?;
                    self.events.finish("stop").await?;
                    return Ok(());
                }
                Err(None) => {
                    tracing::error!(
                        event = "model_call_failed",
                        model_call,
                        error_kind = "inactivity_timeout",
                        retry_attempt,
                        decode_recoveries,
                        elapsed_ms = model_started.elapsed().as_millis() as u64,
                        received_item,
                        output_bytes = partial.len(),
                    );
                    return Err(
                        anyhow::anyhow!("Model request timed out").context(Phase("model_stream"))
                    );
                }
                Err(Some(error)) => {
                    tracing::error!(
                        event = "model_call_failed",
                        model_call,
                        error_kind = crate::provider::error_kind(&error),
                        retry_attempt,
                        decode_recoveries,
                        elapsed_ms = model_started.elapsed().as_millis() as u64,
                        received_item,
                        output_bytes = partial.len(),
                    );
                    return Err(anyhow::Error::new(error).context(Phase("model_stream")));
                }
            };
            retry_attempt = 0;
            context_compacted = false;
            if let Some(context) = &mut evidence {
                context.observed_history(history.len());
            }
            if let (Some(context), Some(size), Some(tokens), Some((target, _))) = (
                &mut evidence,
                context_input_bytes,
                completed.usage.input_tokens,
                task_route.window(),
            ) {
                context.budget.observe(&target, size, tokens);
            }
            retrying_decode = false;
            // The interrupted attempt's text is already visible; an empty
            // continuation completes that answer rather than replacing it.
            let resumed = std::mem::take(&mut resume_text);
            if let Some(worker) = worker {
                worker
                    .usage(
                        completed.usage.input_tokens,
                        completed.usage.output_tokens,
                        completed.usage.cached_input_tokens,
                    )
                    .await?;
            }
            self.handle.metrics.record_usage(
                completed.usage.input_tokens,
                completed.usage.output_tokens,
                completed.usage.cached_input_tokens,
            );
            if retry_renderer && completed.finish_reason() == Some(FinishReason::Length) {
                briefing_recovery = BriefingRecovery::SourcedText;
                tracing::warn!(
                    event = "briefing_text_fallback",
                    model_call,
                    reason = "renderer_output_limit"
                );
                continue;
            }
            if !matches!(
                completed.finish_reason(),
                Some(FinishReason::Stop | FinishReason::ToolCalls)
            ) {
                return Err(anyhow::anyhow!("Model response did not complete")
                    .context(Phase("model_finish")));
            }
            let mut calls: Vec<_> = completed.tool_calls().cloned().collect();
            tracing::info!(
                event = "model_call_finished",
                model_call,
                elapsed_ms = model_started.elapsed().as_millis() as u64,
                output_bytes = partial.len(),
                tool_calls = calls.len(),
                usage_reported = completed.usage.is_reported(),
                input_tokens = completed.usage.input_tokens,
                cached_tokens = completed.usage.cached_input_tokens,
                output_tokens = completed.usage.output_tokens
            );
            self.drain().await?;
            if handback && !calls.is_empty() {
                // Discard even the text from a reply that ignored tool_choice.
                if !self.pending.is_empty() || !self.finish_if_idle().await? {
                    continue;
                }
                bail!("Model response did not complete");
            }
            if retry_renderer
                && (calls.len() != 1 || calls[0].function.name.as_str() != BRIEFING_RENDERER)
            {
                briefing_recovery = BriefingRecovery::SourcedText;
                tracing::warn!(
                    event = "briefing_text_fallback",
                    model_call,
                    reason = "renderer_not_returned",
                    call_shape = match calls.len() {
                        0 => "missing",
                        1 => "wrong_tool",
                        _ => "multiple",
                    },
                );
                continue;
            }
            if calls.is_empty() && review_tool_omission && self.pending.is_empty() {
                tracing::info!(event = "tool_omission_review");
                Self::attach_guidance(
                    &mut history,
                    "No tool has executed for this request. Your proposed answer was withheld for one evidence check. Re-read the user's request: if it asks you to invoke an available capability, call it and answer from the actual result. Do not invent or simulate evidence, even for a synthetic test. If the request merely discusses or quotes a tool, forbids tool use, or needs clarification, answer directly without invoking it. This check does not authorize extra actions.",
                );
                continue;
            }
            if calls.is_empty() && requirement.pending() {
                missing_tool_recoveries += 1;
                tracing::warn!(
                    event = "required_tool_missing",
                    attempt = missing_tool_recoveries
                );
                if missing_tool_recoveries >= 2 {
                    if rejected_reports > 0 {
                        break;
                    }
                    bail!("Required tool did not complete successfully");
                }
                Self::attach_guidance(
                    &mut history,
                    "The required tool has not succeeded. Your proposed answer was withheld. Invoke the required tool and use its actual result. Do not invent evidence.",
                );
                continue;
            }
            // The first attempt to finish may lack both evidence and valid
            // fields. Check the effect first, then require a fresh full report.
            // Do not freeze stale findings or spend a formatting attempt on a read.
            let needs_verification = charter_report
                && !charter_unverified_groups.is_empty()
                && self.pending.is_empty()
                && (matches!(requirement, crate::tool_contracts::Requirement::Auto)
                    || verification_until.is_some()
                        && matches!(requirement, crate::tool_contracts::Requirement::Any))
                && match &calls[..] {
                    [] => true,
                    [call] if call.function.name.as_str() == crate::autonomy_output::TOOL => {
                        !matches!(
                            call.function.arguments["outcome"]["status"].as_str(),
                            Some("failed" | "uncertain")
                        )
                    }
                    _ => false,
                };
            if needs_verification
                && verification_until.is_none()
                && let Some(task) = &charter_task
            {
                // One turn per outstanding service plus one for a failed read.
                let rounds = (charter_unverified_groups.len() + 1)
                    .min(task.max_tool_calls.saturating_sub(charter_tool_calls))
                    .min(prepared.max_iterations.saturating_sub(iterations));
                verification_until = Some(iterations + rounds);
                completion_limit = Some(iterations + rounds + COMPLETION_ROUNDS);
                tracing::info!(
                    event = "autonomy_verification_needed",
                    services = charter_unverified_groups.len(),
                    rounds
                );
                if calls.is_empty() {
                    Self::attach_guidance(&mut history, VERIFICATION_NEEDED);
                    continue;
                }
            }
            if calls.is_empty() && autonomy_output && self.pending.is_empty() {
                // Research has finished. Force only the serialization tool;
                // completed actions cannot be replayed during this phase. Like
                // the other withheld answers, the prose is dropped so the
                // guidance rides inside the last tool result instead of
                // opening a user turn after an assistant message.
                requirement =
                    crate::tool_contracts::Requirement::Named(crate::autonomy_output::TOOL.into());
                completion_limit.get_or_insert(iterations + COMPLETION_ROUNDS);
                Self::attach_guidance(&mut history, crate::autonomy_output::GUIDANCE);
                continue;
            }
            let keep_draft = calls.is_empty()
                && progress_draft.as_deref().is_some_and(|draft| {
                    partial
                        .trim()
                        .strip_prefix(['"', '“'])
                        .and_then(|text| text.strip_suffix(['"', '”']))
                        == Some(draft.trim())
                });
            if !keep_draft && let Some(message) = completed.message() {
                history.push(message);
            }
            if calls.is_empty() {
                if !self.pending.is_empty() {
                    continue;
                }
                let reply = if withhold_text {
                    &partial
                } else {
                    response_text.block()
                };
                let progress = !final_synthesis
                    && (tool_count > 0 || handback)
                    && crate::tool_contracts::announces_work(
                        reply,
                        latest_steering.as_deref().unwrap_or(&query),
                    );
                if progress {
                    tracing::info!(
                        event = "progress_without_tool_call",
                        model_call,
                        repeated = progress_draft.is_some()
                    );
                    if progress_draft.is_none() && !handback {
                        unavailable_batches = 0;
                        progress_draft = Some(reply.to_owned());
                        continue;
                    }
                }
                if !self.finish_if_idle().await? {
                    continue;
                }
                if progress {
                    bail!("Model response did not complete");
                }
                if partial.is_empty() && !resumed {
                    bail!("Model completed without an answer");
                }
                if let Some(draft) = progress_draft.as_deref().filter(|_| keep_draft) {
                    if response_policy.final_only() {
                        response_text.delta(&self.events, draft).await?;
                    }
                } else if withhold_text {
                    response_text.delta(&self.events, &partial).await?;
                }
                self.events.usage(self.handle.metrics.snapshot()).await?;
                self.events.finish("stop").await?;
                return Ok(());
            }
            progress_draft = None;
            if briefing_text_fallback {
                bail!("Briefing text fallback proposed tools despite disabled tool access");
            }
            let batch_revision = self.revision;
            if let Some(cfg) = config {
                for call in &mut calls {
                    let config = &cfg.raw["functions"][call.function.name.as_str()];
                    if catalog.decode_briefing_edition(call, config) {
                        tracing::info!(event = "briefing_edition_decoded");
                    }
                }
            }
            if interactive_briefing
                && let [call] = &mut calls[..]
                && let Some(config) = preparation
                    .as_ref()
                    .map(|p| &p.config)
                    .or_else(|| legacy_context.as_ref().map(|(cfg, _)| cfg))
                && catalog.project_edition(call, &config.raw["functions"][BRIEFING_RENDERER])
            {
                tracing::info!(event = "briefing_envelope_normalized", model_call);
            }
            if let Some(repair) = &summary_repair
                && let [call] = &mut calls[..]
                && call.function.name.as_str() == crate::autonomy_output::TOOL
            {
                call.function.arguments = repair.merge(&call.function.arguments);
            }
            let mut problems = catalog.check_batch(&calls, &tools)?;
            if needs_verification && let [call] = &calls[..] {
                history.push(Message::tool_result(
                    call.id.clone(),
                    call.function.name.clone(),
                    VERIFICATION_NEEDED,
                ));
                continue;
            }
            // Count only batches that could not possibly execute. A connector,
            // an advertised call needing correction or a temporarily hidden
            // first-round tool still has a path to progress.
            if interactive_auto
                && calls.iter().all(|call| {
                    let name = call.function.name.as_str();
                    !menu_hidden.contains(name) && !tools.iter().any(|tool| tool.name == name)
                })
            {
                unavailable_batches += 1;
            } else {
                unavailable_batches = 0;
            }
            // Do not dispatch a malformed or unavailable call by rewriting
            // it. Recheck any public defaults against the advertised schema.
            if interactive_briefing
                && self.revision == 0
                && let Some(day) = edition_day
            {
                let mut changed = false;
                for (call, problem) in calls.iter_mut().zip(&problems) {
                    if !problem.is_empty() {
                        continue;
                    }
                    let name = call.function.name.as_str();
                    let args = &mut call.function.arguments;
                    if name == "source_verifier_tool"
                        && args["operation"] == "plan_sources"
                        && standard_edition
                    {
                        args["research_question"] = json!(format!(
                            "Daily briefing {day}. Current news on local changes, birding, photography, music, science fiction, systems engineering, energy and wildlife policy. Weather, team scores, fantasy scores and permitted personal plans."
                        ));
                        changed = true;
                    }
                    if standard_edition
                        && let Some(w) = workflow
                        && let Some(batch) = discovery.batch(name, args, w)
                    {
                        *args = batch;
                        changed = true;
                    }
                }
                if changed {
                    problems = catalog.check_arguments(&calls, &tools);
                }
            }
            // JSON Schema omits Pydantic's cross-field/date validators. Ask the
            // same model that owns worker publication before ending this run.
            // Errors join the existing bounded correction path; research and
            // mutations are not replayed to repair completion formatting.
            if let Some(task) = &charter_task
                && calls.len() == 1
            {
                let call = &calls[0];
                if call.function.name.as_str() == crate::autonomy_output::TOOL
                    && tools.iter().any(|t| t.name == crate::autonomy_output::TOOL)
                    && (problems[0].is_empty()
                        || crate::autonomy_output::valid_except_summary(
                            &body["autonomy_output_schema"],
                            &call.function.arguments,
                        )?)
                {
                    let validation: crate::autonomy_output::Validation =
                        if let Some(worker) = worker {
                            worker.validate(&call.function.arguments).await?
                        } else {
                            let check = self
                                .http
                                .post(format!("{}/runtime/v1/autonomy/validate", self.tools_url))
                                .query(&[("task_kind", task.kind.as_str())])
                                .headers(self.headers.clone())
                                .json(&call.function.arguments)
                                .timeout(Duration::from_secs(10))
                                .send();
                            let response = tokio::select! {
                                response = check => response?,
                                _ = self.events.sender.closed() => bail!("Client disconnected"),
                            };
                            response.error_for_status()?.json().await?
                        };
                    // A stricter caller schema still wins over the worker.
                    if !validation.problem.is_empty() {
                        problems[0] = validation.problem;
                    }
                    let status = call.function.arguments["outcome"]["status"].as_str();
                    if validation.summary_only
                        && summary_repair.is_none()
                        && !(charter_mutated && status == Some("deferred"))
                        && (charter_unverified_groups.is_empty()
                            || !matches!(status, Some("completed" | "partial")))
                    {
                        summary_repair = Some(crate::autonomy_output::SummaryRepair {
                            findings: call.function.arguments.clone(),
                            fallback: validation.fallback_summary,
                        });
                    }
                }
            }
            // A premature completion with valid arguments is an ordering
            // rejection, not an invalid-argument strike: two such batches must
            // not disable the tool the run has to finish with.
            let mut ordering_only = vec![false; calls.len()];
            if autonomy_output && calls.len() > 1 {
                for ((call, problem), ordering) in
                    calls.iter().zip(&mut problems).zip(&mut ordering_only)
                {
                    if call.function.name.as_str() == crate::autonomy_output::TOOL {
                        *ordering = problem.is_empty();
                        *problem =
                            "Submit the result alone after all other tool results are available."
                                .into();
                    }
                }
            }
            // A standalone, advertised charter submission ends research.
            // Only the submission tool remains available during correction.
            let repairing_report = charter_report
                && calls.len() == 1
                && calls[0].function.name.as_str() == crate::autonomy_output::TOOL
                && tools
                    .iter()
                    .any(|tool| tool.name == crate::autonomy_output::TOOL)
                && !problems[0].is_empty();
            let mut report_exhausted = false;
            let mut revised_report = false;
            if repairing_report {
                if rejected_reports == 0 {
                    // The worker can learn from a corrected run even if it finishes
                    // successfully. Keep the rejected draft and diagnostics private.
                    let reason = if summary_repair.is_some() {
                        "summary_format"
                    } else {
                        "report_validation"
                    };
                    self.events
                        .event("autonomy_report_correction", json!({"reason": reason}))
                        .await?;
                    requirement = crate::tool_contracts::Requirement::Named(
                        crate::autonomy_output::TOOL.into(),
                    );
                    completion_limit = Some(iterations + MAX_REPORT_CORRECTIONS);
                }
                // Compare only what the model can revise. In a note-only
                // correction, an absent summary and a merged null are the
                // same omission. Keep at most one rejected draft in memory.
                let draft = &calls[0].function.arguments;
                let editable = if summary_repair.is_some() {
                    &draft["outcome"]["summary"]
                } else {
                    draft
                };
                report_exhausted = rejected_reports >= MAX_REPORT_CORRECTIONS;
                if let Some((problem, prior)) = first_rejection.take() {
                    if problem == problems[0] {
                        revised_report = !report_exhausted
                            && !charter_mutated
                            && prior != *editable
                            && summary_repair.as_ref().is_none_or(|r| r.fallback.is_none());
                        report_exhausted = !revised_report;
                    }
                } else if rejected_reports == 0 {
                    first_rejection = Some((problems[0].clone(), editable.clone()));
                }
                rejected_reports += 1;
                if revised_report {
                    tracing::info!(
                        event = "autonomy_report_revised",
                        summary_only = summary_repair.is_some()
                    );
                }
                // The worker validated the original findings independently.
                // Recheck the full caller schema, never the correction menu.
                if report_exhausted
                    && !charter_mutated
                    && let Some(repair) = &summary_repair
                    && let Some(summary) = &repair.fallback
                {
                    let mut result = repair.findings.clone();
                    result["outcome"]["summary"] = json!(summary);
                    if crate::tool_contracts::validator(&body["autonomy_output_schema"])?
                        .is_valid(&result)
                    {
                        calls[0].function.arguments = result;
                        problems[0].clear();
                        report_exhausted = false;
                        tracing::info!(event = "autonomy_summary_recovered");
                    }
                }
            }
            let (counted_calls, counted_problems): (Vec<_>, Vec<_>) = calls
                .iter()
                .zip(&problems)
                .zip(&ordering_only)
                .filter(|((call, _), ordering)| {
                    let name = call.function.name.as_str();
                    !(**ordering
                        || menu_hidden.contains(name)
                        || charter_report && name == crate::autonomy_output::TOOL)
                })
                .map(|((call, problem), _)| (call.clone(), problem.clone()))
                .unzip();
            let recovery_exhausted = report_exhausted
                || validation_recovery.exhausted(&counted_calls, &counted_problems);
            // Every tool result must directly answer the assistant's calls.
            // Correction guidance travels inside each rejected call's result:
            // the request stays a tool continuation for the current provider
            // instead of presenting a new user turn to the routing gateway.
            if problems.iter().any(|problem| !problem.is_empty()) {
                invalid_batches += 1;
                let diagnostics: Vec<_> = calls.iter().zip(&problems)
                    .filter(|(_, problem)| !problem.is_empty())
                    .map(|(call, problem)| json!({
                        "tool": if tools.iter().any(|tool| tool.name == call.function.name.as_str()) {
                            call.function.name.as_str()
                        } else { "<unavailable>" },
                        "constraint": problem
                    })).collect();
                tracing::warn!(
                    event = "tool_batch_rejected",
                    attempt = invalid_batches,
                    calls = calls.len(),
                    recovery_exhausted,
                    problems = %json!(diagnostics)
                );
                if report_exhausted {
                    break;
                }
                let renderer_only_errors = calls
                    .iter()
                    .zip(&problems)
                    .filter(|(_, problem)| !problem.is_empty())
                    .all(|(call, _)| call.function.name.as_str() == BRIEFING_RENDERER);
                let guidance = if unavailable_batches >= UNAVAILABLE_BATCH_LIMIT {
                    tracing::warn!(
                        event = "unavailable_tool_limit",
                        model_call,
                        unavailable_batches
                    );
                    "None of these calls ran. The requested tools are unavailable."
                } else if unavailable_batches > 0 {
                    "These calls did not run. Choose an advertised alternative with a fresh call ID, or answer from completed results and explain what remains unverified."
                } else if retry_renderer {
                    if round_available && !recovery_exhausted {
                        briefing_recovery = BriefingRecovery::CorrectRenderer;
                        tracing::info!(
                            event = "briefing_renderer_retry",
                            model_call,
                            reason = "renderer_arguments"
                        );
                        "Correct all reported fields in the complete edition object. Use only the advertised fields, keep each development once with its source and submit the renderer alone with a fresh call ID."
                    } else {
                        briefing_recovery = BriefingRecovery::SourcedText;
                        tracing::info!(
                            event = "briefing_text_fallback",
                            model_call,
                            reason = "renderer_arguments"
                        );
                        "The edition did not run. Use the collected evidence for the sourced text briefing."
                    }
                } else if revised_report && summary_repair.is_some() {
                    "Last correction. Send only outcome.summary with a fresh call ID. Preserve the requested findings and any unresolved gaps within the field limit."
                } else if revised_report {
                    "Last correction. Rebuild the report using only declared fields at each level. Preserve the verified evidence and any unfinished work. Submit it alone with a fresh call ID."
                } else if repairing_report && summary_repair.is_some() {
                    "Use a fresh call ID and send only outcome.summary. Preserve the requested detail, uncertainty and partial failures. All other fields are saved."
                } else if repairing_report {
                    "Correct the reported fields and submit the full result alone with a fresh call ID. Use the existing tool results as evidence."
                } else if recovery_exhausted {
                    if prepared.daily_summary && renderer_only_errors && !requirement.pending() {
                        briefing_recovery = BriefingRecovery::SourcedText;
                        tracing::info!(
                            event = "briefing_text_fallback",
                            reason = "renderer_arguments"
                        );
                    }
                    "Tools with repeated invalid arguments have been disabled for this run. Continue with successful results and other available tools. Report the affected gap without claiming those calls succeeded. Do not repeat disabled calls."
                } else if interactive_briefing
                    && !round_available
                    && !successful_receipts.is_empty()
                {
                    "Invalid calls did not run. Use only completed results and report any gaps."
                } else if interactive_briefing && renderer_only_errors {
                    "The renderer did not run. Correct the reported fields in the existing edition and resubmit it alone with a fresh call ID. Omit edition.title and unused optional fields. Keep each verified fantasy row under edition.scoreboard.fantasy with league, score, projected and its ESPN tool source. Keep other verified sections and their sources unchanged."
                } else {
                    "Invalid calls did not run. Check the other results before continuing. Correct invalid arguments once using the advertised schemas and fresh call IDs. Resolve identifiers from earlier results, supplied context or available memory; do not guess missing values. Read results before dependent calls."
                };
                let mut valid = Vec::new();
                for (call, problem) in calls.into_iter().zip(problems) {
                    if problem.is_empty() {
                        valid.push(call);
                        continue;
                    }
                    let name = call.function.name.as_str();
                    let connector_note;
                    let guidance = if unavailable_batches == 1
                        && round_available
                        && validation_recovery.allows(name)
                        && let Some((group, _)) = name.split_once("__")
                        && let Some(connector) = tools
                            .iter()
                            .find(|tool| tool.name.strip_suffix("__connect") == Some(group))
                    {
                        connector_note = format!(
                            "This operation did not run. If the user requested this access, use {} to discover available operations. Use only returned names and schemas with fresh call IDs.",
                            connector.name
                        );
                        connector_note.as_str()
                    } else if round_available
                        && validation_recovery.allows(name)
                        && tools.iter().any(|tool| tool.name == name)
                    {
                        match name {
                            SANDBOX_HTML => {
                                "Preview delivery did not run. Correct file_path to the checked workspace HTML file and resubmit with a fresh call ID. Do not repeat completed actions."
                            }
                            BRIEFING_RENDERER if !prepared.daily_summary => {
                                "The renderer did not run. Correct the reported edition fields and resubmit with a fresh call ID."
                            }
                            _ => guidance,
                        }
                    } else {
                        guidance
                    };
                    history.push(Message::tool_result(
                        call.id,
                        call.function.name,
                        json!({"status":"error", "executed":false, "error":"invalid_tool_batch",
                            "detail":problem, "guidance":guidance})
                        .to_string(),
                    ));
                }
                calls = valid;
            }
            // Ask once, before scheduling any affected sibling. The model
            // still sees the full menu and may issue a new, validated call.
            // Bind the review to each proposal so routing stays on this turn.
            if scope_pending {
                let config = preparation
                    .as_ref()
                    .map(|p| &p.config)
                    .or_else(|| legacy_context.as_ref().map(|(cfg, _)| cfg));
                let before = calls.len();
                calls.retain(|call| {
                    let name = call.function.name.as_str();
                    let kind = config.and_then(|cfg| cfg.raw["functions"][name]["_type"].as_str());
                    if !crate::tool_contracts::accesses_data(name, kind) {
                        return true;
                    }
                    history.push(Message::tool_result(
                        call.id.clone(),
                        call.function.name.clone(),
                        json!({"status":"scope_review", "executed":false,
                            "guidance":crate::tool_contracts::SCOPE_REVIEW})
                        .to_string(),
                    ));
                    false
                });
                if before != calls.len() {
                    scope_pending = false;
                    tracing::info!(event = "tool_scope_review", calls = before - calls.len());
                }
            }
            let mut queued = VecDeque::from(calls);
            let mut active = FuturesUnordered::new();
            let mut admission = Admission::default();
            let concurrency = if prepared.parallel_tool_calls {
                crate::config::MAX_CONCURRENCY
            } else {
                1
            };
            let mut terminal = None;
            // Where the approval boundary's own result sits in the transcript,
            // so a redirect that pre-empts the approval can neutralise it.
            let mut terminal_result = None;
            while !queued.is_empty() || !active.is_empty() {
                self.drain().await?;
                while active.len() < concurrency {
                    let redirected = self.revision != batch_revision
                        || !self.pending.is_empty()
                        || terminal.is_some();
                    let candidates: Vec<_> = queued
                        .iter()
                        .map(|call| {
                            let name = call.function.name.as_str();
                            (
                                self.execution_group(name),
                                self.execution_concurrency(name),
                                redirected || guard_disabled.contains(name),
                            )
                        })
                        .collect();
                    let position = admission.next(
                        candidates
                            .iter()
                            .map(|(group, limit, bypass)| (group.as_str(), *limit, *bypass)),
                    );
                    let Some(position) = position else {
                        break;
                    };
                    let mut call = queued.remove(position).expect("queued call exists");
                    let name = call.function.name.to_string();
                    let id = call.id.to_string();
                    if self.revision != batch_revision
                        || !self.pending.is_empty()
                        || terminal.is_some()
                    {
                        tracing::info!(
                            event = "tool_call_skipped",
                            reason = "redirected_or_terminal"
                        );
                        history.push(Message::tool_result(call.id, call.function.name, "Not executed: this run was redirected or reached an approval boundary."));
                        continue;
                    }
                    if guard_disabled.contains(&name) {
                        // Proposed before an identical failure disabled it.
                        tracing::info!(event = "tool_call_skipped", reason = "tool_disabled");
                        history.push(Message::tool_result(
                            call.id,
                            call.function.name,
                            json!({"status":"error", "executed":false, "error":"tool_disabled",
                                "guidance":REPEATED_FAILURE_GUIDANCE})
                            .to_string(),
                        ));
                        continue;
                    }
                    if let Some(task) = &charter_task {
                        let completion = name == crate::autonomy_output::TOOL;
                        let problem = if !task.allows(&name, &call.function.arguments) {
                            Some(
                                "Not executed: this capability is outside the selected autonomous responsibility. Report the limitation and continue authorized work.",
                            )
                        } else if verification_until.is_some()
                            && !completion
                            && !task.recovery_read(
                                &name,
                                &call.function.arguments,
                                &charter_unverified_groups,
                                charter_policies.as_ref(),
                            )
                        {
                            Some(
                                "Only a read of a service still awaiting verification can run. Do not repeat a write.",
                            )
                        } else if crate::autonomy_policy::Task::patch_target(
                            &name,
                            &call.function.arguments,
                        )
                        .is_some_and(|target| !charter_backups.contains(&target))
                        {
                            Some(
                                "Not executed: first create and read back a cluster ConfigMap backup of this object's current configuration in the same namespace and context. A backup for another object does not authorize this patch.",
                            )
                        } else if !completion && charter_tool_calls >= task.max_tool_calls {
                            completion_limit.get_or_insert(iterations + COMPLETION_ROUNDS);
                            requirement = crate::tool_contracts::Requirement::Named(
                                crate::autonomy_output::TOOL.into(),
                            );
                            Some(TOOL_BUDGET_REACHED)
                        } else if completion
                            && charter_mutated
                            && call.function.arguments["outcome"]["status"] == "deferred"
                        {
                            Some(
                                "A mutation was attempted. Report completed, partial, failed or uncertain with evidence; deferred is reserved for work with no attempted mutation.",
                            )
                        } else if completion
                            && !charter_unverified_groups.is_empty()
                            && matches!(
                                call.function.arguments["outcome"]["status"].as_str(),
                                Some("completed" | "partial")
                            )
                        {
                            Some(VERIFICATION_NEEDED)
                        } else {
                            None
                        };
                        if let Some(problem) = problem {
                            history.push(Message::tool_result(
                                call.id,
                                call.function.name,
                                problem,
                            ));
                            continue;
                        }
                        if completion && call.function.arguments["outcome"].is_object() {
                            call.function.arguments["outcome"]["mutationAttempted"] =
                                json!(charter_mutated);
                        }
                        if !completion {
                            charter_tool_calls += 1;
                            if crate::autonomy_policy::Task::mutation(
                                &name,
                                &call.function.arguments,
                            ) {
                                let identity = format!(
                                    "{name}:{}",
                                    crate::authorization::canonical(&call.function.arguments)?.1
                                );
                                if !charter_mutations.insert(identity) {
                                    history.push(Message::tool_result(call.id, call.function.name, "Not executed: this exact mutation was already attempted for this action. Inspect remote state and report the outcome; do not replay it."));
                                    continue;
                                }
                                charter_mutated = true;
                                charter_unverified_groups.insert(
                                    name.split_once("__")
                                        .map_or("memory", |(group, _)| group)
                                        .to_owned(),
                                );
                            }
                        }
                    }
                    let tool_call = self
                        .handle
                        .metrics
                        .tool_calls
                        .fetch_add(1, Ordering::Relaxed)
                        + 1;
                    let group = self.execution_group(&name);
                    admission.start(&group, self.execution_concurrency(&name));
                    self.events
                        .tool(&id, &name, false, call.function.arguments.clone())
                        .await?;
                    let http = self.http.clone();
                    let headers = self.headers.clone();
                    let url = format!(
                        "{}/runtime/{}",
                        self.tools_url,
                        if preparation.is_some() {
                            "v1/tools/call"
                        } else {
                            "tools/call"
                        }
                    );
                    let events = self.events.clone();
                    let tool_preparation = preparation.clone();
                    let page_args = evidence.as_ref().and_then(|manager| {
                        manager.page_arguments(&name, &call.function.arguments)
                    });
                    let context_result = if name == crate::context_management::TOOL
                        && let Some(manager) = &mut evidence
                    {
                        Some(manager.invoke(&call.function.arguments, &mut history).await)
                    } else {
                        None
                    };
                    let mut context = json!({"version":1,"query":query,"available_tools":prepared.tools.iter().map(|t| &t.name).collect::<Vec<_>>(),"executor_state":executor_states.get(&group).cloned().unwrap_or_else(||json!({})),"autonomy_output":autonomy_output});
                    if name == BRIEFING_RENDERER
                        && standard_edition
                        && self.revision == 0
                        && !discovery.headlines.is_empty()
                    {
                        context["executor_state"]["feed_headlines"] = json!(discovery.headlines);
                    }
                    active.push(async move {
                        let started = Instant::now();
                        tracing::info!(event = "tool_call_started", tool_call, tool = label(&name));
                        let result = if let Some(result) = context_result {
                            Ok(result)
                        } else {
                            Self::tool_response(
                                http,
                                headers,
                                url,
                                events,
                                (
                                    &name,
                                    page_args.as_ref().unwrap_or(&call.function.arguments),
                                ),
                                tool_preparation,
                                context,
                            )
                            .await
                            .context(Phase("tool_request"))
                        };
                        (
                            call,
                            tool_call,
                            started.elapsed().as_millis() as u64,
                            result,
                        )
                    });
                }
                if active.is_empty() {
                    continue;
                }
                let (call, tool_call, elapsed_ms, outcome) = tokio::select! {
                    biased;
                    Some(command) = self.inbox.recv() => { self.accept(command).await?; continue; }
                    Some(result) = active.next() => result,
                    _ = self.events.sender.closed() => bail!("Client disconnected"),
                };
                // A discovery call succeeds only when the returned definitions can
                // join this run's catalog. Bind a rejected catalog to its call
                // before acknowledging success or changing the model route.
                let outcome = outcome.and_then(|mut outcome| {
                    if let Some(task) = &charter_task {
                        task.scope_tools(&mut outcome.tools);
                        if task.kind == "automation"
                            && call.function.name.ends_with("__connect")
                            && !outcome.is_error
                            && outcome.tools.is_empty()
                        {
                            outcome.is_error = true;
                            outcome.content = "No saved operation is available from this service. Report the missing capability.".into();
                        }
                    }
                    catalog
                        .add_discovered(&mut prepared.tools, std::mem::take(&mut outcome.tools))
                        .context(Phase("tool_discovery"))?;
                    Ok(outcome)
                });
                // One call's transport or decoding failure is that call's result,
                // not the run's: ending the run here would drop the sibling calls
                // still in flight (their remote effects unknown) and lose results
                // that completed but were not yet collected. Only a disconnected
                // client ends the run.
                let name = call.function.name.to_string();
                let mut outcome = match outcome {
                    Ok(outcome) => {
                        let approval_required =
                            outcome.terminal && outcome.terminal_reason == "mcp_approval_required";
                        crate::logging::outcome_event!(
                            outcome.is_error && !approval_required,
                            event = "tool_call_finished",
                            tool_call,
                            tool = label(&name),
                            elapsed_ms,
                            is_error = outcome.is_error,
                            terminal = outcome.terminal,
                            output_bytes = outcome.content.len(),
                            approval_required
                        );
                        outcome
                    }
                    Err(error) => {
                        let details = crate::logging::failure(&error);
                        let disconnected = error.root_cause().to_string() == "Client disconnected";
                        crate::logging::outcome_event!(
                            !disconnected,
                            event = "tool_call_failed",
                            tool_call,
                            tool = label(&name),
                            elapsed_ms,
                            phase = details.phase,
                            error_kind = details.kind,
                            http_status = details.status
                        );
                        if disconnected {
                            return Err(error);
                        }
                        // Transport failures name only their kind; the runtime's
                        // own fixed messages carry no private values.
                        let reason = if details.kind == "application" {
                            error.root_cause().to_string()
                        } else {
                            details.kind.to_owned()
                        };
                        ToolOutcome {
                            content: format!(
                                "Tool failed ({reason}). Check its arguments and service availability."
                            ),
                            is_error: true,
                            error_signature: reason,
                            ..Default::default()
                        }
                    }
                };
                if !outcome.is_error && !outcome.terminal {
                    requirement.succeeded(&name);
                    if charter_task.is_some()
                        && let Some((target, location)) =
                            crate::autonomy_policy::Task::backup_target(
                                &name,
                                &call.function.arguments,
                            )
                    {
                        charter_pending_backups.insert(location, target);
                    }
                    if charter_task.is_some()
                        && let Some(location) = crate::autonomy_policy::Task::backup_read(
                            &name,
                            &call.function.arguments,
                        )
                        && let Some(target) = charter_pending_backups.remove(&location)
                    {
                        charter_backups.insert(target);
                    }
                    if let Some(task) = &charter_task
                        && (name != "get_memory"
                            || crate::memory_tools::has_matches(&outcome.content))
                        && let Some(group) = task.verification_group_for(
                            &name,
                            &call.function.arguments,
                            charter_policies.as_ref(),
                        )
                    {
                        charter_unverified_groups.remove(&group);
                    }
                }
                let group = self.execution_group(&name);
                if config.is_some() {
                    // Scraping and verification have no run-scoped executor state.
                    // Never replace shared state with a concurrent call's snapshot.
                    // A call that failed before the tool service answered returns
                    // no state; keep the last state it reported. The service
                    // requires an object, so storing null would fail every later
                    // call of this tool in the run.
                    if !matches!(
                        group.as_str(),
                        "native:source_verifier" | "native:webscrape"
                    ) && outcome.executor_state.is_object()
                    {
                        executor_states.insert(group.clone(), outcome.executor_state.clone());
                    }
                }
                admission.finish(&group);
                if outcome.terminal
                    && !outcome.is_error
                    && outcome.terminal_reason == "validated_artifact"
                {
                    if name == BRIEFING_RENDERER {
                        tracing::info!(
                            event = "briefing_rendered",
                            stories = outcome.content.matches(" data-story ").count(),
                            feed_headlines =
                                outcome.content.matches(" data-feed-headline ").count(),
                        );
                    }
                    // Keep the page out of the report turn. Only release it
                    // to the worker alongside this run's accepted report.
                    if charter_report
                        && charter_task
                            .as_ref()
                            .is_some_and(|t| t.kind == "automation")
                        && matches!(name.as_str(), BRIEFING_RENDERER | SANDBOX_HTML)
                    {
                        document = crate::autonomy_output::take_document(&mut outcome.content);
                    }
                }
                // An approval marker terminates the frontend stream. Defer it until
                // every already-started call has returned its result.
                let visible =
                    if outcome.terminal && outcome.terminal_reason == "mcp_approval_required" {
                        "Waiting at the approval boundary.".to_owned()
                    } else {
                        outcome.content.clone()
                    };
                self.events
                    .tool(&call.id.to_string(), &name, true, Value::String(visible))
                    .await?;
                let approval_boundary =
                    outcome.terminal && outcome.terminal_reason == "mcp_approval_required";
                if outcome.terminal && terminal.is_none() {
                    terminal = Some((outcome.content.clone(), outcome.terminal_reason));
                }
                let repeated_errors = if outcome.is_error && prepared.repeated_error_limit > 0 {
                    // Canonicalize nested object keys while preserving array
                    // order. Keep only digests of arguments and diagnostics.
                    let error = if outcome.error_signature.is_empty() {
                        &outcome.content
                    } else {
                        &outcome.error_signature
                    };
                    let signature =
                        crate::harness::digest(&json!([name, call.function.arguments, error]));
                    let count = error_counts.entry(signature).or_default();
                    *count += 1;
                    *count
                } else {
                    0
                };
                if approval_boundary && terminal_result.is_none() {
                    terminal_result =
                        Some((history.len(), call.id.clone(), call.function.name.clone()));
                }
                // The loop guard disables only the tool that keeps failing the
                // same way. Started sibling calls finish and report, queued
                // calls of this tool are skipped, and the run continues with
                // its other tools; iteration and run deadlines still apply.
                let disable = prepared.repeated_error_limit > 0
                    && repeated_errors >= prepared.repeated_error_limit
                    && !guard_disabled.contains(&name);
                if disable {
                    validation_recovery.disable(&name);
                    guard_disabled.insert(name.clone());
                    tracing::warn!(
                        event = "tool_disabled",
                        tool = label(&name),
                        reason = "repeated_identical_failure",
                        failures = repeated_errors
                    );
                }
                if prepared.daily_summary && name == BRIEFING_RENDERER && !outcome.terminal {
                    let remaining = renderer_attempts_remaining(&outcome.content);
                    // Ordinary drafts can still choose text early. A wire repair
                    // stays renderer-only until validation succeeds or runs out.
                    if retry_renderer || (remaining.is_some() && !requirement.pending()) {
                        if !round_available
                            || disable
                            || !outcome.is_error
                            || remaining.unwrap_or(0) == 0
                        {
                            briefing_recovery = BriefingRecovery::SourcedText;
                            tracing::info!(
                                event = "briefing_text_fallback",
                                model_call,
                                reason = "renderer_result"
                            );
                        } else if retry_renderer {
                            briefing_recovery = BriefingRecovery::CorrectRenderer;
                            tracing::info!(
                                event = "briefing_renderer_retry",
                                model_call,
                                reason = "renderer_validation"
                            );
                        }
                    }
                }
                if standard_edition && self.revision == 0 && name == crate::briefing::MATCHUPS {
                    matchups.record(&call.function.arguments);
                }
                if interactive_briefing && !outcome.is_error && !outcome.terminal {
                    if outcome.loaded_skills.iter().any(|s| s == "daily-summary") {
                        edition_day = crate::briefing::edition_day(&outcome.content);
                    }
                    if standard_edition
                        && self.revision == 0
                        && edition_day.is_some()
                        && name == crate::briefing::FEED
                        && call.function.arguments["mode"] == "discover"
                        && config.is_some_and(|cfg| {
                            cfg.raw["functions"][name.as_str()]["_type"] == "rss_feed"
                        })
                    {
                        discovery.record_feeds(&outcome.content, chrono::Utc::now(), |url| {
                            let citation =
                                format!("data-source-url=\"{}\"", url.replace('&', "&amp;"));
                            prepared.messages.iter().any(|m| {
                                m.role == "assistant"
                                    && m.content.contains("data-daybook-version=")
                                    && m.content.contains(&citation)
                            })
                        });
                        tracing::info!(
                            event = "briefing_feed_candidates",
                            count = discovery.headlines.len()
                        );
                    }
                    if name == "nws_weather_tool" && weather_backup.is_none() {
                        weather_backup = crate::briefing::forecast(&outcome.content);
                    }
                    if name == "webscrape_tool"
                        && standard_edition
                        && self.revision == 0
                        && let Some(manager) = evidence.as_ref()
                        && let Some(day) = edition_day
                        && let Some(url) = call.function.arguments["url"].as_str()
                    {
                        manager.briefing_page(&mut outcome.content, url, day).await;
                    }
                }
                if !outcome.is_error && !outcome.terminal && outcome.loaded_skills.is_empty() {
                    if interactive_auto || interactive_briefing {
                        crate::output::deduplicate_mcp(&name, &mut outcome.content);
                    }
                    successful_receipts.insert(history.len(), outcome.content.len());
                    if let Some(manager) = &mut evidence {
                        manager.register(
                            history.len(),
                            &name,
                            &call.function.arguments,
                            &outcome.content,
                        );
                    }
                }
                if search_revision != self.revision {
                    searches.clear();
                    search_revision = self.revision;
                }
                let is_source_search = group == "native:perplexity_search"
                    || worker.is_some_and(|w| w.searches.contains(&name))
                    || preparation
                        .as_ref()
                        .and_then(|p| p.mcp.as_ref())
                        .is_some_and(|mcp| mcp.is_source_search(&name));
                let search_guidance = if !outcome.is_error && !outcome.terminal && is_source_search
                {
                    searches
                        .entry(name.clone())
                        .or_default()
                        .guidance(&outcome.content, name.ends_with("__search_code"))
                } else {
                    None
                };
                history.push(Message::tool_result(
                    call.id,
                    call.function.name,
                    if disable {
                        json!({"status":"error", "content":outcome.content,
                            "guidance":REPEATED_FAILURE_GUIDANCE})
                        .to_string()
                    } else if outcome.is_error {
                        json!({"status":"error", "content":outcome.content}).to_string()
                    } else if let Some(guidance) = search_guidance {
                        format!("{}\n\n{}", outcome.content, guidance)
                    } else {
                        outcome.content
                    },
                ));
            }
            if let Some((content, reason)) = terminal {
                if autonomy_output
                    && reason != "autonomy_output"
                    && reason != "mcp_approval_required"
                {
                    requirement = crate::tool_contracts::Requirement::Named(
                        crate::autonomy_output::TOOL.into(),
                    );
                    completion_limit.get_or_insert(iterations + COMPLETION_ROUNDS);
                    Self::attach_guidance(&mut history, crate::autonomy_output::GUIDANCE);
                    continue;
                }
                self.drain().await?;
                if !self.pending.is_empty() || !self.finish_if_idle().await? {
                    // The user's direction wins over the approval boundary. The
                    // gated call never ran and its approval is never requested, so
                    // its marker must not stay in the transcript as a result the
                    // model can quote.
                    if let Some((index, id, name)) = terminal_result.take() {
                        history[index] = Message::tool_result(
                            id,
                            name,
                            "Not executed: this call needs the user's approval, and the run was redirected before approval could be requested.",
                        );
                    }
                    continue;
                }
                if reason == "mcp_approval_required" {
                    tracing::info!(event = "approval_required");
                    self.events
                        .event("mcp_approval_required", json!({"marker":content}))
                        .await?;
                }
                if reason == "autonomy_output"
                    && let Some(content) = document.take()
                {
                    self.events
                        .event("autonomy_document", json!({"content":content}))
                        .await?;
                }
                response_text.begin_block();
                response_text.delta(&self.events, &content).await?;
                self.events.usage(self.handle.metrics.snapshot()).await?;
                self.events
                    .finish(if reason == "mcp_approval_required" {
                        "mcp_approval_required"
                    } else {
                        "stop"
                    })
                    .await?;
                return Ok(());
            }
            // A final read or a first schema rejection can use the last
            // research round. Preserve its receipt for one text-only answer.
            if interactive_briefing
                && !round_available
                && self.revision == 0
                && !successful_receipts.is_empty()
                && briefing_recovery == BriefingRecovery::None
            {
                briefing_recovery = BriefingRecovery::RoundsExhausted;
                tracing::info!(
                    event = "briefing_text_fallback",
                    model_call,
                    reason = "iteration_limit"
                );
            }
        }
        if rejected_reports > 0 {
            return Err(crate::autonomy_output::InvalidReport {
                mutation_attempted: charter_mutated,
                summary_only: summary_repair.is_some(),
                submissions: rejected_reports,
            }
            .into());
        }
        bail!("Agent iteration limit reached")
    }

    fn execution_group(&self, name: &str) -> String {
        if let Some(config) = self
            .preparation
            .as_ref()
            .map(|p| &p.config)
            .or_else(|| crate::worker::current().map(|w| &w.config))
            && let Some(kind) = config.raw["functions"][name]["_type"].as_str()
        {
            return format!("native:{kind}");
        }
        name.split("__").next().unwrap_or_default().to_owned()
    }

    pub(crate) fn execution_concurrency(&self, name: &str) -> usize {
        if let Some(worker) = crate::worker::current() {
            return worker.limits.get(name).copied().unwrap_or(1);
        }
        self.preparation.as_ref().map_or(1, |preparation| {
            match &preparation.mcp {
                // Only the native MCP client holds a session per overlapping
                // read; the retained Python client stays serial.
                Some(mcp) if mcp.owns(name) => mcp.concurrency(name),
                _ => preparation.config.tool_concurrency(name),
            }
        })
    }

    pub(crate) async fn tool_response(
        http: reqwest::Client,
        headers: HeaderMap,
        url: String,
        events: Events,
        invocation: (&str, &Value),
        preparation: Option<std::sync::Arc<crate::preparation::Preparation>>,
        context: Value,
    ) -> Result<ToolOutcome> {
        let (name, arguments) = invocation;
        if name == crate::autonomy_output::TOOL && context["autonomy_output"] == true {
            return Ok(ToolOutcome {
                content: arguments.to_string(),
                terminal: true,
                terminal_reason: "autonomy_output".into(),
                ..Default::default()
            });
        }
        if let Some(worker) = crate::worker::current() {
            return worker.tool(name, arguments, context).await;
        }
        if let Some(preparation) = &preparation
            && (preparation.document_tools.contains_key(name)
                || preparation.domain_tools.contains_key(name)
                || preparation.search_tools.contains_key(name)
                || preparation.skill_tools.contains_key(name)
                || preparation.sandbox_tools.contains_key(name)
                || preparation.exploration_tools.contains_key(name)
                || preparation.weather_tools.contains_key(name)
                || preparation.docs_tools.contains_key(name))
        {
            let call = async {
                if let Some(tool) = preparation.skill_tools.get(name) {
                    return tool.call(arguments).await.map(|(text, loaded)| {
                        (crate::document_json::Text::from(text), loaded, None)
                    });
                }
                if let Some(tool) = preparation.sandbox_tools.get(name) {
                    return tool
                        .call(arguments, &headers)
                        .await
                        .map(|receipt| (receipt.text, vec![], receipt.failure));
                }
                let result = if let Some(tool) = preparation.document_tools.get(name) {
                    tool.call(arguments, &headers).await
                } else if let Some(tool) = preparation.exploration_tools.get(name) {
                    tool.call(arguments, &headers).await
                } else if let Some(tool) = preparation.weather_tools.get(name) {
                    tool.call(arguments).await
                } else if let Some(tool) = preparation.search_tools.get(name) {
                    tool.call(arguments)
                        .await
                        .map(crate::document_json::Text::from)
                } else if let Some(tool) = preparation.docs_tools.get(name) {
                    let limit = preparation
                        .outputs
                        .settings
                        .max_original
                        .saturating_mul(6)
                        .saturating_add(8 * 1024 * 1024);
                    tool.call(arguments, limit)
                        .await
                        .map(crate::document_json::Text::from)
                } else {
                    preparation.domain_tools[name]
                        .search(arguments)
                        .await
                        .map(crate::document_json::Text::from)
                };
                result.map(|text| (text, vec![], None))
            };
            tokio::pin!(call);
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            heartbeat.tick().await;
            let result = loop {
                tokio::select! {
                    result = &mut call => break result,
                    _ = heartbeat.tick() => events.raw(": tool active\n\n".into()).await?,
                }
            };
            let (content, is_error, loaded_skills, error_signature) = match result {
                Ok((text, loaded, failure)) => {
                    // An accepted write is already recorded. Report invalid
                    // text as a tool decode error without replaying the write.
                    let content = text.into_utf8()?;
                    let failed = failure.is_some()
                        || content.starts_with("Error:")
                        || preparation.docs_tools.contains_key(name)
                            && crate::nvidia_docs::is_error(&content);
                    (content, failed, loaded, failure.unwrap_or_default())
                }
                Err(error) => (
                    crate::document_tools::error_content(&error),
                    true,
                    vec![],
                    String::new(),
                ),
            };
            let content = preparation
                .outputs
                .optimize(
                    crate::preparation::header(&headers, "x-user-id"),
                    name,
                    context["query"].as_str().unwrap_or(""),
                    &crate::output::redact_approval_markers(&content),
                )
                .await;
            let outcome = ToolOutcome {
                content,
                is_error,
                error_signature,
                loaded_skills,
                ..Default::default()
            };
            if legacy_tool_event_size(&json!({"event":"result","data":outcome})) > 8 * 1024 * 1024 {
                bail!("Tool event exceeds size limit");
            }
            return Ok(outcome);
        }
        if let Some(preparation) = &preparation
            && preparation.config.raw["functions"][name]["_type"] == "tool_output_retriever"
        {
            // Retain executor validation, marker redaction and output policy.
            if let Some(error) = crate::output_retriever::input_error(arguments) {
                return Ok(ToolOutcome {
                    content: error.into(),
                    is_error: true,
                    ..Default::default()
                });
            }
            let content = crate::output_retriever::retrieve(
                &preparation.output_readers[name],
                &preparation.config.raw["functions"][name],
                crate::preparation::header(&headers, "x-user-id"),
                arguments,
            )
            .await?;
            let is_error = serde_json::from_str::<Value>(&content)
                .is_ok_and(|v| crate::config::truthy(&v["error"]));
            let content = preparation
                .outputs
                .optimize(
                    crate::preparation::header(&headers, "x-user-id"),
                    name,
                    context["query"].as_str().unwrap_or(""),
                    &crate::output::redact_approval_markers(&content),
                )
                .await;
            return Ok(ToolOutcome {
                content,
                is_error,
                ..Default::default()
            });
        }
        if let Some(preparation) = &preparation
            && crate::memory_tools::owns(
                preparation.config.raw["functions"][name]["_type"]
                    .as_str()
                    .unwrap_or(""),
            )
        {
            let call = preparation.memory_tools.call(
                &preparation.config.raw["functions"][name],
                arguments,
                &headers,
            );
            tokio::pin!(call);
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            heartbeat.tick().await;
            let content = loop {
                tokio::select! {
                    content = &mut call => break content,
                    _ = heartbeat.tick() => events.raw(": tool active\n\n".into()).await?,
                }
            };
            let is_error = crate::memory_tools::is_error(&content);
            let content = preparation
                .outputs
                .optimize(
                    crate::preparation::header(&headers, "x-user-id"),
                    name,
                    context["query"].as_str().unwrap_or(""),
                    &crate::output::redact_approval_markers(&content),
                )
                .await;
            let outcome = ToolOutcome {
                content,
                is_error,
                ..Default::default()
            };
            if legacy_tool_event_size(&json!({"event":"result","data":outcome})) > 8 * 1024 * 1024 {
                bail!("Tool event exceeds size limit");
            }
            return Ok(outcome);
        }
        if let Some(preparation) = &preparation
            && let Some(mcp) = &preparation.mcp
            && mcp.owns(name)
        {
            let user = crate::preparation::header(&headers, "x-user-id");
            let token = crate::preparation::header(&headers, "x-daedalus-approval-token");
            let emit = crate::oauth::Emitter::Chat(
                events.clone(),
                crate::authorization::ApprovalScope::from_headers(&headers, ""),
            );
            let background = crate::preparation::header(&headers, "x-daedalus-execution-scope")
                .eq_ignore_ascii_case("autonomy");
            let call = mcp.call(name, arguments, user, token, &emit, background);
            tokio::pin!(call);
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            heartbeat.tick().await;
            let mut outcome = loop {
                tokio::select! {
                    outcome = &mut call => break outcome,
                    _ = heartbeat.tick() => events.raw(": tool active\n\n".into()).await?,
                }
            };
            if !outcome.terminal {
                outcome.content = preparation
                    .outputs
                    .optimize(
                        user,
                        name,
                        context["query"].as_str().unwrap_or(""),
                        &outcome.content,
                    )
                    .await;
            }
            if legacy_tool_event_size(&json!({"event":"result","data":outcome})) > 8 * 1024 * 1024 {
                bail!("Tool event exceeds size limit");
            }
            return Ok(outcome);
        }
        if let Some(preparation) = &preparation
            && preparation.config.raw["functions"][name]["_type"] == "current_datetime"
        {
            if !arguments.is_object() {
                bail!("Tool arguments must be an object");
            }
            if arguments.as_object().is_some_and(|a| !a.is_empty()) {
                // Match Pydantic's safe error envelope and Python json.dumps,
                // including spaces and ASCII escaping of untrusted field names.
                let errors: Vec<_> = arguments.as_object().unwrap().keys().map(|key| {
                    let key: String = serde_json::to_string(key).unwrap().chars().map(|c| {
                        if c.is_ascii() { c.to_string() } else {
                            c.encode_utf16(&mut [0; 2]).iter().map(|u| format!("\\u{u:04x}")).collect()
                        }
                    }).collect();
                    format!("{{\"type\": \"extra_forbidden\", \"loc\": [{key}], \"msg\": \"Extra inputs are not permitted\"}}")
                }).collect();
                return Ok(ToolOutcome {
                    content: format!("[{}]", errors.join(", ")),
                    is_error: true,
                    ..Default::default()
                });
            }
            let configured = preparation.config.raw["functions"][name]["timezone"]
                .as_str()
                .unwrap_or("UTC");
            let trusted = crate::preparation::header(&headers, "x-timezone");
            let timezone = if trusted.is_empty() {
                configured
            } else {
                trusted
            };
            return Ok(match timezone.parse::<chrono_tz::Tz>() {
                Ok(tz) => ToolOutcome { content:chrono::Utc::now().with_timezone(&tz).to_rfc3339_opts(chrono::SecondsFormat::Micros,false), ..Default::default() },
                Err(_) => ToolOutcome { content:"Tool failed (ZoneInfoNotFoundError). Check its arguments and service availability.".into(),is_error:true,..Default::default() }
            });
        }
        let mut request = json!({"name":name,"arguments":arguments});
        if preparation.is_some() {
            // Only the versioned Python CallContext crosses this boundary.
            // Rust-only routing flags (such as autonomy_output) are rejected
            // by the leaf service's strict request schema, even when false.
            request["context"] = json!({
                "version": context["version"],
                "query": context["query"],
                "available_tools": context["available_tools"],
                "executor_state": context["executor_state"],
            });
        }
        let user = crate::preparation::header(&headers, "x-user-id").to_string();
        // The tool service writes a heartbeat line every 15 s while a call
        // runs, so a longer silence means the peer or its socket died without
        // closing. Without this bound a hung call would hold the run until
        // the whole-run deadline.
        let idle = Duration::from_secs_f64(
            preparation
                .as_ref()
                .and_then(|p| {
                    p.config
                        .variable("DAEDALUS_TOOL_STREAM_IDLE_SECONDS", "60")
                        .trim()
                        .parse::<f64>()
                        .ok()
                })
                .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
                .unwrap_or(60.0),
        );
        let response =
            tokio::time::timeout(idle, http.post(url).headers(headers).json(&request).send())
                .await
                .map_err(|_| anyhow!("Tool service did not accept the call in time"))??
                .error_for_status()?;
        let mut stream = response.bytes_stream();
        let mut buffer = Vec::new();
        // The legacy executor compacted before transport. Version 1 transports
        // raw content to its Rust owner; allow the configured compaction input
        // (up to six JSON-escaped bytes per character) plus the legacy envelope.
        let event_limit = preparation.as_ref().map_or(8 * 1024 * 1024, |p| {
            p.outputs
                .settings
                .max_original
                .saturating_mul(6)
                .saturating_add(8 * 1024 * 1024)
        });
        loop {
            let chunk = match tokio::time::timeout(idle, stream.next()).await {
                Ok(Some(chunk)) => chunk?,
                Ok(None) => break,
                Err(_) => bail!("Tool stream stalled"),
            };
            buffer.extend_from_slice(&chunk);
            if buffer.len() > event_limit {
                bail!("Tool event exceeds size limit");
            }
            while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = buffer.drain(..=end).collect();
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let event: Value = serde_json::from_slice(&line)?;
                match event["event"].as_str() {
                    Some("result") => {
                        let mut outcome: ToolOutcome =
                            serde_json::from_value(event["data"].clone())
                                .context("Invalid tool result")?;
                        if let Some(preparation) = &preparation
                            && !outcome.terminal
                        {
                            outcome.content = preparation
                                .outputs
                                .optimize(
                                    &user,
                                    if preparation.config.raw["functions"][name]["_type"]
                                        == "webscrape"
                                    {
                                        "webscrape_tool"
                                    } else {
                                        name
                                    },
                                    context["query"].as_str().unwrap_or(""),
                                    &outcome.content,
                                )
                                .await;
                        }
                        if preparation.is_some() {
                            // Only the internal raw buffer grew. Preserve the
                            // legacy envelope limit after Rust compaction,
                            // excluding the new private executor context.
                            let mut legacy = event;
                            let data = legacy["data"]
                                .as_object_mut()
                                .context("Invalid tool result")?;
                            data.remove("executor_state");
                            data.remove("loaded_skills");
                            data.insert("content".into(), json!(outcome.content));
                            if legacy_tool_event_size(&legacy) > 8 * 1024 * 1024 {
                                bail!("Tool event exceeds size limit");
                            }
                        }
                        return Ok(outcome);
                    }
                    Some("oauth_required") => {
                        tracing::info!(event = "oauth_required");
                        events
                            .event("oauth_required", event["data"].clone())
                            .await?
                    }
                    Some("heartbeat") => events.raw(": tool active\n\n".into()).await?,
                    _ => bail!("Unknown tool-service event"),
                }
            }
        }
        bail!("Tool stream ended without a result")
    }
}

#[cfg(test)]
mod tests {
    //! A scripted Responses peer drives the real loop, preparation and native
    //! clock. Assertions inspect what the next model request actually carried.
    use super::*;
    use axum::{Json, Router, extract::State, response::IntoResponse, routing::post};
    use std::sync::{Arc, Mutex as StdMutex};

    /// Runs one batch of (group, limit) calls through the admission rule and
    /// returns the indices that started before each completion, in order.
    fn admit(batch: &[(&str, usize)]) -> Vec<Vec<usize>> {
        let mut admission = Admission::default();
        let mut queued: VecDeque<usize> = (0..batch.len()).collect();
        let mut running = VecDeque::new();
        let mut waves = Vec::new();
        while !queued.is_empty() || !running.is_empty() {
            let mut wave = Vec::new();
            while let Some(position) = admission.next(
                queued
                    .iter()
                    .map(|&index| (batch[index].0, batch[index].1, false)),
            ) {
                let index = queued.remove(position).unwrap();
                admission.start(batch[index].0, batch[index].1);
                running.push_back(index);
                wave.push(index);
            }
            waves.push(wave);
            let finished = running.pop_front().expect("a call is running");
            admission.finish(batch[finished].0);
        }
        waves.retain(|wave| !wave.is_empty());
        waves
    }

    #[test]
    fn admission_keeps_groups_ordered_and_exclusive_calls_alone() {
        // Uniform limits behave as before: one at a time per group, and
        // groups never wait for each other.
        assert_eq!(
            admit(&[("a", 1), ("a", 1), ("b", 1)]),
            [vec![0, 2], vec![1]]
        );
        assert_eq!(
            admit(&[("s", 2), ("s", 2), ("s", 2)]),
            [vec![0, 1], vec![2]]
        );
        // Reads overlap up to their limit; the write waits for every earlier
        // read, runs alone, and no later read starts ahead of it.
        assert_eq!(
            admit(&[("m", 4), ("m", 4), ("m", 1), ("m", 4), ("m", 4)]),
            [vec![0, 1], vec![2], vec![3, 4]]
        );
        // A read never joins a running exclusive call of its group.
        assert_eq!(
            admit(&[("m", 1), ("m", 4), ("m", 4)]),
            [vec![0], vec![1, 2]]
        );
        // The limit bounds overlap, and another group is unaffected.
        assert_eq!(
            admit(&[("m", 2), ("m", 2), ("m", 2), ("n", 1)]),
            [vec![0, 1, 3], vec![2]]
        );
    }

    #[test]
    fn admission_answers_unexecuted_calls_without_waiting() {
        let mut admission = Admission::default();
        admission.start("m", 1);
        // A redirected or disabled call is answered, not executed.
        assert_eq!(
            admission.next([("m", 1, false), ("m", 1, true)].into_iter()),
            Some(1)
        );
        assert_eq!(admission.next([("m", 4, false)].into_iter()), None);
        admission.finish("m");
        assert_eq!(admission.next([("m", 4, false)].into_iter()), Some(0));
    }

    #[derive(Default)]
    struct Model {
        scripts: StdMutex<VecDeque<Option<Vec<Value>>>>,
        headers: StdMutex<Vec<HeaderMap>>,
        requests: StdMutex<Vec<Value>>,
        tool_calls: StdMutex<Vec<Value>>,
    }

    /// A scripted tool service. The call's `query` argument selects the
    /// reply: `fail` answers 500, `stall` writes one heartbeat line and then
    /// never finishes, anything else returns a result naming the query.
    async fn tool_call(
        State(model): State<Arc<Model>>,
        Json(body): Json<Value>,
    ) -> axum::response::Response {
        model.tool_calls.lock().unwrap().push(body.clone());
        if let Some(context) = body.get("context") {
            let allowed = ["version", "query", "available_tools", "executor_state"];
            // Mirrors the Python CallContext: exact fields, object state.
            if context.as_object().is_none_or(|fields| {
                fields.len() != allowed.len()
                    || fields.keys().any(|key| !allowed.contains(&key.as_str()))
            }) || !context["executor_state"].is_object()
            {
                return (
                    http::StatusCode::UNPROCESSABLE_ENTITY,
                    "Invalid call context",
                )
                    .into_response();
            }
        }
        let query = body["arguments"]["query"].as_str().unwrap_or("").to_owned();
        if query == "fail" {
            return (
                http::StatusCode::INTERNAL_SERVER_ERROR,
                "tool service failed",
            )
                .into_response();
        }
        if query == "stall" {
            let (sender, receiver) = mpsc::channel::<Result<String, std::convert::Infallible>>(4);
            tokio::spawn(async move {
                if sender
                    .send(Ok("{\"event\":\"heartbeat\",\"data\":{}}\n".into()))
                    .await
                    .is_ok()
                {
                    // Hold the stream open without another byte.
                    std::future::pending::<()>().await;
                }
            });
            return (
                [(http::header::CONTENT_TYPE, "application/x-ndjson")],
                axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(
                    receiver,
                )),
            )
                .into_response();
        }
        // Like the Python service, report the state for the next call.
        let content = match query.as_str() {
            "find confirmation" => "Matching thread: thread-42".to_owned(),
            "thread-42" => "Entry confirmation: bib 317".to_owned(),
            _ => format!("result for {query}"),
        };
        let mut result = json!({"event":"result","data":{"content":content,
            "executor_state":{"last_query":query}}});
        if query == "fixture skill" {
            result["data"]["loaded_skills"] = json!(["daily-summary"]);
            result["data"]["content"] = json!(
                json!({"source":"daily_summary_runtime_clock","local":"2026-12-17T09:00:00-05:00"})
                    .to_string()
            );
        }
        if query == "fixture weather" {
            result["data"]["content"]=json!(json!({"forecast":{"status":"ok","freshness":"current","source_url":"https://api.weather.gov/gridpoints/ABC/1,2/forecast",
                "periods":[{"name":"Today","temperature":36,"temperatureUnit":"F","shortForecast":"Snow"}]}}).to_string());
        }
        if matches!(query.as_str(), "invalid catalog" | "conflicting catalog") {
            let bad = if query == "invalid catalog" {
                json!({"name":"broken","description":"Broken schema.","parameters":{"type":7}})
            } else {
                json!({"name":"lookup_tool","description":"Conflicting definition.","parameters":{}})
            };
            result["data"]["tools"] = json!([
                {"name":"new_tool","description":"New tool.","parameters":{"type":"object"}},
                bad
            ]);
            result["data"]["content"] = json!("Discovered fixture tools.");
        }
        if body["arguments"]["edition"]["title"] == "Saved newspaper" {
            result["data"]["terminal"] = json!(true);
            result["data"]["terminal_reason"] = json!("validated_artifact");
            result["data"]["content"] = json!(format!(
                "```html\n<!doctype html><html><body>Only in the document{}</body></html>\n```",
                "a".repeat(24_000)
            ));
        }
        if query == "artifact" {
            // A validated artifact ends the round like the Python service's
            // terminal renderer result.
            result["data"]["terminal"] = json!(true);
            result["data"]["terminal_reason"] = json!("validated_artifact");
        }
        (
            [(http::header::CONTENT_TYPE, "application/x-ndjson")],
            format!("{result}\n"),
        )
            .into_response()
    }

    async fn respond(
        State(model): State<Arc<Model>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> axum::response::Response {
        model.headers.lock().unwrap().push(headers);
        model.requests.lock().unwrap().push(body);
        let script = model.scripts.lock().unwrap().pop_front();
        // `None` holds the response open until the client gives up.
        let Some(Some(events)) = script else {
            return std::future::pending().await;
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_static("text/event-stream"),
        );
        if let Some(target) = events
            .first()
            .and_then(|event| event["__selected_target"].as_str())
        {
            headers.insert("x-model-router-selected-model", target.parse().unwrap());
        }
        // `__pause_ms` delays the next event; `__stall` keeps the body open.
        if events
            .iter()
            .any(|event| event.get("__pause_ms").is_some() || event.get("__stall").is_some())
        {
            let (sender, receiver) = mpsc::channel::<Result<String, std::convert::Infallible>>(64);
            tokio::spawn(async move {
                for event in events {
                    if let Some(pause) = event["__pause_ms"].as_u64() {
                        tokio::time::sleep(Duration::from_millis(pause)).await;
                    } else if event["__stall"] == true {
                        std::future::pending::<()>().await;
                    } else if sender.send(Ok(format!("data: {event}\n\n"))).await.is_err() {
                        return;
                    }
                }
            });
            return (
                headers,
                axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(
                    receiver,
                )),
            )
                .into_response();
        }
        let body: String = events
            .iter()
            .map(|event| format!("data: {event}\n\n"))
            .collect();
        (headers, body).into_response()
    }

    async fn catalogue() -> Json<Value> {
        Json(json!({
            "sandbox_html_response_tool":[{"name":"sandbox_html_response_tool",
                "description":"Deliver a standalone page.",
                "parameters":{"type":"object","required":["file_path"],"additionalProperties":false,
                    "properties":{"file_path":{"type":"string"}}}}],
            "briefing_renderer_tool":[{"name":"briefing_renderer_tool",
                "description":"Render the briefing edition.",
                "parameters":{"type":"object","required":["edition"],"additionalProperties":false,
                    "properties":{"edition":{"type":"object"}}}}],
            "curated_feed_search_tool":[{"name":"curated_feed_search_tool","description":"Discover.",
                "parameters":{"type":"object","required":["queries","mode"]}}],
            "perplexity_search_tool":[{"name":"perplexity_search_tool","description":"Search.",
                "parameters":{"type":"object","required":["query"]}}],
            "source_verifier_tool":[{"name":"source_verifier_tool","description":"Plan.",
                "parameters":{"type":"object","required":["research_question","operation"]}}],
            "nws_weather_tool":[{"name":"nws_weather_tool","description":"Weather.",
                "parameters":{"type":"object","required":["query"]}}],
            "lookup_tool":[{"name":"lookup_tool",
                "description":"Look up a query.",
                "parameters":{"type":"object","required":["query"],"additionalProperties":false,
                    "properties":{"query":{"type":"string"},"filter":{"type":"object"}}}}]
        }))
    }

    fn call(id: &str, name: &str, arguments: &str) -> Value {
        json!({"type":"function_call","id":format!("fc_{id}"),"call_id":id,"name":name,
            "arguments":arguments,"status":"completed"})
    }

    fn text(content: &str) -> Value {
        json!({"type":"message","id":"msg_fixture","status":"completed","role":"assistant",
            "content":[{"type":"output_text","text":content,"annotations":[]}]})
    }

    /// One complete Responses stream: every item is announced, streamed and
    /// finished before the response completes.
    fn completed(items: Vec<Value>) -> Option<Vec<Value>> {
        let mut events = vec![
            json!({"type":"response.created","response":{"id":"resp_fixture",
            "object":"response","created_at":1,"status":"in_progress","model":"fixture","output":[]}}),
        ];
        for (index, item) in items.iter().enumerate() {
            let mut added = item.clone();
            added["status"] = json!("in_progress");
            let delta = if item["type"] == "message" {
                added["content"] = json!([]);
                json!({"type":"response.output_text.delta","output_index":index,"content_index":0,
                    "item_id":item["id"],"delta":item["content"][0]["text"]})
            } else {
                added["arguments"] = json!("");
                json!({"type":"response.function_call_arguments.delta","output_index":index,
                    "item_id":item["id"],"delta":item["arguments"]})
            };
            events.push(
                json!({"type":"response.output_item.added","output_index":index,"item":added}),
            );
            events.push(delta);
            events
                .push(json!({"type":"response.output_item.done","output_index":index,"item":item}));
        }
        events.push(
            json!({"type":"response.completed","response":{"id":"resp_fixture",
            "object":"response","created_at":1,"status":"completed","error":null,
            "incomplete_details":null,"instructions":null,"max_output_tokens":null,
            "model":"fixture","output":items,"tools":[],"usage":{"input_tokens":1,
            "output_tokens":1,"total_tokens":2,"input_tokens_details":{"cached_tokens":0},
            "output_tokens_details":{"reasoning_tokens":0}}}}),
        );
        Some(events)
    }

    /// A healthy answer streamed as timed fragments; optionally the stream
    /// then goes silent before its terminal events.
    fn paced(parts: &[&str], pause_ms: u64, stall: bool) -> Option<Vec<Value>> {
        let events = completed(vec![text(&parts.concat())]).unwrap();
        let mut paced = events[..2].to_vec();
        for part in parts {
            paced.push(json!({ "__pause_ms": pause_ms }));
            paced.push(json!({"type":"response.output_text.delta","output_index":0,
                "content_index":0,"item_id":"msg_fixture","delta":part}));
        }
        if stall {
            paced.push(json!({"__stall":true}));
        }
        paced.extend_from_slice(&events[3..]);
        Some(paced)
    }

    struct Outcome {
        headers: Vec<HeaderMap>,
        requests: Vec<Value>,
        tool_calls: Vec<Value>,
        stream: String,
        result: Result<()>,
    }

    async fn run(
        functions: Value,
        workflow: Value,
        query: &str,
        scripts: Vec<Option<Vec<Value>>>,
    ) -> Outcome {
        run_with_retries(functions, workflow, query, scripts, 0).await
    }

    async fn run_with_retries(
        functions: Value,
        workflow: Value,
        query: &str,
        scripts: Vec<Option<Vec<Value>>>,
        max_retries: usize,
    ) -> Outcome {
        run_scripted(
            functions,
            workflow,
            query,
            scripts,
            json!({ "max_retries": max_retries }),
            None,
            json!({}),
        )
        .await
    }

    /// `steer` submits one instruction once the peer has received that many
    /// model requests.
    async fn run_scripted(
        functions: Value,
        workflow: Value,
        query: &str,
        scripts: Vec<Option<Vec<Value>>>,
        model_settings: Value,
        steer: Option<(usize, &'static str)>,
        request_fields: Value,
    ) -> Outcome {
        let model = Arc::new(Model::default());
        model.scripts.lock().unwrap().extend(scripts);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/v1/responses", post(respond))
            .route(
                "/runtime/v1/autonomy/validate",
                post(|| async { Json(json!({"problem":""})) }),
            )
            .route("/runtime/v1/catalog", post(catalogue))
            .route("/runtime/v1/tools/call", post(tool_call))
            .with_state(model.clone());
        let peer = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut raw = json!({
            "llms":{"main":{"base_url":format!("{base}/v1"),"api_key":"synthetic",
                "model_name":"fixture","api_type":"responses","max_retries":0}},
            "functions":functions,
            "workflow":{"_type":"daedalus_rust_agent","llm_name":"main"}
        });
        crate::config::merge(&mut raw["workflow"], workflow);
        crate::config::merge(&mut raw["llms"]["main"], model_settings);
        let config = crate::config::Config::new(
            raw,
            [
                ("DAEDALUS_MEMORY_MODE".into(), "disabled".into()),
                ("REDIS_URL".into(), "redis://127.0.0.1:1".into()),
                // Keep a stalled scripted tool stream from waiting a minute.
                ("DAEDALUS_TOOL_STREAM_IDLE_SECONDS".into(), "1".into()),
            ]
            .into(),
        )
        .unwrap();
        let http = reqwest::Client::new();
        let preparation = crate::preparation::Preparation::new(config).unwrap();
        let (commands, inbox) = mpsc::channel(8);
        let (sender, mut receiver) = mpsc::channel::<bytes::Bytes>(128);
        let collector = tokio::spawn(async move {
            let mut stream = String::new();
            while let Some(bytes) = receiver.recv().await {
                stream.push_str(&String::from_utf8_lossy(&bytes));
            }
            stream
        });
        let mut headers = HeaderMap::new();
        headers.insert("x-user-id", "synthetic-user".parse().unwrap());
        let handle = Arc::new(RunHandle {
            telemetry: tokio::sync::Mutex::new(None),
            user: "synthetic-user".into(),
            conversation: "synthetic-conversation".into(),
            autonomy: request_fields.get("autonomy_output_schema").is_some(),
            sender: commands,
            commands: tokio::sync::Mutex::new(HashMap::new()),
            finished: std::sync::atomic::AtomicBool::new(false),
            cancellation: tokio::sync::watch::channel(false).0,
            metrics: crate::control::Metrics::default(),
        });
        let steering = steer.map(|(after, instruction)| {
            let handle = handle.clone();
            let model = model.clone();
            tokio::spawn(async move {
                while model.requests.lock().unwrap().len() < after {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                let steering = crate::control::Command::Steer {
                    command_id: uuid::Uuid::new_v4(),
                    instruction: instruction.into(),
                };
                assert_eq!(handle.submit("synthetic-user", steering).await, Ok(true));
            })
        });
        let agent = Agent {
            http,
            tools_url: base,
            headers,
            events: Events {
                run_id: "synthetic-run".into(),
                sender,
            },
            inbox,
            handle,
            pending: Vec::new(),
            revision: 0,
            preparation: Some(preparation),
        };
        let mut body = json!({"messages":[{"role":"user","content":query}],"stream":true});
        crate::config::merge(&mut body, request_fields);
        let result = tokio::time::timeout(Duration::from_secs(20), agent.run(body))
            .await
            .expect("agent run must finish within the test deadline");
        if let Some(mut steering) = steering {
            let result = tokio::time::timeout(Duration::from_secs(1), &mut steering).await;
            steering.abort();
            result
                .expect("the scripted steering request must be reached")
                .expect("the steering task's assertions must pass");
        }
        let stream = collector.await.unwrap();
        peer.abort();
        let headers = model.headers.lock().unwrap().clone();
        let requests = model.requests.lock().unwrap().clone();
        let tool_calls = model.tool_calls.lock().unwrap().clone();
        Outcome {
            headers,
            requests,
            tool_calls,
            stream,
            result,
        }
    }

    #[tokio::test]
    async fn automatic_routing_keeps_the_served_target_through_steering_and_fallback() {
        let lookup = |id, target| {
            let mut events =
                completed(vec![call(id, "lookup_tool", r#"{"query":"alpha"}"#)]).unwrap();
            events[0]["__selected_target"] = json!(target);
            for event in &mut events {
                if let Some(response) = event.get_mut("response") {
                    response["model"] = json!("untrusted-payload");
                }
            }
            Some(events)
        };
        let outcome = run_scripted(
            json!({"lookup_tool":{"_type":"rss_feed"}}),
            json!({"tools":["lookup_tool"]}),
            "Look things up",
            vec![
                lookup("one", "low"),
                None,
                lookup("two", "high"),
                completed(vec![text("Done.")]),
            ],
            json!({"model_name":"daedalus"}),
            Some((2, "Use both results.")),
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.tool_calls.len(), 2);
        let task = crate::provider::routing_task_id(
            "synthetic-user",
            "synthetic-conversation",
            "synthetic-run",
        );
        assert_eq!(outcome.headers.len(), 4);
        for (headers, expected) in
            outcome
                .headers
                .iter()
                .zip([None, Some("low"), Some("low"), Some("high")])
        {
            assert_eq!(headers["x-switchyard-task-id"], task);
            assert_eq!(
                headers
                    .get("x-switchyard-previous-target")
                    .map(|v| v.to_str().unwrap()),
                expected
            );
        }
        assert!(
            outcome
                .requests
                .iter()
                .all(|body| body["model"] == "daedalus")
        );
        assert!(
            outcome.requests[3]["input"]
                .to_string()
                .contains("result for alpha")
        );
    }

    #[tokio::test]
    async fn a_response_model_name_is_never_a_routing_receipt() {
        let mut events =
            completed(vec![call("one", "lookup_tool", r#"{"query":"alpha"}"#)]).unwrap();
        for event in &mut events {
            if let Some(response) = event.get_mut("response") {
                response["model"] = json!("max");
            }
        }
        let outcome = run_scripted(
            json!({"lookup_tool":{"_type":"rss_feed"}}),
            json!({"tools":["lookup_tool"]}),
            "Look things up",
            vec![Some(events), completed(vec![text("Done.")])],
            json!({"model_name":"daedalus"}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.headers.len(), 2);
        assert!(!outcome.headers[1].contains_key("x-switchyard-previous-target"));
    }

    #[tokio::test]
    async fn retry_after_partial_first_response_reuses_gateway_header_without_executing_tools() {
        let mut broken = paced(&["Partial."], 0, true).unwrap();
        broken[0]["__selected_target"] = json!("custom/precision");
        let outcome = run_scripted(
            json!({}),
            json!({}),
            "Answer briefly",
            vec![Some(broken), completed(vec![text("Done.")])],
            json!({"model_name":"daedalus","max_retries":1,"request_timeout":1}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert!(outcome.tool_calls.is_empty());
        assert_eq!(outcome.headers.len(), 2);
        assert!(!outcome.headers[0].contains_key("x-switchyard-previous-target"));
        assert_eq!(
            outcome.headers[1]["x-switchyard-previous-target"],
            "custom/precision"
        );
        assert!(
            outcome.requests[1]["input"]
                .to_string()
                .contains("Partial.")
        );
    }

    fn clocks() -> Value {
        json!({"clock":{"_type":"current_datetime"},"calendar_clock":{"_type":"current_datetime"}})
    }

    fn tool_names(request: &Value) -> Vec<&str> {
        request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect()
    }

    #[tokio::test]
    async fn progress_without_a_call_continues_from_the_completed_search() {
        let update = "Found a promising thread. Let me read it.";
        for mode in ["streaming", "final_only"] {
            let outcome = run_scripted(
                json!({"lookup_tool":{"_type":"rss_feed"}}),
                json!({"tools":["lookup_tool"]}),
                "Find the confirmation and tell me which bib it lists.",
                vec![
                    completed(vec![call(
                        "search",
                        "lookup_tool",
                        r#"{"query":"find confirmation"}"#,
                    )]),
                    completed(vec![text(update)]),
                    completed(vec![call(
                        "read",
                        "lookup_tool",
                        r#"{"query":"thread-42"}"#,
                    )]),
                    completed(vec![text("The confirmation lists bib 317.")]),
                ],
                json!({}),
                None,
                json!({"response_mode":mode}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 4);
            assert_eq!(outcome.tool_calls.len(), 2);
            let input = &outcome.requests[2]["input"];
            assert!(input.as_array().unwrap().iter().any(|item| {
                item["type"] == "function_call_output"
                    && item["call_id"] == "search"
                    && item["output"]
                        .to_string()
                        .contains("Matching thread: thread-42")
            }));
            assert!(
                outcome.requests[3]["input"]
                    .to_string()
                    .contains("Entry confirmation: bib 317")
            );
            assert_eq!(
                outcome.stream.matches(update).count(),
                usize::from(mode == "streaming")
            );
            assert!(outcome.stream.contains("The confirmation lists bib 317."));
            assert_eq!(
                outcome.stream.matches(r#""finish_reason":"stop""#).count(),
                1
            );
        }
    }

    #[tokio::test]
    async fn repeated_progress_without_a_call_has_a_bounded_failure() {
        let outcome = run(
            clocks(),
            json!({"tools":["clock"]}),
            "Find the current time.",
            vec![
                completed(vec![text("I'll check the time.")]),
                completed(vec![text("I’m still working on it.")]),
            ],
        )
        .await;
        assert_eq!(
            outcome.result.unwrap_err().to_string(),
            "Model response did not complete"
        );
        assert_eq!(outcome.requests.len(), 2);
        assert!(outcome.tool_calls.is_empty());
        assert!(!outcome.stream.contains(r#""finish_reason":"stop""#));
    }

    #[tokio::test]
    async fn progress_review_preserves_the_callers_tool_choice_and_exact_text() {
        let reply = "Let me look it up.";
        for (query, fields) in [
            ("Reply exactly: Let me look it up.", json!({})),
            (
                "Draft a one-line acknowledgement.",
                json!({"tool_choice":"none"}),
            ),
        ] {
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                query,
                vec![completed(vec![text(reply)])],
                json!({}),
                None,
                fields,
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 1);
            assert!(outcome.tool_calls.is_empty());
            assert!(outcome.stream.contains(reply));
        }
    }

    #[tokio::test]
    async fn progress_wording_requested_as_a_draft_is_returned_once() {
        let draft = "I’ll review the report this afternoon.";
        let confirmation = format!("\u{201c}{draft}\u{201d}");
        for mode in ["streaming", "final_only"] {
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                "Write a short first-person reply promising to review the report.",
                vec![
                    completed(vec![text(draft)]),
                    completed(vec![text(&confirmation)]),
                ],
                json!({}),
                None,
                json!({"response_mode":mode}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 2);
            assert!(outcome.requests[1]["input"].to_string().contains(draft));
            assert_eq!(outcome.stream.matches(draft).count(), 1);
            assert!(!outcome.stream.contains(&confirmation));
            assert!(outcome.tool_calls.is_empty());
        }
    }

    #[tokio::test]
    async fn a_resumed_stream_reviews_the_whole_progress_update() {
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Check the current time.",
            vec![
                paced(&["Let me ch"], 0, true),
                completed(vec![text("eck it.")]),
                completed(vec![call("now", "clock", "{}")]),
                completed(vec![text("The clock returned its reading.")]),
            ],
            json!({"max_retries":1,"request_timeout":1}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 4);
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert!(outcome.stream.contains("The clock returned its reading."));
    }

    #[tokio::test]
    async fn charter_tool_budget_is_enforced_before_dispatch_and_completion_stays_available() {
        let mut scripts = (0..6)
            .map(|index| {
                completed(vec![call(
                    &format!("read{index}"),
                    "current_datetime_tool",
                    "{}",
                )])
            })
            .collect::<Vec<_>>();
        scripts.push(completed(vec![call(
            "finish",
            crate::autonomy_output::TOOL,
            r#"{"outcome":{"status":"completed","summary":"Read the clock."}}"#,
        )]));
        let outcome = run_scripted(
            json!({"current_datetime_tool":{"_type":"current_datetime"}}),
            json!({"tools":["current_datetime_tool"], "max_iterations":6}),
            "Execute the charter task.", scripts, json!({}), None,
            json!({
                "autonomy_task":{"id":"task:one","kind":"calendar_discovery","max_tool_calls":5},
                "autonomy_output_schema":{"type":"object","additionalProperties":false,"required":["outcome"],"properties":{
                    "outcome":{"type":"object","additionalProperties":false,"required":["status","summary"],"properties":{
                        "status":{"type":"string"},"summary":{"type":"string"},"mutationAttempted":{"type":"boolean"}
                    }}
                }}
            }),
        ).await;
        assert!(outcome.result.is_ok(), "{:?}", outcome.result);
        assert_eq!(
            outcome
                .stream
                .matches("Function Start: current_datetime_tool")
                .count(),
            5
        );
        assert!(
            outcome
                .requests
                .iter()
                .any(|request| request.to_string().contains("Tool budget reached"))
        );
        assert!(outcome.stream.contains("Read the clock."));
        assert!(outcome.stream.contains("mutationAttempted"));
    }

    #[tokio::test]
    async fn automation_delivers_validated_html_separately_from_the_report() {
        let outcome = run_scripted(
            json!({"briefing_renderer_tool":{"_type":"briefing_renderer"}}),
            json!({"tools":["briefing_renderer_tool"]}),
            "Prepare the daily summary.",
            vec![
                completed(vec![call("edition", BRIEFING_RENDERER, r#"{"edition":{"title":"Saved newspaper"}}"#)]),
                completed(vec![call("report", crate::autonomy_output::TOOL, r#"{"outcome":{"status":"completed","summary":"Today's edition."}}"#)]),
            ],
            json!({}), None,
            json!({
                "autonomy_task":{"id":"task:one","kind":"automation","max_tool_calls":5,"allowed_tools":[BRIEFING_RENDERER]},
                "autonomy_output_schema":{"type":"object","additionalProperties":false,"required":["outcome"],"properties":{
                    "outcome":{"type":"object","additionalProperties":false,"required":["status","summary"],"properties":{
                        "status":{"type":"string"},"summary":{"type":"string","maxLength":16000},"mutationAttempted":{"type":"boolean"}
                    }}
                }}
            }),
        ).await;
        assert!(outcome.result.is_ok(), "{:?}", outcome.result);
        assert_eq!(outcome.tool_calls.len(), 1);
        let continuation = outcome.requests[1].to_string();
        assert!(!continuation.contains("Only in the document"));
        assert!(continuation.contains("validated HTML"));
        assert!(outcome.stream.contains("Today's edition."));
        assert_eq!(
            outcome.stream.matches("event: autonomy_document").count(),
            1
        );
        let data = outcome
            .stream
            .split_once("event: autonomy_document\ndata: ")
            .unwrap()
            .1
            .lines()
            .next()
            .unwrap();
        let document: Value = serde_json::from_str(data).unwrap();
        assert_eq!(
            document["content"],
            format!(
                "```html\n<!doctype html><html><body>Only in the document{}</body></html>\n```",
                "a".repeat(24_000)
            )
        );
    }

    #[tokio::test]
    async fn autonomous_results_are_validated_and_serialized_without_replaying_research() {
        let tool = crate::autonomy_output::TOOL;
        let schema = json!({"type":"object","properties":{"summary":{"type":"string","maxLength":80}},
            "required":["summary"],"additionalProperties":false});
        let expected = json!({"summary":"Verified {braces} and \"quotes\"."});
        // Direct completion, malformed final text, an invalid argument object,
        // and a premature completion in the research batch all use the same
        // validation path. None may execute the research tool a second time.
        for variant in 0..4 {
            let mut first = vec![call("read", "clock", "{}")];
            if variant == 3 {
                first.push(call("early", tool, &expected.to_string()));
            }
            let mut scripts = vec![completed(first)];
            if variant == 1 {
                scripts.push(completed(vec![text("{\n  \"summary\": \"duplicated{\n")]));
            } else if variant == 2 {
                scripts.push(completed(vec![call("invalid", tool, r#"{"summary":42}"#)]));
            }
            scripts.push(completed(vec![call("finish", tool, &expected.to_string())]));
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                "Check the time and finish.",
                scripts,
                json!({}),
                None,
                json!({"autonomy_output_schema":schema}),
            )
            .await;
            outcome.result.unwrap();
            let visible: String = outcome
                .stream
                .lines()
                .filter_map(|line| line.strip_prefix("data: "))
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .filter_map(|event| {
                    event["choices"][0]["delta"]["content"]
                        .as_str()
                        .map(str::to_owned)
                })
                .collect();
            assert_eq!(serde_json::from_str::<Value>(&visible).unwrap(), expected);
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            if variant == 1 {
                let last = outcome.requests.last().unwrap();
                assert_eq!(tool_names(last), vec![tool]);
                // The withheld prose is not replayed and the completion
                // guidance stays inside the research result.
                let input = last["input"].as_array().unwrap();
                assert!(!last["input"].to_string().contains("duplicated{"));
                assert_no_runtime_user_turn(input, "Finish this autonomous cycle");
            }
        }
    }

    fn visible_content(stream: &str) -> String {
        stream
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter_map(|event| {
                event["choices"][0]["delta"]["content"]
                    .as_str()
                    .map(str::to_owned)
            })
            .collect()
    }

    #[tokio::test]
    async fn responses_accumulation_preserves_snapshots_parts_and_terminal_failures() {
        let mut cases: Vec<Value> = serde_json::from_str(include_str!(
            "../tests/fixtures/responses-accumulation.json"
        ))
        .unwrap();
        // Compatible endpoints may return a whole response as one SSE datum,
        // including after provisional frames. It has the same snapshot rules.
        for name in ["multiple_parts", "correction"] {
            let mut case = cases
                .iter()
                .find(|case| case["name"] == name)
                .unwrap()
                .clone();
            case["name"] = json!(format!("{name}_whole"));
            let events = case["events"].as_array_mut().unwrap();
            let response = events.pop().unwrap()["response"].clone();
            if name == "multiple_parts" {
                events.clear();
            }
            events.push(response);
            cases.push(case);
        }
        for case in cases {
            let outcome = run(
                json!({}),
                json!({}),
                "Explain this fixture.",
                vec![Some(
                    serde_json::from_value(case["events"].clone()).unwrap(),
                )],
            )
            .await;
            assert_eq!(
                outcome.result.is_err(),
                case["error"].as_bool().unwrap(),
                "{}: {:?}",
                case["name"],
                outcome.result
            );
            let mut visible = String::new();
            for event in outcome
                .stream
                .lines()
                .filter_map(|line| line.strip_prefix("data: "))
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            {
                if let Some(snapshot) = event["content"].as_str() {
                    visible = snapshot.to_owned();
                }
                if let Some(delta) = event["choices"][0]["delta"]["content"].as_str() {
                    visible.push_str(delta);
                }
            }
            assert_eq!(
                visible,
                case["expected"].as_str().unwrap(),
                "{}",
                case["name"]
            );
            assert_eq!(
                outcome.stream.contains("\"finish_reason\":\"stop\""),
                !case["error"].as_bool().unwrap()
            );
        }
    }

    #[tokio::test]
    async fn responses_reasoning_content_parts_stay_out_of_the_answer() {
        let reasoning = json!({"id":"rs_a","type":"reasoning","status":"completed","summary":[],
            "content":[{"type":"reasoning_text","text":"private snapshot"}]});
        let mut envelope = completed(vec![reasoning.clone(), text("Visible.")]).unwrap();
        let events = vec![
            envelope.remove(0),
            json!({"type":"response.output_item.added","output_index":0,
                "item":{"id":"rs_a","type":"reasoning","status":"in_progress","summary":[],"content":[]}}),
            json!({"type":"response.content_part.added","output_index":0,"content_index":0,
                "item_id":"rs_a","part":{"type":"reasoning_text","text":""}}),
            json!({"type":"response.reasoning_text.delta","output_index":0,"content_index":0,
                "item_id":"rs_a","delta":"private fragment"}),
            json!({"type":"response.output_text.delta","output_index":1,"content_index":0,
                "item_id":"msg_fixture","delta":"Visible."}),
            json!({"type":"response.content_part.done","output_index":0,"content_index":0,
                "item_id":"rs_a","part":{"type":"reasoning_text","text":"private snapshot"}}),
            json!({"type":"response.output_item.done","output_index":0,"item":reasoning}),
            envelope.pop().unwrap(),
        ];
        let outcome = run(json!({}), json!({}), "Explain this.", vec![Some(events)]).await;
        assert!(outcome.result.is_ok(), "{:?}", outcome.result);
        assert_eq!(visible_content(&outcome.stream), "Visible.");
        assert!(!outcome.stream.contains("private"));
        assert!(outcome.stream.contains("\"finish_reason\":\"stop\""));
    }

    #[tokio::test]
    async fn responses_terminal_only_tools_preserve_reasoning_and_call_identity() {
        let reasoning = json!({"type":"reasoning","id":"rs_fixture","summary":[],"encrypted_content":"opaque-fixture"});
        let mut first = completed(vec![call("from_terminal", "clock", "{}")]).unwrap();
        let mut terminal = first.pop().unwrap();
        terminal["response"]["output"]
            .as_array_mut()
            .unwrap()
            .insert(0, reasoning);
        for provisional in [false, true] {
            let mut events = vec![terminal.clone()];
            if provisional {
                let mut completion = terminal.clone();
                completion["response"]["output"] = json!([]);
                events = vec![
                    json!({"type":"response.output_item.done", "output_index":0,
                        "item":terminal["response"]["output"][0]}),
                    json!({"type":"response.output_item.added", "output_index":1,
                        "item":call("from_terminal", "clock", "")}),
                    json!({"type":"response.function_call_arguments.delta", "output_index":1,
                        "item_id":"fc_from_terminal", "delta":"{invalid provisional"}),
                    json!({"type":"response.function_call_arguments.done", "output_index":1,
                        "item_id":"fc_from_terminal", "arguments":"{}"}),
                    completion,
                ];
            }
            let outcome = run(
                clocks(),
                json!({"tools":["clock"]}),
                "Read the clock.",
                vec![Some(events), completed(vec![text("Clock received.")])],
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            let input = outcome.requests[1]["input"].as_array().unwrap();
            assert!(
                input
                    .iter()
                    .any(|item| item["type"] == "function_call_output"
                        && item["call_id"] == "from_terminal")
            );
            assert!(
                input.iter().any(|item| item["type"] == "reasoning"
                    && item["encrypted_content"] == "opaque-fixture")
            );
            assert!(!outcome.stream.contains("opaque-fixture"));
            assert_eq!(visible_content(&outcome.stream), "Clock received.");
        }
    }

    #[tokio::test]
    async fn rejected_post_tool_batch_keeps_completed_reads_and_progress() {
        for mode in ["streaming", "final_only"] {
            let progress = "I'll verify the remaining entries.";
            let mut rejected = completed(vec![
                text(progress),
                call("discard", "lookup_tool", r#"{"query":"discard"}"#),
                call("broken", "lookup_tool", r#"{"query":"fragment"#),
            ])
            .unwrap();
            if mode == "final_only" {
                let last = rejected.last_mut().unwrap();
                last["type"] = json!("response.incomplete");
                last["response"]["status"] = json!("incomplete");
                last["response"]["incomplete_details"] = json!({"reason":"max_output_tokens"});
            }
            let mut recovery =
                completed(vec![call("fresh", "lookup_tool", r#"{"query":"next"}"#)]).unwrap();
            // A corrected proposal may need the same private reasoning time as the original.
            recovery.insert(1, json!({"__pause_ms":1400}));
            let outcome = run_scripted(
                json!({"clock":{"_type":"current_datetime"},"calendar_clock":{"_type":"current_datetime"},
                    "lookup_tool":{"_type":"rss_feed"}}),
                json!({"tools":["clock","calendar_clock","lookup_tool"]}),
                "Check both clocks and look up the remaining entries.",
                vec![
                    completed(vec![call("first","clock","{}")]),
                    completed(vec![call("second","calendar_clock","{}")]),
                    Some(rejected),
                    Some(recovery),
                    completed(vec![text("There are three entries.")]),
                ],
                json!({"max_retries":1,"request_timeout":1}),
                None,
                json!({"response_mode":mode}),
            ).await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 5);
            let repair = &outcome.requests[3]["input"];
            for id in ["first", "second"] {
                assert_eq!(
                    repair
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|m| m["type"] == "function_call_output" && m["call_id"] == id)
                        .count(),
                    1
                );
            }
            let input = repair.to_string();
            assert!(!input.contains("discard") && !input.contains("fragment"));
            assert!(input.contains("fresh call ID"));
            assert_eq!(outcome.tool_calls.len(), 1);
            assert_eq!(outcome.tool_calls[0]["arguments"], json!({"query":"next"}));
            for name in ["clock", "calendar_clock", "lookup_tool"] {
                assert_eq!(
                    outcome
                        .stream
                        .matches(&format!("Function Start: {name}"))
                        .count(),
                    1
                );
            }
            let visible = visible_content(&outcome.stream);
            assert_eq!(
                visible.matches(progress).count(),
                usize::from(mode == "streaming")
            );
            assert!(visible.ends_with("There are three entries."));
        }
    }

    #[tokio::test]
    async fn rejected_post_tool_batch_has_one_bounded_correction() {
        for (limit, expected) in [(0, 2), (1, 3), (3, 3)] {
            let broken = completed(vec![text("Checking now."), call("bad", "clock", "{")]);
            let outcome = run_with_retries(
                clocks(),
                json!({"tools":["clock"]}),
                "Check the time.",
                vec![
                    completed(vec![call("first", "clock", "{}")]),
                    broken.clone(),
                    broken,
                    completed(vec![text("Unreachable.")]),
                ],
                limit,
            )
            .await;
            assert!(outcome.result.is_err());
            assert_eq!(outcome.requests.len(), expected);
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        }
    }

    #[tokio::test]
    async fn malformed_completed_responses_calls_fail_before_tools_without_decode_retry() {
        let outcome = run_with_retries(
            clocks(),
            json!({"tools":["clock"]}),
            "Read the clock.",
            vec![
                completed(vec![call("invalid", "clock", "{invalid")]),
                completed(vec![text("Must not be reached.")]),
            ],
            2,
        )
        .await;
        assert!(outcome.result.is_err());
        assert_eq!(outcome.requests.len(), 1);
        assert!(!outcome.stream.contains("Function Start:"));
    }

    #[tokio::test]
    async fn premature_autonomous_completions_do_not_disable_the_completion_tool() {
        let tool = crate::autonomy_output::TOOL;
        let schema = json!({"type":"object","properties":{"summary":{"type":"string"}},
            "required":["summary"],"additionalProperties":false});
        let result = json!({"summary":"Both clocks were read."});
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock","calendar_clock"]}),
            "Read both clocks and finish.",
            vec![
                completed(vec![
                    call("read1", "clock", "{}"),
                    call("early1", tool, &result.to_string()),
                ]),
                completed(vec![
                    call("read2", "calendar_clock", "{}"),
                    call("early2", tool, &result.to_string()),
                ]),
                completed(vec![text("Both clocks were read.")]),
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({}),
            None,
            json!({"autonomy_output_schema":schema}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
        assert_eq!(
            tool_names(outcome.requests.last().unwrap()),
            vec![tool],
            "the completion tool must remain available"
        );
        assert!(
            !outcome.requests[2]["input"]
                .to_string()
                .contains("have been disabled")
        );
    }

    #[tokio::test]
    async fn research_ending_on_the_last_round_can_still_submit_its_result() {
        let tool = crate::autonomy_output::TOOL;
        let result = json!({"summary":"The time was read."});
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"],"max_iterations":2}),
            "Check the time and finish.",
            vec![
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("The time was read.")]),
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({}),
            None,
            json!({"autonomy_output_schema":{
                "type":"object","properties":{"summary":{"type":"string"}},
                "required":["summary"],"additionalProperties":false}}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 3);
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
    }

    #[tokio::test]
    async fn autonomous_invalid_completion_cannot_publish_or_fall_back_to_text() {
        let tool = crate::autonomy_output::TOOL;
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Check the time.",
            vec![
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("private unvalidated draft")]),
                completed(vec![call("bad1", tool, r#"{"summary":42}"#)]),
                completed(vec![call("bad2", tool, r#"{"summary":42}"#)]),
            ],
            json!({}),
            None,
            json!({"autonomy_output_schema":{
                "type":"object","properties":{"summary":{"type":"string"}},
                "required":["summary"],"additionalProperties":false}}),
        )
        .await;
        assert!(outcome.result.is_err());
        assert!(!outcome.stream.contains("private unvalidated draft"));
        assert!(!outcome.stream.contains("\"finish_reason\":\"stop\""));
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
    }

    #[tokio::test]
    async fn scope_review_keeps_siblings_and_accepts_a_fresh_request() {
        let outcome = run(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"]}),
            "A shipment is delayed. What can we infer?",
            vec![
                completed(vec![
                    call("one", "lookup_tool", r#"{"query":"private one"}"#),
                    call("two", "lookup_tool", r#"{"query":"private two"}"#),
                    call("time", "clock", "{}"),
                ]),
                completed(vec![call(
                    "fresh",
                    "lookup_tool",
                    r#"{"query":"requested"}"#,
                )]),
                completed(vec![text("Only the time is known.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.tool_calls.len(), 1);
        assert!(outcome.tool_calls[0].to_string().contains("requested"));
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert_eq!(
            tool_names(&outcome.requests[0]),
            tool_names(&outcome.requests[1])
        );
        let input = outcome.requests[1]["input"].as_array().unwrap();
        assert_no_runtime_user_turn(input, "scope_review");
        for id in ["one", "two"] {
            let receipt = input
                .iter()
                .find(|v| v["type"] == "function_call_output" && v["call_id"] == id)
                .unwrap();
            let content: Value = serde_json::from_str(receipt["output"].as_str().unwrap()).unwrap();
            assert_eq!(content["executed"], false);
            assert_eq!(content["status"], "scope_review");
            assert!(!content.to_string().contains("private"));
        }
    }

    #[tokio::test]
    async fn scope_review_does_not_delay_a_caller_selected_tool() {
        for choice in [
            json!("required"),
            json!({"type":"function","function":{"name":"lookup_tool"}}),
        ] {
            let outcome = run_scripted(
                lookup_and_clock(),
                json!({"tools":["lookup_tool","clock"]}),
                "An export was archived. Is this sufficient?",
                vec![
                    completed(vec![call("lookup", "lookup_tool", r#"{"query":"check"}"#)]),
                    completed(vec![text("Checked.")]),
                ],
                json!({}),
                None,
                json!({"tool_choice":choice}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.tool_calls.len(), 1);
            assert!(!outcome.requests[1].to_string().contains("scope_review"));
        }
    }

    #[tokio::test]
    async fn scope_review_follows_steering_in_both_directions() {
        let example = "A log is empty. What can we infer?";
        let lookup = "Please inspect the actual record.";
        for (query, instruction, review) in [(example, lookup, false), (lookup, example, true)] {
            let outcome = run_scripted(
                lookup_and_clock(),
                json!({"tools":["lookup_tool","clock"]}),
                query,
                vec![
                    None,
                    completed(vec![call("lookup", "lookup_tool", r#"{"query":"record"}"#)]),
                    completed(vec![text("Recorded.")]),
                ],
                json!({}),
                Some((1, instruction)),
                json!({}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.tool_calls.is_empty(), review);
            assert_eq!(
                outcome.requests[2]["input"]
                    .to_string()
                    .contains("scope_review"),
                review
            );
        }
    }

    #[tokio::test]
    async fn mixed_batch_results_directly_follow_their_calls() {
        let outcome = run(
            clocks(),
            json!({"tools":["clock"]}),
            "What time is it?",
            vec![
                completed(vec![
                    call("call_valid", "clock", "{}"),
                    call("call_invalid", "clock", r#"{"extra":1}"#),
                ]),
                completed(vec![text("It is now.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert!(outcome.stream.contains("It is now."));
        assert_eq!(outcome.requests.len(), 2);
        let input = outcome.requests[1]["input"].as_array().unwrap();
        let outputs: Vec<_> = input
            .iter()
            .enumerate()
            .filter(|(_, item)| item["type"] == "function_call_output")
            .collect();
        assert_eq!(outputs.len(), 2);
        let output = |id: &str| {
            outputs
                .iter()
                .find(|(_, item)| item["call_id"] == id)
                .unwrap()
                .1
                .to_string()
        };
        assert!(output("call_invalid").contains("invalid_tool_batch"));
        assert!(!output("call_valid").contains("invalid_tool_batch"));
        // Correction guidance rides inside the rejected call's own result.
        assert!(output("call_invalid").contains("Invalid calls did not run"));
        assert!(!output("call_valid").contains("Invalid calls did not run"));
        assert_no_runtime_user_turn(input, "Invalid calls did not run");
    }

    /// A routing gateway judges a trailing user message as a new user turn
    /// and may switch providers mid-run. Runtime guidance must therefore
    /// never appear as a user message after the tool results it follows, and
    /// every request after the first must end with a tool result.
    fn assert_no_runtime_user_turn(input: &[Value], guidance: &str) {
        let user_messages: Vec<_> = input
            .iter()
            .filter(|item| item["role"] == "user" && item["type"] != "function_call_output")
            .collect();
        assert_eq!(
            user_messages.len(),
            1,
            "runtime guidance opened a user turn: {user_messages:?}"
        );
        assert!(!user_messages[0].to_string().contains(guidance));
        assert_eq!(
            input.last().unwrap()["type"],
            "function_call_output",
            "request must stay a tool continuation: {input:?}"
        );
    }

    #[tokio::test]
    async fn exhausted_corrections_disable_the_tool_inside_its_result() {
        let outcome = run(
            clocks(),
            json!({"tools":["clock"]}),
            "What time is it?",
            vec![
                completed(vec![call("first", "clock", r#"{"extra":1}"#)]),
                completed(vec![call("second", "clock", r#"{"extra":2}"#)]),
                completed(vec![text("Clock unavailable.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert!(outcome.stream.contains("Clock unavailable."));
        assert_eq!(outcome.requests.len(), 3);
        let input = outcome.requests[2]["input"].as_array().unwrap();
        let second = input
            .iter()
            .find(|item| item["call_id"] == "second" && item["type"] == "function_call_output")
            .expect("rejected second call result");
        assert!(
            second
                .to_string()
                .contains("repeated invalid arguments have been disabled")
        );
        assert_no_runtime_user_turn(input, "repeated invalid arguments have been disabled");
        assert!(
            outcome.requests[2]["tools"]
                .as_array()
                .is_none_or(|tools| tools.is_empty()),
            "a tool with exhausted corrections is withdrawn for the run"
        );
    }

    #[tokio::test]
    async fn menu_hidden_proposal_keeps_its_argument_correction() {
        let outcome = run(
            clocks(),
            json!({"tools":["clock","calendar_clock"]}),
            "Use clock now",
            vec![
                // Only `clock` is advertised first; this proposal cannot run.
                completed(vec![call("hidden", "calendar_clock", "{}")]),
                // The full catalogue returns. One argument mistake is correctable.
                completed(vec![call("invalid", "calendar_clock", r#"{"extra":1}"#)]),
                completed(vec![call("corrected", "calendar_clock", "{}")]),
                completed(vec![text("Corrected.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(tool_names(&outcome.requests[0]), ["clock"]);
        assert_eq!(
            tool_names(&outcome.requests[1]),
            ["clock", "calendar_clock"]
        );
        assert_eq!(
            tool_names(&outcome.requests[2]),
            ["clock", "calendar_clock"],
            "a menu-hidden proposal must not consume the argument correction"
        );
        let input = outcome.requests[3]["input"].as_array().unwrap();
        let corrected = input
            .iter()
            .find(|item| item["call_id"] == "corrected" && item["type"] == "function_call_output")
            .unwrap();
        assert!(!corrected.to_string().contains("invalid_tool_batch"));
    }

    #[tokio::test]
    async fn one_failed_leaf_call_does_not_abort_its_batch_siblings() {
        let outcome = run(
            json!({"lookup_tool":{"_type":"webscrape"}}),
            json!({"tools":["lookup_tool"],"parallel_tool_calls":true}),
            "Look things up",
            vec![
                completed(vec![
                    call("ok", "lookup_tool", "{\"query\":\"alpha\"}"),
                    call("bad", "lookup_tool", "{\"query\":\"fail\"}"),
                ]),
                completed(vec![text("Done.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        // The failed call is its own error result; its sibling's result is
        // bound to its call in the next model request.
        let input = outcome.requests[1]["input"].to_string();
        assert!(input.contains("result for alpha"), "{input}");
        assert!(input.contains("Tool failed (http_status)"), "{input}");
        assert!(outcome.stream.contains("\"finish_reason\":\"stop\""));
        assert!(!outcome.stream.contains("event: error"));
    }

    #[tokio::test]
    async fn rejected_discovery_preserves_sibling_results_and_existing_catalog() {
        for query in ["invalid catalog", "conflicting catalog"] {
            let outcome = run(
                json!({"lookup_tool":{"_type":"rss_feed"}}),
                json!({"tools":["lookup_tool"]}),
                "Look things up",
                vec![
                    completed(vec![
                        call("before", "lookup_tool", r#"{"query":"alpha"}"#),
                        call(
                            "discovery",
                            "lookup_tool",
                            &json!({"query":query}).to_string(),
                        ),
                        call("after", "lookup_tool", r#"{"query":"beta"}"#),
                    ]),
                    completed(vec![text("Finished with both results.")]),
                ],
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.tool_calls.len(), 3);
            assert_eq!(outcome.requests.len(), 2);
            assert_eq!(tool_names(&outcome.requests[1]), ["lookup_tool"]);
            let input = outcome.requests[1]["input"].as_array().unwrap();
            let output = |id: &str| {
                input
                    .iter()
                    .find(|item| item["type"] == "function_call_output" && item["call_id"] == id)
                    .unwrap()["output"]
                    .as_str()
                    .unwrap()
            };
            assert_eq!(output("before"), "result for alpha");
            assert_eq!(output("after"), "result for beta");
            let failure: Value = serde_json::from_str(output("discovery")).unwrap();
            assert_eq!(failure["status"], "error");
            assert!(
                failure["content"]
                    .as_str()
                    .unwrap()
                    .contains("Tool catalog")
            );
            assert!(!outcome.stream.contains("Discovered fixture tools."));
            assert!(outcome.stream.contains("Finished with both results."));
        }
    }

    #[tokio::test]
    async fn rejected_discovery_does_not_satisfy_required_tool() {
        // A scoped subscriber can lose callsites that a parallel test first
        // registers on a thread without a subscriber. Run the same scenario
        // with the real process-wide logger so its terminal events are isolated.
        const CHILD: &str = "DAEDALUS_TEST_DISCOVERY_LOG_CHILD";
        if std::env::var_os(CHILD).is_some() {
            crate::logging::init();
            let outcome = run_scripted(
                json!({"lookup_tool":{"_type":"rss_feed"}}),
                json!({"tools":["lookup_tool"]}),
                "Look it up",
                vec![
                    completed(vec![call(
                        "broken",
                        "lookup_tool",
                        r#"{"query":"invalid catalog"}"#,
                    )]),
                    completed(vec![call("good", "lookup_tool", r#"{"query":"alpha"}"#)]),
                    completed(vec![text("Done.")]),
                ],
                json!({}),
                None,
                json!({"tool_choice":"required"}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests[1]["tool_choice"], "required");
            assert_eq!(outcome.requests[2]["tool_choice"], "auto");
            return;
        }
        let test = std::thread::current();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test.name().unwrap(), "--nocapture"])
            .env(CHILD, "1")
            .env("LOG_FORMAT", "json")
            .env("RUST_LOG", "daedalus_runtime::agent=info")
            .output()
            .unwrap();
        let log = String::from_utf8(output.stdout).unwrap();
        assert!(
            output.status.success(),
            "{log}\n{}",
            String::from_utf8_lossy(&output.stderr),
        );
        let terminals: Vec<Value> = log
            .lines()
            .filter(|line| line.starts_with('{'))
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["fields"].clone())
            .filter(|event| {
                event["tool_call"] == 1
                    && matches!(
                        event["event"].as_str(),
                        Some("tool_call_failed" | "tool_call_finished")
                    )
            })
            .collect();
        assert_eq!(terminals.len(), 1);
        assert_eq!(terminals[0]["event"], "tool_call_failed");
        assert_eq!(terminals[0]["phase"], "tool_discovery");
    }

    #[tokio::test]
    async fn a_failed_stateful_leaf_call_keeps_the_last_reported_state() {
        let outcome = run(
            json!({"lookup_tool":{"_type":"rss_feed"}}),
            json!({"tools":["lookup_tool"]}),
            "Look things up",
            vec![
                completed(vec![call("first", "lookup_tool", "{\"query\":\"alpha\"}")]),
                completed(vec![call("broken", "lookup_tool", "{\"query\":\"fail\"}")]),
                completed(vec![call("after", "lookup_tool", "{\"query\":\"beta\"}")]),
                completed(vec![text("Done.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        // The call after a transport failure still reaches the tool and
        // carries the state reported before the failure.
        let input = outcome.requests[3]["input"].to_string();
        assert!(input.contains("result for beta"), "{input}");
        let states = outcome
            .tool_calls
            .iter()
            .map(|call| call["context"]["executor_state"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            states,
            [
                json!({}),
                json!({"last_query":"alpha"}),
                json!({"last_query":"alpha"})
            ]
        );
    }

    /// One lookup at a time, so a second lookup queues behind the first.
    fn lookup_and_clock() -> Value {
        json!({"lookup_tool":{"_type":"webscrape","max_concurrency":1},
            "clock":{"_type":"current_datetime"}})
    }

    #[tokio::test]
    async fn repeated_failure_ignores_object_key_order_but_preserves_array_order() {
        let outcome = run(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"], "loop_guard":{"repeated_error_limit":2}}),
            "Look it up",
            vec![
                completed(vec![call(
                    "a",
                    "lookup_tool",
                    r#"{"query":"fail","filter":{"x":1,"y":[1,2]}}"#,
                )]),
                completed(vec![call(
                    "b",
                    "lookup_tool",
                    r#"{"query":"fail","filter":{"x":1,"y":[2,1]}}"#,
                )]),
                completed(vec![call(
                    "c",
                    "lookup_tool",
                    r#"{"filter":{"y":[1,2],"x":1},"query":"fail"}"#,
                )]),
                completed(vec![text("The lookup failed.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.tool_calls.len(), 3);
        assert_eq!(tool_names(&outcome.requests[2]), ["lookup_tool", "clock"]);
        assert_eq!(tool_names(&outcome.requests[3]), ["clock"]);
    }

    #[tokio::test]
    async fn unavailable_calls_hand_back_with_evidence_and_no_more_tools() {
        let outcome = run(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"]}),
            "Check the registration and start time.",
            vec![
                completed(vec![call("miss", "absent", "{}")]),
                completed(vec![
                    call("read", "lookup_tool", r#"{"query":"thread-42"}"#),
                    call("other", "absent", "{}"),
                ]),
                completed(vec![call("again", "absent", "{}")]),
                completed(vec![call("another", "unavailable", "{}")]),
                completed(vec![text(
                    "Bib 317 is confirmed. Can you share the start time?",
                )]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(outcome.requests.len(), 5);
        assert!(
            !outcome.requests[1]["input"]
                .to_string()
                .contains("to discover available operations")
        );
        assert_eq!(outcome.requests[3]["tool_choice"], "auto");
        let handback = &outcome.requests[4];
        assert_eq!(handback["tool_choice"], "none");
        assert!(handback["tools"].as_array().is_none_or(Vec::is_empty));
        let input = handback["input"].as_array().unwrap();
        assert_no_runtime_user_turn(input, "hand control back");
        assert!(
            input
                .last()
                .unwrap()
                .to_string()
                .contains("hand control back")
        );
        assert!(handback["input"].to_string().contains("bib 317"));
        assert!(outcome.stream.contains("Bib 317 is confirmed."));
    }

    #[tokio::test]
    async fn unavailable_handback_never_dispatches_or_leaks_a_violating_reply() {
        for reply in [
            vec![text("UNVERIFIED"), call("late", "clock", "{}")],
            vec![text("Let me check.")],
        ] {
            let outcome = run(
                clocks(),
                json!({"tools":["clock"], "max_iterations":3}),
                "Check the time.",
                vec![
                    completed(vec![call("a", "absent", "{}")]),
                    completed(vec![call("b", "absent", "{}")]),
                    completed(reply),
                ],
            )
            .await;
            assert_eq!(
                outcome.result.unwrap_err().to_string(),
                "Model response did not complete"
            );
            assert_eq!(outcome.requests.len(), 3);
            assert!(!outcome.stream.contains("Function Start:"));
            assert!(!outcome.stream.contains("UNVERIFIED"));
            assert!(!outcome.stream.contains("Let me check."));
        }
    }

    #[tokio::test]
    async fn steering_interrupts_unavailable_handback_and_restores_the_menu() {
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Check a schedule.",
            vec![
                completed(vec![call("a", "absent", "{}")]),
                completed(vec![call("b", "absent", "{}")]),
                None,
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("The time was checked.")]),
            ],
            json!({}),
            Some((3, "Check the time instead.")),
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests[2]["tool_choice"], "none");
        assert_eq!(tool_names(&outcome.requests[3]), ["clock"]);
        assert!(
            !outcome.requests[3]["input"]
                .to_string()
                .contains("hand control back")
        );
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
    }

    #[tokio::test]
    async fn a_repeatedly_failing_tool_is_disabled_and_the_run_continues() {
        let outcome = run(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"],
                "loop_guard":{"enabled":true,"repeated_error_limit":2}}),
            "Look it up",
            vec![
                completed(vec![call("f1", "lookup_tool", "{\"query\":\"fail\"}")]),
                completed(vec![call("f2", "lookup_tool", "{\"query\":\"fail\"}")]),
                completed(vec![text("Answered from the clock instead.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert!(outcome.stream.contains("Answered from the clock instead."));
        assert!(outcome.stream.contains("\"finish_reason\":\"stop\""));
        assert!(!outcome.stream.contains("event: error"));
        // Only the failing tool leaves the menu; the guidance rides in its
        // own result rather than a new user turn.
        assert_eq!(tool_names(&outcome.requests[2]), vec!["clock"]);
        let input = outcome.requests[2]["input"].as_array().unwrap();
        assert!(
            input
                .last()
                .unwrap()
                .to_string()
                .contains("disabled for the rest of this run"),
            "{input:?}"
        );
        assert_no_runtime_user_turn(input, "disabled for the rest of this run");
    }

    #[tokio::test]
    async fn disabling_a_tool_keeps_started_siblings_and_skips_its_queued_calls() {
        let outcome = run(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"],"parallel_tool_calls":true,
                "loop_guard":{"enabled":true,"repeated_error_limit":1}}),
            "Look things up",
            vec![
                completed(vec![
                    call("broken", "lookup_tool", "{\"query\":\"fail\"}"),
                    call("queued", "lookup_tool", "{\"query\":\"alpha\"}"),
                    call("sibling", "clock", "{}"),
                ]),
                completed(vec![text("Done with the time.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        // The queued call of the disabled tool never reached the service.
        let queries: Vec<_> = outcome
            .tool_calls
            .iter()
            .map(|call| call["arguments"]["query"].clone())
            .collect();
        assert_eq!(queries, [json!("fail")]);
        let input = outcome.requests[1]["input"].as_array().unwrap();
        let output = |id: &str| {
            input
                .iter()
                .find(|item| item["call_id"] == id && item["type"] == "function_call_output")
                .unwrap()
                .to_string()
        };
        assert!(output("queued").contains("tool_disabled"));
        assert!(
            !output("sibling").contains("error"),
            "{}",
            output("sibling")
        );
        assert!(outcome.stream.contains("Done with the time."));
        assert_eq!(tool_names(&outcome.requests[1]), vec!["clock"]);
    }

    #[tokio::test]
    async fn a_silent_tool_service_stream_fails_the_call_not_the_run() {
        let started = Instant::now();
        let outcome = run(
            json!({"lookup_tool":{"_type":"webscrape"}}),
            json!({"tools":["lookup_tool"]}),
            "Look it up",
            vec![
                completed(vec![call("hang", "lookup_tool", "{\"query\":\"stall\"}")]),
                completed(vec![text("Done without it.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the idle bound did not end the stalled call: {:?}",
            started.elapsed()
        );
        let input = outcome.requests[1]["input"].to_string();
        assert!(input.contains("Tool stream stalled"), "{input}");
    }

    #[tokio::test]
    async fn briefing_wire_repair_preserves_evidence_and_limits_tool_access() {
        let functions = json!({"clock":{"_type":"current_datetime"},
            "lookup_tool":{"_type":"webscrape"}, "briefing_renderer_tool":{"_type":"briefing_renderer"}});
        let workflow = json!({"tools":["clock","lookup_tool", BRIEFING_RENDERER],
            "daily_summary_final_tools":[BRIEFING_RENDERER]});
        for malformed in [true, false] {
            let mut scripts = vec![
                completed(vec![call("evidence", "clock", "{}")]),
                completed(vec![
                    call("unexecuted", "lookup_tool", r#"{"query":"never run"}"#),
                    call(
                        "broken",
                        BRIEFING_RENDERER,
                        r#"{"edition":"PRIVATE_FRAGMENT"#,
                    ),
                ]),
            ];
            if malformed {
                for id in 2..=6 {
                    scripts.push(completed(vec![call(
                        &format!("bad{id}"),
                        BRIEFING_RENDERER,
                        "{",
                    )]));
                }
            } else {
                scripts.push(completed(vec![call(
                    "off_menu",
                    "lookup_tool",
                    r#"{"query":"repeat"}"#,
                )]));
            }
            scripts.push(completed(vec![text(
                "Sourced briefing from the completed evidence.",
            )]));
            let expected = scripts.len();
            let outcome = run(
                functions.clone(),
                workflow.clone(),
                "Prepare my daily briefing",
                scripts,
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), expected);
            for retry in &outcome.requests[2..expected - 1] {
                assert_eq!(tool_names(retry), vec![BRIEFING_RENDERER]);
                assert_eq!(retry["tool_choice"]["name"], BRIEFING_RENDERER);
                assert_eq!(retry["parallel_tool_calls"], false);
            }
            let fallback = outcome.requests.last().unwrap();
            assert_eq!(fallback["tool_choice"], "none");
            assert!(fallback["tools"].as_array().is_none_or(Vec::is_empty));
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            assert!(outcome.tool_calls.is_empty());
            assert!(outcome.stream.contains("Sourced briefing"));
            assert!(!outcome.stream.contains("PRIVATE_FRAGMENT"));
            for request in &outcome.requests[2..] {
                let input = request["input"].as_array().unwrap();
                assert!(
                    input
                        .iter()
                        .any(|item| item["type"] == "function_call_output"
                            && item["call_id"] == "evidence")
                );
                assert!(
                    !input
                        .iter()
                        .any(|item| item["call_id"] == "unexecuted" || item["call_id"] == "broken")
                );
                assert!(!request.to_string().contains("PRIVATE_FRAGMENT"));
            }
        }
    }

    #[tokio::test]
    async fn briefing_last_round_keeps_completed_reads_and_rejected_drafts() {
        for rejected in [false, true] {
            let last = if rejected {
                call("last", BRIEFING_RENDERER, "{}")
            } else {
                call("last", "lookup_tool", r#"{"query":"thread-42"}"#)
            };
            let outcome = run(
                json!({"clock":{"_type":"current_datetime"}, "lookup_tool":{"_type":"webscrape"},
                    "briefing_renderer_tool":{"_type":"briefing_renderer"}}),
                json!({"tools":["clock","lookup_tool",BRIEFING_RENDERER], "max_iterations":2}),
                "Prepare my daily briefing",
                vec![
                    completed(vec![call("evidence", "clock", "{}")]),
                    completed(vec![last]),
                    completed(vec![text("Briefing from retained evidence.")]),
                ],
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 3);
            let fallback = &outcome.requests[2];
            assert_eq!(fallback["tool_choice"], "none");
            assert!(fallback["tools"].as_array().is_none_or(Vec::is_empty));
            let input = fallback["input"].as_array().unwrap();
            for id in ["evidence", "last"] {
                assert_eq!(
                    input
                        .iter()
                        .filter(
                            |item| item["type"] == "function_call_output" && item["call_id"] == id
                        )
                        .count(),
                    1
                );
            }
            let history = fallback["input"].to_string();
            if rejected {
                assert!(history.contains("invalid_tool_batch"));
                assert!(!history.contains("resubmit it alone"));
            } else {
                assert!(history.contains("bib 317"));
                assert!(!history.contains("HTML edition could not be validated"));
            }
            assert_eq!(outcome.tool_calls.len(), usize::from(!rejected));
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            assert!(outcome.stream.contains("Briefing from retained evidence."));
        }
    }

    #[tokio::test]
    async fn briefing_last_round_respects_scope_and_requires_evidence() {
        for (query, choice, arguments) in [
            ("Check the time", "auto", "{}"),
            ("Prepare my daily briefing", "required", "{}"),
            ("Prepare my daily briefing", "auto", r#"{"invalid":true}"#),
        ] {
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"], "max_iterations":1}),
                query,
                vec![completed(vec![call("last", "clock", arguments)])],
                json!({}),
                None,
                json!({"tool_choice":choice}),
            )
            .await;
            assert_eq!(outcome.requests.len(), 1);
            assert_eq!(
                outcome.result.unwrap_err().to_string(),
                "Agent iteration limit reached"
            );
        }
    }

    #[tokio::test]
    async fn briefing_schema_correction_is_bounded_by_rounds_and_rejections() {
        for max_iterations in [3, 8] {
            let mut scripts = vec![
                completed(vec![call("evidence", "clock", "{}")]),
                completed(vec![call("broken", BRIEFING_RENDERER, "{")]),
                completed(vec![
                    text("PRIVATE_PREAMBLE"),
                    call("schema", BRIEFING_RENDERER, "{}"),
                ]),
            ];
            let can_correct = max_iterations > 3;
            if can_correct {
                for id in 3..=6 {
                    scripts.push(completed(vec![call(
                        &format!("bad{id}"),
                        BRIEFING_RENDERER,
                        "{}",
                    )]));
                }
            }
            scripts.push(completed(vec![text("Sourced briefing.")]));
            let expected_requests = scripts.len();
            let outcome = run(
                json!({"clock":{"_type":"current_datetime"},
                    "briefing_renderer_tool":{"_type":"briefing_renderer"}}),
                json!({"tools":["clock", BRIEFING_RENDERER], "max_iterations":max_iterations,
                    "daily_summary_final_tools":[BRIEFING_RENDERER]}),
                "Prepare my daily briefing",
                scripts,
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), expected_requests);
            if can_correct {
                let correction = &outcome.requests[3];
                assert_eq!(tool_names(correction), vec![BRIEFING_RENDERER]);
                assert_eq!(correction["tool_choice"]["name"], BRIEFING_RENDERER);
                assert!(
                    correction["input"]
                        .to_string()
                        .contains("invalid_tool_batch")
                );
            }
            let fallback = outcome.requests.last().unwrap();
            assert_eq!(fallback["tool_choice"], "none");
            assert!(fallback["tools"].as_array().is_none_or(Vec::is_empty));
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            assert!(outcome.tool_calls.is_empty());
            assert!(outcome.stream.contains("Sourced briefing."));
            assert!(!outcome.stream.contains("PRIVATE_PREAMBLE"));
        }
    }

    #[tokio::test]
    async fn standalone_html_can_correct_malformed_and_invalid_arguments_without_repeating_reads() {
        let preview = "sandbox_html_response_tool";
        let mut scripts = vec![completed(vec![call("evidence", "clock", "{}")])];
        for (i, arguments) in ["{", "{", "{}", "{}", "{}"].iter().enumerate() {
            scripts.push(completed(vec![call(
                &format!("bad{i}"),
                preview,
                arguments,
            )]));
        }
        scripts.push(completed(vec![call(
            "fixed",
            preview,
            r#"{"file_path":"index.html"}"#,
        )]));
        scripts.push(completed(vec![text("Page received.")]));
        let outcome = run(
            json!({"clock":{"_type":"current_datetime"},
                "sandbox_html_response_tool":{"_type":"sandbox_html_response"}}),
            json!({"tools":["clock",preview]}),
            "Show the staged HTML page",
            scripts,
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 8);
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(
            outcome.tool_calls[0]["arguments"]["file_path"],
            "index.html"
        );
        for request in &outcome.requests[2..7] {
            assert!(tool_names(request).contains(&preview));
        }
    }

    #[test]
    fn only_renderer_validation_errors_report_a_correction_budget() {
        let feedback = json!({"passed":false, "terminal":false,
            "attempts_remaining":1, "failure_type":"validation"});
        for remaining in 0..=5 {
            let mut actionable = feedback.clone();
            actionable["attempts_remaining"] = json!(remaining);
            assert_eq!(
                renderer_attempts_remaining(&actionable.to_string()),
                Some(remaining)
            );
        }
        for (key, value) in [
            ("attempts_remaining", json!(null)),
            ("attempts_remaining", json!(-1)),
            ("attempts_remaining", json!("1")),
            ("terminal", json!(true)),
            ("passed", json!(true)),
            ("failure_type", json!("resource")),
        ] {
            let mut other = feedback.clone();
            other[key] = value;
            assert_eq!(renderer_attempts_remaining(&other.to_string()), None);
        }
        assert_eq!(renderer_attempts_remaining("Tool transport failed"), None);
    }

    #[tokio::test]
    async fn malformed_renderer_only_forces_a_renderer_retry_with_daily_summary_evidence() {
        for (query, has_evidence) in [
            ("Prepare my daily briefing", false),
            ("Check the time", true),
        ] {
            let mut scripts = Vec::new();
            if has_evidence {
                scripts.push(completed(vec![call("evidence", "clock", "{}")]));
            }
            scripts.push(completed(vec![call("broken", BRIEFING_RENDERER, "{")]));
            if has_evidence {
                // A regular chat may correct the batch once without forcing a renderer.
                scripts.push(completed(vec![call(
                    "still_broken",
                    BRIEFING_RENDERER,
                    "{",
                )]));
            }
            let count = scripts.len();
            let outcome = run_with_retries(
                json!({"clock":{"_type":"current_datetime"}, "briefing_renderer_tool":{"_type":"briefing_renderer"}}),
                json!({"tools":["clock", BRIEFING_RENDERER],"daily_summary_final_tools":[BRIEFING_RENDERER]}),
                query, scripts, 2,
            ).await;
            assert!(outcome.result.is_err());
            assert_eq!(outcome.requests.len(), count);
            assert_eq!(outcome.requests.last().unwrap()["tool_choice"], "auto");
            assert!(outcome.tool_calls.is_empty());
        }
    }

    #[tokio::test]
    async fn briefing_object_and_encoded_object_reach_executor_once_with_same_arguments() {
        let edition = json!({"format":"daily-daedalus/v1", "description":"Fixture 雪🌲"});
        for argument in [edition.clone(), json!(edition.to_string())] {
            let outcome = run(
                json!({"briefing_renderer_tool":{"_type":"briefing_renderer"}}),
                json!({"tools":["briefing_renderer_tool"]}),
                "Prepare my daily briefing",
                vec![
                    completed(vec![call(
                        "render",
                        "briefing_renderer_tool",
                        &json!({"edition":argument}).to_string(),
                    )]),
                    completed(vec![text("Rendered edition received.")]),
                ],
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 2);
            assert_eq!(outcome.tool_calls.len(), 1);
            assert_eq!(
                outcome.tool_calls[0]["arguments"],
                json!({"edition":edition})
            );
            assert_eq!(
                outcome
                    .stream
                    .matches("Function Start: briefing_renderer_tool")
                    .count(),
                1
            );
            assert!(
                !outcome.requests[1]
                    .to_string()
                    .contains("invalid_tool_batch")
            );
        }
    }

    #[tokio::test]
    async fn briefing_feed_and_web_batches_are_independent_in_either_order() {
        let feeds = json!([
            {"query":"Wildlife rulings","feed_scope":"aldf"},
            {"query":"Energy policy","feed_scope":"nyfocus"}
        ]);
        let topics = json!(["Local", "Birds", "Music", "Science fiction", "Engineering"]);
        for web_first in [false, true] {
            let mut batch = vec![
                call(
                    "feeds",
                    "curated_feed_search_tool",
                    r#"{"mode":"discover","queries":[{"query":"generic"}]}"#,
                ),
                call("web", "perplexity_search_tool", r#"{"query":"generic"}"#),
            ];
            if web_first {
                batch.reverse();
            }
            let outcome = run_scripted(
                // Both searches use the HTTP fixture, never an external service.
                json!({"lookup_tool":{"_type":"webscrape"},"curated_feed_search_tool":{"_type":"rss_feed"},
                    "perplexity_search_tool":{"_type":"webscrape"}}),
                json!({"tools":["lookup_tool","curated_feed_search_tool","perplexity_search_tool"],
                    "daily_summary_discovery_queries":topics, "daily_summary_feed_queries":feeds}),
                "Fetch my daily summary",
                vec![
                    completed(vec![call("skill","lookup_tool",r#"{"query":"fixture skill"}"#)]),
                    completed(batch),
                    completed(vec![text("Done.")]),
                ],
                json!({}), None, json!({})
            ).await;
            outcome.result.unwrap();
            assert_eq!(outcome.tool_calls.len(), 3, "{}", outcome.stream);
            let searches: Vec<_> = outcome.tool_calls[1..]
                .iter()
                .map(|c| &c["arguments"])
                .collect();
            assert!(
                searches.iter().any(|args| args["queries"] == feeds),
                "{searches:?}"
            );
            assert!(
                searches.iter().any(|args| args["query"] == topics),
                "{searches:?}"
            );
        }
    }

    #[tokio::test]
    async fn briefing_research_and_backup_when_even_text_synthesis_stalls() {
        // Use the fixture HTTP peer for the weather receipt as well. The native
        // NWS client validates real coordinates and must not contact a live service.
        let outcome=run_scripted(
            json!({"lookup_tool":{"_type":"webscrape"},"source_verifier_tool":{"_type":"source_verifier"},
            "curated_feed_search_tool":{"_type":"rss_feed"},"nws_weather_tool":{"_type":"webscrape"}}),
            json!({"tools":["lookup_tool","curated_feed_search_tool","source_verifier_tool","nws_weather_tool"],
                "daily_summary_discovery_queries":["Local","Birds","Music","Science fiction","Engineering"]}),
            "Fetch my daily summary",
            vec![
            completed(vec![call("skill","lookup_tool",r#"{"query":"fixture skill"}"#)]),
            completed(vec![call("plan","source_verifier_tool",r#"{"operation":"plan_sources","research_question":"PRIVATE_LEAGUE","disabled_sources_json":"[\"perplexity_search\"]"}"#)]),
            completed(vec![call("feeds","curated_feed_search_tool",r#"{"mode":"discover","queries":[{"query":"GPU scheduling","feed_scope":"huggingface"}],"top_k":2}"#)]),
            completed(vec![call("weather","nws_weather_tool",r#"{"query":"fixture weather"}"#)]),
            None,None],json!({"request_timeout":1,"max_retries":0}),None,json!({})
        ).await;
        assert_eq!(outcome.tool_calls.len(), 4, "{}", outcome.stream);
        outcome.result.unwrap();
        let plan = &outcome.tool_calls[1]["arguments"];
        assert!(!plan.to_string().contains("PRIVATE_LEAGUE"));
        assert!(plan["research_question"].as_str().unwrap().contains("news"));
        assert_eq!(plan["disabled_sources_json"], r#"["perplexity_search"]"#);
        assert_eq!(
            outcome.tool_calls[2]["arguments"],
            json!({"mode":"discover","queries":[{"query":"GPU scheduling","feed_scope":"huggingface"}],"top_k":2})
        );
        assert_eq!(outcome.requests.len(), 6);
        assert_eq!(outcome.requests[5]["tool_choice"], "none");
        assert!(outcome.stream.contains("National Weather Service forecast"));
        assert!(outcome.stream.contains("Snow, 36°F"));
    }

    #[tokio::test]
    async fn post_tool_responses_can_buffer_reasoning_before_the_answer() {
        let mut delayed = completed(vec![text("The meeting starts at noon.")]).unwrap();
        delayed.insert(
            1,
            json!({"type":"response.in_progress","response":delayed[0]["response"]}),
        );
        delayed.insert(2, json!({"__pause_ms":1400}));
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Check the time and explain the schedule.",
            vec![completed(vec![call("now", "clock", "{}")]), Some(delayed)],
            json!({"request_timeout":1,"max_retries":0}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 2);
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert_eq!(
            outcome
                .stream
                .matches("The meeting starts at noon.")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn post_tool_grace_excludes_silent_start_and_visible_text() {
        for pause_at in [0, 3] {
            let mut events = completed(vec![text("First part.")]).unwrap();
            events.insert(pause_at, json!({"__pause_ms":1500}));
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                "Check the time and explain the schedule.",
                vec![
                    completed(vec![call("now", "clock", "{}")]),
                    Some(events),
                    completed(vec![text("Recovered.")]),
                ],
                json!({"request_timeout":1,"max_retries":1}),
                None,
                json!({}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.requests.len(), 3);
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            assert_eq!(outcome.stream.contains("First part."), pause_at == 3);
            assert!(outcome.stream.contains("Recovered."));
        }
    }

    #[tokio::test]
    async fn post_tool_open_stream_still_times_out_without_repeating_the_tool() {
        let mut stalled = completed(vec![]).unwrap();
        stalled.truncate(1);
        stalled.push(json!({"__stall":true}));
        let outcome = tokio::time::timeout(
            Duration::from_secs(6),
            run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                "Check the time and explain the schedule.",
                vec![
                    completed(vec![call("now", "clock", "{}")]),
                    Some(stalled),
                    completed(vec![text("Recovered.")]),
                ],
                json!({"request_timeout":1,"max_retries":1}),
                None,
                json!({}),
            ),
        )
        .await
        .expect("an open but stalled response must time out");
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 3);
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert!(outcome.stream.contains("Recovered."));
    }

    #[tokio::test]
    async fn briefing_open_stream_grace_and_exhausted_retry_preserve_completed_reads() {
        let mut delayed = completed(vec![text("New edition.")]).unwrap();
        delayed.insert(1, json!({"__pause_ms":1400}));
        let mut silent = delayed[..1].to_vec();
        silent.push(json!({"__stall":true}));
        for recover in [false, true] {
            let mut scripts = vec![completed(vec![call("evidence", "clock", "{}")])];
            if recover {
                scripts.extend([
                    Some(silent.clone()),
                    Some(silent.clone()),
                    completed(vec![text("Sourced text edition.")]),
                ]);
            } else {
                scripts.push(Some(delayed.clone()));
            }
            let outcome = run_scripted(
                clocks(),
                json!({"tools":["clock"]}),
                "Prepare my daily briefing",
                scripts,
                json!({"request_timeout":1,"max_retries":1}),
                None,
                json!({}),
            )
            .await;
            outcome.result.unwrap();
            assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
            assert_eq!(outcome.requests.len(), if recover { 4 } else { 2 });
            if recover {
                let last = outcome.requests.last().unwrap();
                assert_eq!(last["tool_choice"], "none");
                assert!(last["tools"].as_array().is_none_or(Vec::is_empty));
                assert!(last["input"].to_string().contains("evidence"));
                assert!(outcome.stream.contains("Sourced text edition."));
            } else {
                assert!(outcome.stream.contains("New edition."));
            }
        }
    }

    #[tokio::test]
    async fn briefing_fallback_uses_the_configured_synthesis_deadline() {
        let mut scripts: Vec<_> = (1..=6)
            .map(|id| completed(vec![call(&format!("bad{id}"), BRIEFING_RENDERER, "{}")]))
            .collect();
        // The text-only synthesis attempt never answers.
        scripts.push(None);
        let started = Instant::now();
        let outcome = run(
            json!({"briefing_renderer_tool":{"_type":"briefing_renderer"}}),
            json!({"tools":["briefing_renderer_tool"],
                "daily_summary_synthesis_retry_timeout_seconds":1}),
            "Prepare my daily briefing",
            scripts,
        )
        .await;
        let error = outcome.result.unwrap_err();
        assert_eq!(error.root_cause().to_string(), "Model request timed out");
        assert_eq!(outcome.requests.len(), 7);
        assert_eq!(outcome.requests[6]["tool_choice"], "none");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "fallback ignored its configured deadline: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn empty_continuation_after_interrupted_answer_completes_the_run() {
        // The first stream delivers the whole answer, then ends before its
        // terminal event. The resumed attempt has nothing left to add.
        let mut interrupted = completed(vec![text("Complete answer.")]).unwrap();
        interrupted.truncate(3);
        let outcome = run_with_retries(
            clocks(),
            json!({"tools":["clock"]}),
            "Summarize the plan.",
            vec![Some(interrupted), completed(vec![])],
            1,
        )
        .await;
        assert_eq!(outcome.requests.len(), 2);
        assert!(
            outcome.requests[1]["input"]
                .to_string()
                .contains("previous model stream was interrupted")
        );
        outcome.result.unwrap();
        assert_eq!(outcome.stream.matches("Complete answer.").count(), 1);
        assert!(outcome.stream.contains("\"finish_reason\":\"stop\""));
        assert!(!outcome.stream.contains("event: error"));
    }

    fn usage_event(stream: &str) -> Value {
        let payload = stream
            .split("\n\n")
            .find_map(|frame| frame.strip_prefix("event: usage\ndata: "))
            .expect("missing usage event");
        serde_json::from_str(payload).unwrap()
    }

    #[tokio::test]
    async fn generation_progress_renews_idle_without_reporting_tokens_or_answer_text() {
        let mut events = completed(vec![text("Final answer.")]).unwrap();
        events.splice(
            1..1,
            [
                json!({"__pause_ms":650}),
                json!({"type":"daedalus.generation","output_tokens":15}),
                json!({"__pause_ms":650}),
                json!({"type":"daedalus.generation","output_tokens":24}),
                json!({"__pause_ms":650}),
            ],
        );
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Write a reply.",
            vec![Some(events)],
            json!({"model_name":"daedalus","request_timeout":1}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 1);
        assert_eq!(outcome.headers[0]["x-daedalus-progress"], "1");
        assert_eq!(visible_content(&outcome.stream), "Final answer.");
        assert!(!outcome.stream.contains("daedalus.generation"));
        let usage = usage_event(&outcome.stream);
        assert_eq!(usage["reported_output_tokens"], 1);
        assert_eq!(usage["output_tokens"], 1);
    }

    #[tokio::test]
    async fn generation_progress_ignores_stale_counters_and_restarts_on_retry() {
        let mut stale = completed(vec![text("Should time out.")]).unwrap();
        stale.splice(
            1..1,
            [
                json!({"type":"daedalus.generation","output_tokens":100}),
                json!({"__pause_ms":650}),
                json!({"type":"daedalus.generation","output_tokens":100}),
                json!({"type":"daedalus.generation","output_tokens":99}),
                json!({"type":"daedalus.generation","output_tokens":0}),
                json!({"type":"daedalus.generation","output_tokens":-1}),
                json!({"type":"daedalus.generation","output_tokens":null}),
                json!({"type":"daedalus.generation","output_tokens":"101"}),
                json!({"type":"daedalus.generation","output_tokens":102.0}),
                json!({"type":"daedalus.generation","output_tokens":103,"extra":true}),
                json!({"type":"daedalus.generation","output_tokens":4294967296_u64}),
                json!({"__pause_ms":650}),
            ],
        );
        let mut retry = completed(vec![text("Recovered.")]).unwrap();
        retry.splice(
            1..1,
            [
                json!({"__pause_ms":650}),
                json!({"type":"daedalus.generation","output_tokens":1}),
                json!({"__pause_ms":650}),
            ],
        );
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"],"model_profiles":["low"]}),
            "Write a reply.",
            vec![Some(stale), Some(retry)],
            json!({"model_name":"daedalus","request_timeout":1,"max_retries":1}),
            None,
            json!({"additional_props":{"model_profile":"low"}}),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 2);
        assert_eq!(visible_content(&outcome.stream), "Recovered.");
        let usage = usage_event(&outcome.stream);
        assert_eq!(usage["reported_output_tokens"], 1);
        assert_eq!(usage["reported_output_usage_calls"], 1);
        assert!(usage["output_tokens"].is_null());
    }

    #[tokio::test]
    async fn model_timeout_resets_while_the_response_keeps_streaming() {
        let parts = [
            "One ", "two ", "three ", "four ", "five ", "six ", "seven ", "eight.",
        ];
        let started = Instant::now();
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Summarize the plan.",
            vec![paced(&parts, 300, false)],
            json!({"request_timeout":1}),
            None,
            json!({}),
        )
        .await;
        outcome.result.unwrap();
        // The healthy response streamed for longer than request_timeout.
        assert!(started.elapsed() >= Duration::from_secs(2));
        assert_eq!(outcome.requests.len(), 1);
        assert!(outcome.stream.contains("eight."));
        assert!(!outcome.stream.contains("event: error"));
    }

    #[tokio::test]
    async fn stalled_model_stream_times_out_and_is_retried() {
        let started = Instant::now();
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Summarize the plan.",
            vec![
                // Text arrives, then the stream goes silent.
                paced(&["Partial "], 0, true),
                // No response headers or events at all.
                None,
                completed(vec![text("rest.")]),
            ],
            json!({"request_timeout":1, "max_retries":2}),
            None,
            json!({}),
        )
        .await;
        let elapsed = started.elapsed();
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 3);
        assert!(
            outcome.requests[1]["input"]
                .to_string()
                .contains("previous model stream was interrupted")
        );
        assert_eq!(outcome.stream.matches("Partial ").count(), 1);
        assert!(outcome.stream.contains("rest."));
        assert!(
            elapsed >= Duration::from_secs(2) && elapsed < Duration::from_secs(10),
            "each silent attempt ends after its inactivity timeout: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn steering_during_a_retry_starts_a_fresh_response() {
        let mut interrupted = completed(vec![text("Partial answer.")]).unwrap();
        interrupted.truncate(3);
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"]}),
            "Summarize the plan.",
            // The retry stalls until steering interrupts it; the steered
            // response is empty.
            vec![Some(interrupted), None, completed(vec![])],
            json!({"max_retries":1}),
            Some((2, "Use the other plan.")),
            json!({}),
        )
        .await;
        assert_eq!(outcome.requests.len(), 3);
        assert!(
            outcome.requests[1]["input"]
                .to_string()
                .contains("previous model stream was interrupted")
        );
        let steered = outcome.requests[2]["input"].to_string();
        assert!(steered.contains("Use the other plan."));
        assert!(
            !steered.contains("previous model stream was interrupted"),
            "new direction must not ask to continue the interrupted answer"
        );
        let error = outcome.result.unwrap_err();
        assert_eq!(
            error.root_cause().to_string(),
            "Model completed without an answer"
        );
    }

    fn summary_schema() -> Value {
        json!({"autonomy_output_schema":{
            "type":"object","properties":{"summary":{"type":"string"}},
            "required":["summary"],"additionalProperties":false}})
    }

    #[tokio::test]
    async fn last_round_completion_survives_a_transient_model_failure() {
        let tool = crate::autonomy_output::TOOL;
        let result = json!({"summary":"The time was read."});
        let mut interrupted = completed(vec![call("partial", tool, &result.to_string())]).unwrap();
        interrupted.truncate(3);
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"],"max_iterations":2}),
            "Check the time and finish.",
            vec![
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("The time was read.")]),
                Some(interrupted),
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({"max_retries":1}),
            None,
            summary_schema(),
        )
        .await;
        assert_eq!(
            outcome.requests.len(),
            4,
            "the completion round was not retried"
        );
        outcome.result.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
    }

    #[tokio::test]
    async fn last_round_completion_keeps_its_argument_correction() {
        let tool = crate::autonomy_output::TOOL;
        let result = json!({"summary":"The time was read."});
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"],"max_iterations":2}),
            "Check the time and finish.",
            vec![
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("The time was read.")]),
                completed(vec![call("invalid", tool, r#"{"summary":42}"#)]),
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({}),
            None,
            summary_schema(),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 4);
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
    }

    #[tokio::test]
    async fn steering_during_the_last_round_completion_still_submits() {
        let tool = crate::autonomy_output::TOOL;
        let result = json!({"summary":"Used the second source."});
        let outcome = run_scripted(
            clocks(),
            json!({"tools":["clock"],"max_iterations":2}),
            "Check the time and finish.",
            vec![
                completed(vec![call("read", "clock", "{}")]),
                completed(vec![text("The time was read.")]),
                // The completion round stalls until steering interrupts it.
                None,
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({}),
            Some((3, "Mention the second source.")),
            summary_schema(),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 4);
        assert!(
            outcome.requests[3]["input"]
                .to_string()
                .contains("Mention the second source.")
        );
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
    }

    #[tokio::test]
    async fn a_terminal_artifact_on_the_last_round_still_gets_its_completion_round() {
        let tool = crate::autonomy_output::TOOL;
        let result = json!({"summary":"The artifact was validated."});
        let outcome = run_scripted(
            json!({"lookup_tool":{"_type":"webscrape"}}),
            json!({"tools":["lookup_tool"],"max_iterations":1}),
            "Produce the artifact and finish.",
            vec![
                completed(vec![call(
                    "render",
                    "lookup_tool",
                    "{\"query\":\"artifact\"}",
                )]),
                completed(vec![call("finish", tool, &result.to_string())]),
            ],
            json!({}),
            None,
            summary_schema(),
        )
        .await;
        outcome.result.unwrap();
        assert_eq!(outcome.requests.len(), 2);
        assert_eq!(tool_names(&outcome.requests[1]), vec![tool]);
        assert_eq!(outcome.tool_calls.len(), 1, "research must not be replayed");
        assert_eq!(
            serde_json::from_str::<Value>(&visible_content(&outcome.stream)).unwrap(),
            result
        );
    }

    #[tokio::test]
    async fn valid_siblings_of_a_tool_with_exhausted_corrections_still_execute() {
        let outcome = run(
            clocks(),
            json!({"tools":["clock","calendar_clock"]}),
            "What time is it?",
            vec![
                completed(vec![call("bad1", "clock", r#"{"extra":1}"#)]),
                completed(vec![
                    call("bad2", "clock", r#"{"extra":2}"#),
                    call("good", "clock", "{}"),
                ]),
                completed(vec![text("Done.")]),
            ],
        )
        .await;
        outcome.result.unwrap();
        let input = outcome.requests[2]["input"].as_array().unwrap();
        let output = |id: &str| {
            input
                .iter()
                .find(|item| item["call_id"] == id && item["type"] == "function_call_output")
                .unwrap()
                .to_string()
        };
        // The valid call ran; only the invalid one carries the correction
        // outcome, and nothing claims a repeated identical failure.
        assert!(!output("good").contains("error"), "{}", output("good"));
        assert!(output("bad2").contains("repeated invalid arguments have been disabled"));
        assert!(
            !input
                .iter()
                .any(|item| item.to_string().contains("failed the same way"))
        );
        assert_eq!(outcome.stream.matches("Function Start: clock").count(), 1);
        assert_eq!(tool_names(&outcome.requests[2]), vec!["calendar_clock"]);
    }

    #[tokio::test]
    async fn a_required_tool_disabled_by_the_loop_guard_fails_explicitly() {
        let outcome = run_scripted(
            lookup_and_clock(),
            json!({"tools":["lookup_tool","clock"],
                "loop_guard":{"enabled":true,"repeated_error_limit":2}}),
            "Look it up",
            vec![
                completed(vec![call("f1", "lookup_tool", "{\"query\":\"fail\"}")]),
                completed(vec![call("f2", "lookup_tool", "{\"query\":\"fail\"}")]),
                completed(vec![text("Made up answer.")]),
            ],
            json!({}),
            None,
            json!({"tool_choice":{"type":"function","function":{"name":"lookup_tool"}}}),
        )
        .await;
        let error = outcome.result.unwrap_err();
        assert_eq!(
            error.root_cause().to_string(),
            "Required tool did not complete successfully"
        );
        assert_eq!(outcome.requests.len(), 2);
        assert!(!outcome.stream.contains("Made up answer."));
    }
}
