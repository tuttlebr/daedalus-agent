//! The only side of the pipe with authority. Requests carry no target URL,
//! user ID, credentials, policy, environment or executable.
use super::connectors::{Connectors, Isolated};
use super::{
    Agent, Arc, CHUNK, Context, HashMap, MAX_FRAME, Mutex, Ordering, Reply, Request, Result, Start,
    Value, bail, ensure, json, mpsc,
};
use crate::{
    agent::{ModelConfig, ToolOutcome},
    autonomy_policy::Task,
    preparation::Preparation,
    provider::TaskRoute,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{
    StreamExt,
    future::{Either, Ready, ready},
};
use rig_core::completion::ToolDefinition;
use std::{collections::HashSet, path::Path, time::Duration};
use tonic::transport::{Certificate, ClientTlsConfig, Endpoint};
use tracing::Instrument;

#[derive(Clone, prost::Message)]
struct Chunk {
    #[prost(bytes = "vec", tag = "1")]
    value: Vec<u8>,
}

type Sender = mpsc::Sender<(u64, Reply)>;

// Select by field. A serialized Preparation or expanded YAML would include
// provider keys, connector endpoints and the credentials of other tools.
fn project(source: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|k| source.get(*k).map(|v| ((*k).to_owned(), v.clone())))
            .collect(),
    )
}
fn worker_config(raw: &Value) -> Value {
    let mut config = json!({"workflow":project(&raw["workflow"],&[
        "context_management_enabled","context_model_edits_enabled","tool_output_compaction_enabled",
        "tool_output_compaction_min_chars","tool_output_compaction_max_items","tool_output_compaction_min_savings_chars",
        "tool_output_compaction_max_ratio","tool_output_compaction_max_original_chars","tool_output_cache_ttl_seconds",
        "daily_summary_feed_queries","daily_summary_discovery_queries"
    ]),"functions":{},"function_groups":{}});
    for (name, f) in raw["functions"].as_object().into_iter().flatten() {
        config["functions"][name] = project(f, &["_type", "max_edition_bytes"]);
    }
    for (name, g) in raw["function_groups"].as_object().into_iter().flatten() {
        let mut group = project(g, &["_type", "include", "exclude", "approval_policy"]);
        for (tool, value) in g["tool_overrides"].as_object().into_iter().flatten() {
            group["tool_overrides"][tool] = project(value, &["approval_policy"]);
        }
        config["function_groups"][name] = group;
    }
    config
}

#[derive(Default)]
struct Authority {
    tools: HashMap<String, Arc<jsonschema::Validator>>,
    task: Option<Task>,
    calls: usize,
    mutations: HashSet<String>,
    backups: HashSet<String>,
    pending: HashMap<String, String>,
    document: Option<String>,
    approval: Option<String>,
}
impl Authority {
    // Only the host's own tool results can authorize a delivery or a prompt.
    // Parse the entire frame so an extra SSE field cannot change its meaning.
    fn check_frame(&mut self, frame: &str) -> Result<()> {
        if frame.starts_with(": ") || frame.starts_with("intermediate_data: ") {
            ensure!(!frame.contains('\n'));
            return Ok(());
        }
        let (kind, data) = frame
            .strip_prefix("event: ")
            .and_then(|s| s.split_once("\ndata: "))
            .context("invalid worker event")?;
        ensure!(!data.contains('\n'));
        let value: Value = serde_json::from_str(data)?;
        // Compatibility clients also recognize these aliases on message events.
        ensure!(
            value.is_object()
                && ["event_type", "type", "event"]
                    .iter()
                    .all(|k| value[*k] != "oauth_required"),
            "unexpected authorization prompt"
        );
        let (receipt, key) = match kind {
            "message"
            | "response_snapshot"
            | "usage"
            | "steering"
            | "autonomy_report_correction" => return Ok(()),
            "autonomy_document" => (&mut self.document, "content"),
            "mcp_approval_required" => (&mut self.approval, "marker"),
            _ => bail!("unexpected worker event"),
        };
        let content = value[key].as_str().context("missing result")?;
        ensure!(
            receipt.take() == Some(crate::authorization::hash(content)),
            "unrecognized tool result"
        );
        Ok(())
    }
    fn initial_menu(&mut self, body: &Value, tools: &mut Vec<ToolDefinition>) -> Result<()> {
        if body["tool_choice"] == "none" {
            tools.clear();
        }
        self.authorize_menu(tools)
    }

    fn authorize_menu(&mut self, tools: &mut Vec<ToolDefinition>) -> Result<()> {
        if let Some(task) = &self.task {
            task.scope_tools(tools);
        }
        self.add(tools)
    }
    fn add(&mut self, tools: &[ToolDefinition]) -> Result<()> {
        for tool in tools {
            self.tools
                .entry(tool.name.clone())
                .or_insert(crate::tool_contracts::validator(&tool.parameters)?);
        }
        Ok(())
    }
    fn admit(&mut self, name: &str, arguments: &Value) -> Result<()> {
        ensure!(
            arguments.is_object()
                && arguments.get("approval_token").is_none()
                && self
                    .tools
                    .get(name)
                    .is_some_and(|schema| schema.is_valid(arguments)),
            "unavailable tool"
        );
        if let Some(task) = &self.task {
            ensure!(task.allows(name, arguments) && self.calls < task.max_tool_calls);
            if let Some(target) = Task::patch_target(name, arguments) {
                ensure!(self.backups.contains(&target));
            }
            if Task::mutation(name, arguments) {
                ensure!(self.mutations.insert(format!(
                    "{name}:{}",
                    crate::authorization::canonical(arguments)?.1
                )));
            }
        }
        self.calls += 1;
        Ok(())
    }
    fn complete(&mut self, name: &str, args: &Value, outcome: &mut ToolOutcome) -> Result<()> {
        if outcome.terminal {
            match outcome.terminal_reason.as_str() {
                "validated_artifact"
                    if !outcome.is_error
                        && matches!(
                            name,
                            crate::tool_contracts::BRIEFING_RENDERER
                                | crate::tool_contracts::SANDBOX_HTML
                        )
                        && self.task.as_ref().is_some_and(|t| t.kind == "automation") =>
                {
                    self.document = Some(crate::authorization::hash(&outcome.content));
                }
                "mcp_approval_required" if self.task.is_none() => {
                    self.approval = Some(crate::authorization::hash(&outcome.content));
                }
                _ => {}
            }
        }
        if outcome.is_error || outcome.terminal {
            outcome.tools.clear();
            return Ok(());
        }
        if self.task.is_some() {
            if let Some((target, location)) = Task::backup_target(name, args) {
                self.pending.insert(location, target);
            }
            if let Some(location) = Task::backup_read(name, args)
                && let Some(target) = self.pending.remove(&location)
            {
                self.backups.insert(target);
            }
        }
        self.authorize_menu(&mut outcome.tools)
    }
}

// The provider has ambient authority too. Accept only the streaming requests
// the Agent produces. A worker cannot request a provider-side connector,
// attach a stored conversation, or ask a provider to fetch a file or URL.
fn check_model_request(body: &Value, responses: bool) -> Result<()> {
    let fields = body.as_object().context("model request required")?;
    let messages = if responses { "input" } else { "messages" };
    for key in fields.keys() {
        ensure!(
            key == messages
                || matches!(
                    key.as_str(),
                    "model"
                        | "stream"
                        | "user"
                        | "store"
                        | "tools"
                        | "tool_choice"
                        | "parallel_tool_calls"
                        | "temperature"
                        | "max_tokens"
                        | "max_output_tokens"
                        | "stream_options"
                        | "truncation"
                        | "instructions"
                ),
            "unexpected model request field"
        );
    }
    if let Some(tools) = body.get("tools") {
        for tool in tools.as_array().context("invalid model tools")? {
            ensure!(tool["type"] == "function", "provider tool unavailable");
        }
    }
    if let Some(choice) = body.get("tool_choice") {
        ensure!(
            matches!(choice.as_str(), Some("auto" | "none" | "required"))
                || choice["type"] == "function",
            "invalid model tool choice"
        );
    }
    for item in body[messages].as_array().context("invalid model input")? {
        ensure!(
            item.is_object()
                && (item.get("type").is_none()
                    || matches!(
                        item["type"].as_str(),
                        Some("message" | "function_call" | "function_call_output" | "reasoning")
                    )),
            "unexpected model item"
        );
        for key in ["content", "output"] {
            if let Some(parts) = item[key].as_array() {
                for part in parts {
                    ensure!(
                        matches!(
                            part["type"].as_str(),
                            Some(
                                "text"
                                    | "input_text"
                                    | "output_text"
                                    | "reasoning_text"
                                    | "refusal"
                            )
                        ),
                        "unexpected model content"
                    );
                }
            }
        }
    }
    Ok(())
}

enum Services {
    Legacy(Arc<Preparation>),
    Isolated(Connectors),
}

struct Host {
    http: reqwest::Client,
    tools_url: String,
    headers: http::HeaderMap,
    events: crate::events::Events,
    handle: Arc<crate::control::RunHandle>,
    services: Services,
    model: ModelConfig,
    task_route: TaskRoute,
    authority: Mutex<Authority>,
    replies: Sender,
}

impl Host {
    async fn send(&self, id: u64, reply: Reply) -> Result<()> {
        self.replies
            .send((id, reply))
            .await
            .map_err(|_| anyhow::anyhow!("worker disconnected"))
    }
    async fn invoke(&self, id: u64, request: Request) -> Result<()> {
        let reply = match request {
            Request::Model { body, .. } => return self.model(id, body).await,
            Request::Archive(content) => {
                let Services::Legacy(p) = &self.services else {
                    return self.send(id, Reply::Value(json!(false))).await;
                };
                ensure!(content.len() <= p.outputs.settings.max_original.saturating_mul(4));
                let reference = crate::output::reference(&content);
                json!(
                    p.outputs
                        .persist(&self.handle.user, &content, &reference)
                        .await
                )
            }
            Request::Validate(value) => {
                ensure!(matches!(self.services, Services::Legacy(_)));
                let kind = self
                    .authority
                    .lock()
                    .unwrap()
                    .task
                    .as_ref()
                    .context("not an autonomous run")?
                    .kind
                    .clone();
                self.http
                    .post(format!("{}/runtime/v1/autonomy/validate", self.tools_url))
                    .query(&[("task_kind", kind)])
                    .headers(self.headers.clone())
                    .json(&value)
                    .timeout(Duration::from_secs(10))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?
            }
            Request::Tool {
                name,
                arguments,
                mut context,
            } => {
                {
                    let mut auth = self.authority.lock().unwrap();
                    auth.admit(&name, &arguments)?;
                    ensure!(context.is_object());
                    context["autonomy_output"] = json!(false);
                    if let Some(tools) = context["available_tools"].as_array_mut() {
                        tools.retain(|t| t.as_str().is_some_and(|s| auth.tools.contains_key(s)));
                    }
                }
                self.handle
                    .metrics
                    .tool_calls
                    .fetch_add(1, Ordering::Relaxed);
                let started = std::time::Instant::now();
                tracing::info!(
                    event = "tool_call_started",
                    tool = crate::logging::label(&name)
                );
                let mut result = match &self.services {
                    Services::Isolated(client) => client.invoke(&name, &arguments).await,
                    Services::Legacy(p) => {
                        Agent::tool_response(
                            self.http.clone(),
                            self.headers.clone(),
                            format!("{}/runtime/v1/tools/call", self.tools_url),
                            self.events.clone(),
                            (&name, &arguments),
                            Some(p.clone()),
                            context,
                        )
                        .await?
                    }
                };
                tracing::info!(
                    event = "tool_call_finished",
                    tool = crate::logging::label(&name),
                    is_error = result.is_error,
                    elapsed_ms = started.elapsed().as_millis() as u64
                );
                self.authority
                    .lock()
                    .unwrap()
                    .complete(&name, &arguments, &mut result)?;
                serde_json::to_value(result)?
            }
            _ => bail!("unexpected worker operation"),
        };
        self.send(id, Reply::Value(reply)).await
    }

    async fn model(&self, id: u64, mut body: Value) -> Result<()> {
        let model = body["model"].as_str().context("model required")?.to_owned();
        ensure!(
            model == self.model.model_name && body["stream"] == true,
            "invalid model request"
        );
        check_model_request(&body, self.model.api_type == "responses")?;
        let run = &self.events.run_id;
        let user = &self.handle.user;
        let conversation = &self.handle.conversation;
        let session = crate::provider::cache_affinity_key(user, conversation, run);
        let call = self
            .handle
            .metrics
            .model_calls
            .fetch_add(1, Ordering::Relaxed)
            + 1;
        let correlation = crate::provider::model_call_id(run, call);
        let path = if self.model.api_type == "responses" {
            "responses"
        } else {
            "chat/completions"
        };
        body["user"] = json!(session);
        body["store"] = json!(false);
        let mut request = self
            .http
            .post(format!(
                "{}/{path}",
                self.model.base_url.trim_end_matches('/')
            ))
            .bearer_auth(&self.model.api_key)
            .header("x-switchyard-session-id", &session)
            .header("x-switchyard-request-id", &correlation)
            .header("x-request-id", &correlation)
            .header("accept", "text/event-stream")
            .json(&body);
        // Only echo Switchyard's own receipt for this run. The worker cannot
        // supply a previous target or change the prepared model.
        let mut headers = http::HeaderMap::new();
        self.task_route.apply(&mut headers);
        if self.model.api_type == "responses" && crate::provider::progress_model(&model) {
            headers.insert(
                crate::provider::PROGRESS_HEADER,
                http::HeaderValue::from_static("1"),
            );
        }
        request = request.headers(headers);
        tracing::info!(event="worker_model_call",correlation_id=%correlation,model_call=call);
        let response = request.send().await?;
        let status = response.status();
        if matches!(self.services, Services::Isolated(_)) {
            ensure!(
                response
                    .headers()
                    .get_all("x-model-router-selected-model")
                    .iter()
                    .all(|selected| selected.as_bytes() == model.as_bytes()),
                "isolated model changed"
            );
        }
        self.task_route.record(status, response.headers());
        let headers = [
            "content-type",
            "x-model-router-selected-model",
            "x-switchyard-context-window",
            "retry-after",
        ]
        .into_iter()
        .filter_map(|key| {
            Some((
                key.to_owned(),
                response.headers().get(key)?.to_str().ok()?.to_owned(),
            ))
        })
        .collect();
        let mut chunks = response.bytes_stream();
        let mut error = Vec::new();
        if !status.is_success() {
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk?;
                ensure!(error.len() + chunk.len() <= 1048576);
                error.extend_from_slice(&chunk);
            }
        }
        self.send(
            id,
            Reply::Head {
                status: status.as_u16(),
                headers,
                error: String::from_utf8_lossy(&error).into_owned(),
            },
        )
        .await?;
        if status.is_success() {
            while let Some(chunk) = chunks.next().await {
                for part in chunk?.chunks(CHUNK) {
                    self.send(id, Reply::Data(STANDARD.encode(part))).await?;
                }
            }
        }
        self.send(id, Reply::End).await
    }
}

// Serialize whole messages in a single writer so concurrent tool completions
// cannot interleave chunks. HTTP/2 flow control bounds queued replies.
async fn write(
    tx: mpsc::Sender<Chunk>,
    start: Start,
    mut rx: mpsc::Receiver<(u64, Reply)>,
) -> Result<()> {
    let mut bytes = serde_json::to_vec(&start)?;
    drop(start);
    loop {
        ensure!(bytes.len() <= MAX_FRAME);
        bytes.push(b'\n');
        for part in bytes.chunks(CHUNK) {
            tx.send(Chunk { value: part.into() })
                .await
                .map_err(|_| anyhow::anyhow!("worker closed"))?;
        }
        let Some(msg) = rx.recv().await else {
            return Ok(());
        };
        bytes = serde_json::to_vec(&msg)?;
    }
}

async fn connect(
    endpoint: &str,
    request_id: &str,
    rx: mpsc::Receiver<Chunk>,
) -> Result<tonic::Streaming<Chunk>> {
    ensure!(endpoint.starts_with("https://"));
    let root = Path::new("/worker-credentials");
    let tls = ClientTlsConfig::new().ca_certificate(Certificate::from_pem(
        tokio::fs::read(root.join("ca.crt")).await?,
    ));
    let key = tokio::fs::read_to_string(root.join("key")).await?;
    ensure!(key.trim().len() >= 64);
    let channel = Endpoint::from_shared(endpoint.to_owned())?
        .tls_config(tls)?
        .connect_timeout(Duration::from_secs(10))
        .connect()
        .await?;
    let mut client = tonic::client::Grpc::new(channel);
    client.ready().await?;
    let mut request = tonic::Request::new(tokio_stream::wrappers::ReceiverStream::new(rx));
    request.metadata_mut().insert("profile", "agent".parse()?);
    request
        .metadata_mut()
        .insert("request-id", request_id.parse()?);
    let mut authorization: tonic::metadata::AsciiMetadataValue =
        format!("Bearer {}", key.trim()).parse()?;
    authorization.set_sensitive(true);
    request
        .metadata_mut()
        .insert("authorization", authorization);
    let path = http::uri::PathAndQuery::from_static("/daedalus.Workers/Exchange");
    Ok(client
        .streaming(request, path, tonic_prost::ProstCodec::default())
        .await?
        .into_inner())
}

fn endpoint() -> Result<Option<String>> {
    match std::env::var("DAEDALUS_AGENT_BOUNDARY").as_deref() {
        Ok("openshell") => Ok(Some(std::env::var("DAEDALUS_WORKER_ENDPOINT")?)),
        Ok("local") | Err(std::env::VarError::NotPresent) => Ok(None),
        _ => bail!("invalid agent execution boundary"),
    }
}

/// A new backend must complete a worker round trip before joining the Service.
/// The probe carries no prompt and cannot call a model or a tool.
pub async fn preflight(rust_preparation: bool, isolated: bool) -> Result<()> {
    let Some(endpoint) = endpoint()? else {
        ensure!(!isolated, "isolated chat requires OpenShell");
        return Ok(());
    };
    ensure!(rust_preparation, "OpenShell requires Rust preparation");
    let (tx, rx) = mpsc::channel(1);
    tx.send(Chunk {
        value: super::PROBE.as_bytes().to_vec(),
    })
    .await?;
    drop(tx);
    let request_id = uuid::Uuid::new_v4().to_string();
    let check = async {
        let mut stream = connect(&endpoint, &request_id, rx).await?;
        let mut result = vec![];
        while let Some(frame) = stream.message().await? {
            result.extend(frame.value);
            ensure!(result.len() <= super::PROBE.len());
        }
        ensure!(result == super::PROBE.as_bytes());
        Ok::<_, anyhow::Error>(())
    };
    tokio::time::timeout(Duration::from_secs(330), check).await??;
    tracing::info!(event="worker_preflight_passed",%request_id);
    Ok(())
}

const DONE: &str = "data: [DONE]\n\n";

// A tool result or model delta can itself describe a terminal event.
fn terminal_message(data: &str) -> bool {
    let Some(payload) = data.strip_prefix("event: message\ndata: ") else {
        return false;
    };
    payload.contains("daedalus_terminal")
        && serde_json::from_str::<Value>(payload)
            .is_ok_and(|v| v["choices"][0]["daedalus_terminal"] == true)
}

// The broker starts a fresh process on receipt of the RPC headers. It may
// withhold its own response headers until the worker sees Start. Keep polling
// the same RPC alongside the writer in that case, without retrying the launch.
async fn prepare_during_launch<P, S, L: Future<Output = Result<S>> + Unpin>(
    preparation: impl Future<Output = Result<P>>,
    mut launch: L,
) -> Result<(P, Either<L, Ready<Result<S>>>)> {
    tokio::pin!(preparation);
    tokio::select! {
        // Reject invalid inputs before allocating a worker.
        biased;
        prepared = &mut preparation => Ok((prepared?, Either::Left(launch))),
        stream = &mut launch => {
            let stream = stream?;
            Ok((preparation.await?, Either::Right(ready(Ok(stream)))))
        }
    }
}

pub async fn dispatch(agent: Agent, body: Value, isolated: Option<Arc<Isolated>>) -> Result<()> {
    let Some(endpoint) = endpoint()? else {
        ensure!(isolated.is_none(), "isolated chat requires OpenShell");
        return agent.run(body).await;
    };
    let id = uuid::Uuid::new_v4().to_string();
    dispatch_worker(agent, body, &endpoint, &id, isolated)
        .await
        .inspect_err(|_| tracing::warn!(event = "worker_failed", request_id = %id))
}

async fn dispatch_worker(
    mut agent: Agent,
    body: Value,
    endpoint: &str,
    id: &str,
    isolated: Option<Arc<Isolated>>,
) -> Result<()> {
    if isolated.is_some() {
        ensure!(
            !agent.handle.autonomy && agent.preparation.is_none(),
            "interactive connector runs only"
        );
    }
    let mut authority = Authority {
        task: Task::parse(&body, agent.handle.autonomy)?,
        ..Default::default()
    };
    let (tx, input) = mpsc::channel(8);
    let launch = async {
        tracing::info!(event="worker_starting",request_id=%id);
        connect(endpoint, id, input).await
    };
    tokio::pin!(launch);
    // Only the authenticated pipe can open early. Nothing is sent to the
    // worker until the host has prepared the run and checked its tool scope.
    let prepare = async {
        if let Some(only) = &isolated {
            let (prepared, connectors) = only
                .prepare(
                    &agent.handle.user,
                    &agent.events.run_id,
                    &agent.handle.conversation,
                    &body,
                )
                .await?;
            Ok((prepared, Services::Isolated(connectors)))
        } else {
            let p = agent
                .preparation
                .clone()
                .context("OpenShell requires Rust preparation")?;
            let prepared = p
                .prepare(&agent.http, &agent.tools_url, &agent.headers, &body)
                .await?;
            Ok((prepared, Services::Legacy(p)))
        }
    };
    let ((mut prepared, services), stream) = prepare_during_launch(prepare, launch).await?;
    authority.initial_menu(&body, &mut prepared.tools)?;
    agent.headers.remove("traceparent");
    agent.headers.remove("tracestate");
    if let Some(telemetry) = agent
        .preparation
        .as_ref()
        .and_then(|p| p.telemetry.as_ref())
    {
        let mut span = telemetry.start(&prepared, &body, agent.handle.autonomy);
        span.boundary(id);
        tracing::info!(event = "telemetry_started", trace_id = %span.trace_id(), request_id = %id);
        agent
            .headers
            .insert("traceparent", crate::telemetry::traceparent(&span));
        *agent.handle.telemetry.lock().await = Some(span);
    }
    let limits = prepared
        .tools
        .iter()
        .map(|t| (t.name.clone(), agent.execution_concurrency(&t.name)))
        .collect();
    let searches = prepared
        .tools
        .iter()
        .filter(|t| {
            agent
                .preparation
                .as_ref()
                .and_then(|p| p.mcp.as_ref())
                .is_some_and(|m| m.is_source_search(&t.name))
        })
        .map(|t| t.name.clone())
        .collect();
    let model = ModelConfig {
        base_url: std::mem::replace(
            &mut prepared.model.base_url,
            "https://broker.invalid/v1".into(),
        ),
        api_key: std::mem::replace(&mut prepared.model.api_key, "broker".into()),
        ..prepared.model.clone()
    };
    let controls = project(
        &body,
        &[
            "autonomy_task",
            "autonomy_output_schema",
            "response_mode",
            "tool_choice",
        ],
    );
    let start = Start {
        prepared,
        body: controls,
        config: match &services {
            Services::Legacy(p) => worker_config(&p.config.raw),
            Services::Isolated(_) => json!({"functions":{}, "function_groups":{}, "workflow":{
                "context_management_enabled":false, "context_model_edits_enabled":false,
                "tool_output_compaction_enabled":false
            }}),
        },
        limits,
        searches,
        autonomy: agent.handle.autonomy,
        fixed_autonomy_model: false,
        run_id: agent.events.run_id.clone(),
        request_id: id.to_owned(),
        scoped: !agent.handle.user.is_empty(),
    };
    let (replies, rx) = mpsc::channel(32);
    let task_route = TaskRoute::new(
        &model.model_name,
        &agent.handle.user,
        &agent.handle.conversation,
        &agent.events.run_id,
    );
    let host = Arc::new(Host {
        http: agent.http,
        tools_url: agent.tools_url,
        headers: agent.headers,
        events: agent.events,
        handle: agent.handle,
        services,
        model,
        task_route,
        authority: Mutex::new(authority),
        replies,
    });
    let writer = write(tx, start, rx);
    let run = async {
        let mut stream = stream.await?;
        let mut pending = Vec::new();
        let mut tasks = tokio::task::JoinSet::new();
        let mut jobs: HashMap<u64, tokio::task::AbortHandle> = HashMap::new();
        let mut steered = 0;
        let mut result: Option<Result<()>> = None;
        let mut terminal = Vec::new();
        loop {
            let chunk = tokio::select! {
                Some(joined) = tasks.join_next(), if !tasks.is_empty() => {
                    match joined {
                        Ok(key) => { jobs.remove(&key); }
                        Err(e) if e.is_cancelled() => (),
                        Err(_) => bail!("worker operation failed"),
                    }
                    continue;
                }
                Some(command) = agent.inbox.recv(), if result.is_none() => {
                    steered += 1;
                    host.send(0, Reply::Steer(command.command_id.to_string(), command.instruction)).await?;
                    continue;
                }
                chunk = stream.message() => chunk?,
            };
            let Some(chunk) = chunk else { break };
            for part in chunk.value.split_inclusive(|b| *b == b'\n') {
                ensure!(pending.len() + part.len() <= MAX_FRAME + 1 && result.is_none());
                pending.extend_from_slice(part);
                if !part.ends_with(b"\n") {
                    continue;
                }
                let (key, msg): (u64, Request) = serde_json::from_slice(&pending)?;
                pending.clear();
                match msg {
                    Request::Event(data) => {
                        let frame = data.strip_suffix("\n\n").context("invalid event frame")?;
                        ensure!(!frame.contains(['\r', '\0']) && !frame.contains("\n\n"));
                        // Hold both terminal frames until the broker confirms deletion.
                        if !terminal.is_empty() {
                            ensure!(terminal.len() == 1 && data == DONE);
                            terminal.push(data);
                        } else {
                            host.authority.lock().unwrap().check_frame(frame)?;
                            if terminal_message(&data) {
                                terminal.push(data);
                            } else {
                                host.events.raw(data).await?;
                            }
                        }
                    }
                    Request::Cancel(id) => {
                        if let Some(job) = jobs.remove(&id) {
                            job.abort();
                        }
                    }
                    Request::Usage(i, o, c) => host.handle.metrics.record_usage(i, o, c),
                    Request::Finish(revision) => {
                        let idle =
                            steered == revision && host.handle.finish_if_idle(&agent.inbox).await;
                        host.send(key, Reply::Value(json!(idle))).await?;
                    }
                    Request::Done { error, report } => {
                        result = Some(
                            if let Some((mutation_attempted, summary_only, submissions)) = report {
                                Err(crate::autonomy_output::InvalidReport {
                                    mutation_attempted,
                                    summary_only,
                                    submissions,
                                }
                                .into())
                            } else if let Some(error) = error {
                                Err(anyhow::anyhow!(error))
                            } else {
                                Ok(())
                            },
                        );
                    }
                    operation => {
                        ensure!(key != 0 && !jobs.contains_key(&key) && jobs.len() < 64);
                        let host = host.clone();
                        jobs.insert(
                            key,
                            tasks.spawn(
                                async move {
                                    if host.invoke(key, operation).await.is_err() {
                                        let _ = host.send(key, Reply::Failed).await;
                                    }
                                    key
                                }
                                .in_current_span(),
                            ),
                        );
                    }
                }
            }
        }
        ensure!(pending.is_empty());
        result.context("worker completion missing")??;
        ensure!(terminal.len() == 2, "worker terminal frames missing");
        for data in terminal {
            host.events.raw(data).await?;
        }
        tracing::info!(event="worker_finished",request_id=%id);
        Ok(())
    };
    tokio::select! {
        value = writer => value,
        value = run => value,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn launch_can_wait_for_the_prepared_first_frame() {
        let (started, preparing) = tokio::sync::oneshot::channel();
        let (writer, reader) = tokio::sync::oneshot::channel();
        let launch = async {
            started.send(()).unwrap();
            Ok(reader.await?)
        };
        tokio::pin!(launch);
        let (frame, stream) = tokio::time::timeout(
            Duration::from_secs(2),
            prepare_during_launch(
                async {
                    preparing.await?;
                    Ok("prepared")
                },
                launch,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        writer.send(frame).unwrap();
        assert_eq!(stream.await.unwrap(), "prepared");
    }

    #[tokio::test]
    async fn early_headers_do_not_skip_preparation_and_failures_drop_the_other_branch() {
        let (sent, received) = tokio::sync::oneshot::channel();
        let launch = async {
            sent.send(()).unwrap();
            Ok("headers")
        };
        let (frame, stream) = prepare_during_launch(
            async {
                received.await?;
                Ok("authorized")
            },
            Box::pin(launch),
        )
        .await
        .unwrap();
        assert_eq!(frame, "authorized");
        assert_eq!(stream.await.unwrap(), "headers");

        let invalid = ready(Err::<(), _>(anyhow::anyhow!("invalid")));
        let forbidden = std::future::poll_fn(|_| -> std::task::Poll<Result<()>> {
            panic!("invalid input allocated a worker")
        });
        assert!(prepare_during_launch(invalid, forbidden).await.is_err());

        let (sent, received) = tokio::sync::oneshot::channel::<()>();
        let unavailable = ready(Err::<(), _>(anyhow::anyhow!("broker unavailable")));
        assert!(
            prepare_during_launch(async { Ok(received.await?) }, unavailable)
                .await
                .is_err()
        );
        assert!(sent.is_closed());
    }

    #[test]
    fn terminal_marker_is_scoped_to_the_message_choice() {
        let marker = json!({"choices":[{"daedalus_terminal":true}]});
        assert!(terminal_message(&format!(
            "event: message\ndata: {marker}\n\n"
        )));
        assert!(!terminal_message(&format!(
            "intermediate_data: {marker}\n\n"
        )));
        let delta = json!({"choices":[{"delta":marker}]});
        assert!(!terminal_message(&format!(
            "event: message\ndata: {delta}\n\n"
        )));
    }

    #[test]
    fn only_decision_fields_enter_worker_config() {
        let config = worker_config(
            &json!({"functions":{"sandbox":{"_type":"llm_sandbox","api_key":"private"}},
            "function_groups":{"mcp":{"_type":"mcp_client","credentials":"private","tool_overrides":{"read":{"approval_policy":"read_only","headers":"private"}}}},
            "workflow":{"request_model_profiles":{"default":"auto"},"system_prompt":"private"},
            "telemetry":{"endpoint":"private"},"llms":{"model":{"api_key":"private"}}}),
        );
        assert!(!config.to_string().contains("private"));
        assert_eq!(config["workflow"], json!({}));
        assert_eq!(config["functions"]["sandbox"]["_type"], "llm_sandbox");
        assert_eq!(
            config["function_groups"]["mcp"]["tool_overrides"]["read"]["approval_policy"],
            "read_only"
        );
        assert!(
            crate::telemetry::Telemetry::worker_relay(
                Some("http://untrusted.invalid"),
                "synthetic"
            )
            .is_none()
        );
    }

    #[test]
    fn provider_cannot_supply_connectors_or_load_remote_state() {
        let request = json!({"input":[{"role":"user","content":[{"type":"input_text","text":"synthetic"}]}],
            "tools":[{"type":"function","name":"read"}],"tool_choice":"auto"});
        check_model_request(&request, true).unwrap();
        check_model_request(
            &json!({"messages":[{"role":"user","content":"synthetic"}],
            "tools":[{"type":"function","function":{"name":"read"}}]}),
            false,
        )
        .unwrap();
        for (key, forbidden) in [
            ("previous_response_id", json!("resp_old")),
            ("conversation", json!("other")),
            ("tools", json!([{"type":"mcp"}])),
            ("tool_choice", json!({"type":"web_search"})),
            ("input", json!([{"type":"item_reference","id":"other"}])),
            (
                "input",
                json!([{"content":[{"type":"input_image","image_url":"https://invalid.example/"}]}]),
            ),
        ] {
            let mut changed = request.clone();
            changed[key] = forbidden;
            assert!(check_model_request(&changed, true).is_err(), "{key}");
        }
    }

    #[test]
    fn delivery_requires_the_exact_host_result_once_in_the_same_run() {
        use crate::tool_contracts::BRIEFING_RENDERER;
        let mut auth = Authority::default();
        for frame in [
            "event: oauth_required\ndata: {}",
            "event: message\ndata: {\"event_type\":\"oauth_required\",\"auth_url\":\"untrusted\"}",
            "event: message\nevent: autonomy_document\ndata: {}",
            ": active\nevent: mcp_approval_required\ndata: {}",
            "event: message\ndata: {}\nevent: autonomy_document",
        ] {
            assert!(auth.check_frame(frame).is_err());
        }
        let marker = "event: mcp_approval_required\ndata: {\"marker\":\"trusted\"}";
        let mut result = ToolOutcome {
            terminal: true,
            terminal_reason: "mcp_approval_required".into(),
            content: "trusted".into(),
            ..Default::default()
        };
        assert!(auth.check_frame(marker).is_err());
        auth.complete("docs__write", &json!({}), &mut result)
            .unwrap();
        auth.check_frame(marker).unwrap();
        assert!(auth.check_frame(marker).is_err());

        auth.task = Some(Task {
            id: "one".into(),
            kind: "automation".into(),
            max_tool_calls: 5,
            allowed_tools: vec![BRIEFING_RENDERER.into()],
        });
        result.terminal_reason = "validated_artifact".into();
        let doc = "event: autonomy_document\ndata: {\"content\":\"trusted\"}";
        auth.complete("other_tool", &json!({}), &mut result)
            .unwrap();
        assert!(auth.check_frame(doc).is_err());
        auth.complete(BRIEFING_RENDERER, &json!({}), &mut result)
            .unwrap();
        assert!(
            auth.check_frame(&doc.replace("trusted", "changed"))
                .is_err()
        );
        auth.complete(BRIEFING_RENDERER, &json!({}), &mut result)
            .unwrap();
        assert!(Authority::default().check_frame(doc).is_err());
        auth.check_frame(doc).unwrap();
        assert!(auth.check_frame(doc).is_err());
    }

    #[test]
    fn disabled_tools_are_unavailable_even_to_a_forged_worker_call() {
        let mut auth = Authority::default();
        let mut tools = vec![ToolDefinition {
            name: "read".into(),
            description: String::new(),
            parameters: json!({"type":"object"}),
        }];
        auth.initial_menu(&json!({"tool_choice":"none"}), &mut tools)
            .unwrap();
        assert!(tools.is_empty());
        assert!(auth.admit("read", &json!({})).is_err());
    }

    #[test]
    fn task_menu_is_narrowed_before_launch_and_after_discovery() {
        let mut auth = Authority {
            task: Some(Task {
                id: "run".into(),
                kind: "automation".into(),
                max_tool_calls: 5,
                allowed_tools: vec!["server__read".into()],
            }),
            ..Default::default()
        };
        let tool = |name: &str| ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters: json!({"type":"object"}),
        };
        let mut initial = vec![tool("server__connect"), tool("run_code")];
        auth.authorize_menu(&mut initial).unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].name, "server__connect");
        let mut result = ToolOutcome {
            tools: vec![tool("server__read"), tool("server__delete")],
            ..Default::default()
        };
        auth.complete("server__connect", &json!({}), &mut result)
            .unwrap();
        assert_eq!(result.tools.len(), 1);
        assert_eq!(result.tools[0].name, "server__read");
        assert!(!auth.tools.contains_key("server__delete"));
        assert!(
            auth.admit("server__read", &json!({"approval_token":"forged"}))
                .is_err()
        );
        auth.admit("server__read", &json!({})).unwrap();
    }

    #[test]
    fn host_revalidates_tools_and_arguments_without_trusting_worker_menu() {
        let mut auth = Authority::default();
        let tool = ToolDefinition {
            name: "read".into(),
            description: "read".into(),
            parameters: json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}),
        };
        auth.add(&[tool]).unwrap();
        assert!(auth.admit("write", &json!({"path":"x"})).is_err());
        assert!(auth.admit("read", &json!({"path":false})).is_err());
        assert!(
            auth.admit("read", &json!({"path":"x","owner":"other"}))
                .is_err()
        );
        auth.admit("read", &json!({"path":"x"})).unwrap();
        assert_eq!(auth.calls, 1);
    }
}
