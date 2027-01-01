//! One credential-free, offline instance of Agent::run per OpenShell process.
//! The trusted host retains admission, identity, credentials and external I/O.
mod connectors;
mod host;
mod model;

use crate::{
    agent::{Agent, PreparedRun},
    config::Config,
    control::{RunHandle, Steering},
    events::Events,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

pub use connectors::Isolated;
pub use host::{dispatch, preflight};
const PROBE: &str = "DAEDALUS-WORKER/1\n";
pub use model::transport;
const MAX_FRAME: usize = 64 * 1024 * 1024;
const CHUNK: usize = 262144;

// Every transport record is one newline-delimited JSON value, split into
// bounded BytesValue messages independently of SSH and HTTP/2 framing.
#[derive(Serialize, Deserialize)]
struct Start {
    prepared: PreparedRun,
    body: Value,
    config: Value,
    limits: HashMap<String, usize>,
    searches: Vec<String>,
    autonomy: bool,
    // Older workers require this wire field. Model identity is already prepared.
    #[serde(default)]
    fixed_autonomy_model: bool,
    run_id: String,
    request_id: String,
    scoped: bool,
}

#[derive(Serialize, Deserialize)]
enum Request {
    Model {
        body: Value,
        previous: Option<String>,
    },
    Tool {
        name: String,
        arguments: Value,
        context: Value,
    },
    Validate(Value),
    Archive(String),
    Finish(u64),
    Usage(Option<u64>, Option<u64>, Option<u64>),
    Event(String),
    Cancel(u64),
    Done {
        error: Option<String>,
        report: Option<(bool, bool, usize)>,
    },
}

#[derive(Serialize, Deserialize)]
enum Reply {
    Steer(String, String),
    Value(Value),
    Head {
        status: u16,
        headers: HashMap<String, String>,
        error: String,
    },
    Data(String),
    End,
    Failed,
}

pub struct Worker {
    output: mpsc::Sender<(u64, Request)>,
    replies: Mutex<HashMap<u64, mpsc::Sender<Reply>>>,
    next: AtomicU64,
    prepared: Mutex<Option<PreparedRun>>,
    pub config: Config,
    pub limits: HashMap<String, usize>,
    pub searches: Vec<String>,
}
static WORKER: OnceLock<Worker> = OnceLock::new();

pub fn current() -> Option<&'static Worker> {
    WORKER.get()
}

struct Response {
    id: u64,
    incoming: mpsc::Receiver<Reply>,
}

impl Drop for Response {
    fn drop(&mut self) {
        let w = current().unwrap();
        if w.replies.lock().unwrap().remove(&self.id).is_some() {
            let _ = w.output.try_send((0, Request::Cancel(self.id)));
        }
    }
}
impl Worker {
    pub fn prepared(&self) -> Result<PreparedRun> {
        self.prepared
            .lock()
            .unwrap()
            .take()
            .context("worker already started")
    }
    async fn start(&self, request: Request) -> Result<Response> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, incoming) = mpsc::channel(32);
        self.replies.lock().unwrap().insert(id, tx);
        let response = Response { id, incoming };
        self.output
            .send((id, request))
            .await
            .map_err(|_| anyhow::anyhow!("broker unavailable"))?;
        Ok(response)
    }
    async fn call(&self, request: Request) -> Result<Value> {
        let mut response = self.start(request).await?;
        match response.incoming.recv().await {
            Some(Reply::Value(value)) => Ok(value),
            _ => bail!("broker request failed"),
        }
    }
    pub async fn tool(
        &self,
        name: &str,
        arguments: &Value,
        context: Value,
    ) -> Result<crate::agent::ToolOutcome> {
        Ok(serde_json::from_value(
            self.call(Request::Tool {
                name: name.into(),
                arguments: arguments.clone(),
                context,
            })
            .await?,
        )?)
    }
    pub async fn validate(&self, value: &Value) -> Result<crate::autonomy_output::Validation> {
        Ok(serde_json::from_value(
            self.call(Request::Validate(value.clone())).await?,
        )?)
    }
    pub async fn archive(&self, content: &str) -> bool {
        self.call(Request::Archive(content.into())).await.ok() == Some(json!(true))
    }
    pub async fn finish(&self, revision: u64) -> Result<bool> {
        Ok(self.call(Request::Finish(revision)).await? == true)
    }
    pub async fn usage(
        &self,
        input: Option<u64>,
        output: Option<u64>,
        cached: Option<u64>,
    ) -> Result<()> {
        self.output
            .send((0, Request::Usage(input, output, cached)))
            .await
            .map_err(|_| anyhow::anyhow!("broker unavailable"))
    }
}

async fn run(
    http: reqwest::Client,
    start: Start,
    steering: mpsc::Sender<Steering>,
    inbox: mpsc::Receiver<Steering>,
    tx: mpsc::Sender<(u64, Request)>,
) -> Result<()> {
    let config = Config {
        raw: start.config,
        policy_raw: Value::Null,
        env: HashMap::new(),
        python_tools: false,
    };
    WORKER
        .set(Worker {
            output: tx.clone(),
            replies: Mutex::default(),
            next: AtomicU64::new(1),
            prepared: Mutex::new(Some(start.prepared)),
            config,
            limits: start.limits,
            searches: start.searches,
        })
        .map_err(|_| anyhow::anyhow!("one run per worker"))?;
    let (sender, mut receiver) = mpsc::channel(128);
    let agent = Agent {
        http,
        tools_url: String::new(),
        headers: Default::default(),
        events: Events {
            run_id: start.run_id,
            sender,
        },
        inbox,
        handle: Arc::new(RunHandle {
            telemetry: Default::default(),
            // Only the host resolves authenticated scope, including cache
            // affinity. Evidence needs a nonempty marker for scoped runs.
            user: if start.scoped {
                "scoped".into()
            } else {
                String::new()
            },
            conversation: String::new(),
            autonomy: start.autonomy,
            sender: steering,
            commands: Default::default(),
            finished: Default::default(),
            cancellation: tokio::sync::watch::channel(false).0,
            metrics: Default::default(),
        }),
        pending: vec![],
        revision: 0,
        preparation: None,
    };
    let forward = async {
        while let Some(bytes) = receiver.recv().await {
            tx.send((0, Request::Event(String::from_utf8(bytes.to_vec())?)))
                .await
                .map_err(|_| anyhow::anyhow!("broker unavailable"))?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let relay = crate::telemetry::Telemetry::worker_relay(
        std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").ok().as_deref(),
        &start.request_id,
    );
    let handle = agent.handle.clone();
    let (result, events) = tokio::join!(agent.run(start.body), forward);
    if let Some((relay, mut span)) = relay {
        crate::telemetry::finish(
            &mut span,
            if result.is_ok() {
                "completed"
            } else {
                "failed"
            },
            &handle.metrics.snapshot(),
        );
        relay.shutdown().await;
    }
    events?;
    let report = result
        .as_ref()
        .err()
        .and_then(|e| e.downcast_ref::<crate::autonomy_output::InvalidReport>())
        .map(|e| (e.mutation_attempted, e.summary_only, e.submissions));
    let error = result
        .err()
        .map(|err| match err.root_cause().to_string().as_str() {
            reason @ ("Agent iteration limit reached"
            | "Model request timed out"
            | "Model response did not complete"
            | "Invalid or repeated tool call ID"
            | "Required tool did not complete successfully") => reason.to_owned(),
            _ => "Agent execution failed".into(),
        });
    tx.send((0, Request::Done { error, report }))
        .await
        .map_err(|_| anyhow::anyhow!("broker unavailable"))?;
    Ok(())
}

/// Called before logging, loading configuration, binding sockets or starting
/// Python. Stdout belongs exclusively to the framed worker protocol.
pub async fn entry() -> Result<()> {
    // Even the model-free probe exercises the worker image's TLS roots.
    let http = reqwest::Client::builder().no_proxy().build()?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let first = lines.next_line().await?.context("worker needs a run")?;
    if first == PROBE.trim_end() {
        let mut stdout = tokio::io::stdout();
        stdout.write_all(PROBE.as_bytes()).await?;
        stdout.flush().await?;
        return Ok(());
    }
    ensure!(first.len() <= MAX_FRAME);
    let start: Start = serde_json::from_str(&first)?;
    drop(first);
    let (steering, inbox) = mpsc::channel(32);
    let (tx, mut rx) = mpsc::channel::<(u64, Request)>(32);
    let reading = async {
        while let Some(line) = lines.next_line().await? {
            ensure!(line.len() <= MAX_FRAME);
            let (id, reply): (u64, Reply) = serde_json::from_str(&line)?;
            if let Reply::Steer(id, instruction) = reply {
                steering
                    .send(Steering {
                        command_id: id.parse()?,
                        instruction,
                    })
                    .await?;
                continue;
            }
            let w = current().context("worker not ready")?;
            let sender = {
                let mut map = w.replies.lock().unwrap();
                if matches!(reply, Reply::Head { .. } | Reply::Data(_)) {
                    map.get(&id).cloned()
                } else {
                    map.remove(&id)
                }
            };
            if let Some(sender) = sender {
                let _ = sender.send(reply).await;
            }
        }
        bail!("broker closed the run")
    };
    let writing = async {
        let mut stdout = tokio::io::BufWriter::new(tokio::io::stdout());
        while let Some(message) = rx.recv().await {
            let mut data = serde_json::to_vec(&message)?;
            ensure!(data.len() <= MAX_FRAME);
            data.push(b'\n');
            stdout.write_all(&data).await?;
            stdout.flush().await?;
            if matches!(message.1, Request::Done { .. }) {
                return Ok(());
            }
        }
        bail!("missing completion")
    };
    let task = run(http, start, steering.clone(), inbox, tx);
    tokio::select! {
        value=reading=>value,
        value=async{tokio::try_join!(task,writing).map(|_|())}=>value,
    }
}
