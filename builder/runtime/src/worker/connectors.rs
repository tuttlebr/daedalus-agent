//! Interactive OpenShell mode. Only the host can use the owner's local
//! authority client. The worker receives schemas and ordinary tool results.
use crate::{
    agent::{PreparedRun, ToolOutcome},
    authorization::hash,
    config::Config,
    preparation::base_prepare,
};
use anyhow::{Context, Result, ensure};
use rig_core::completion::ToolDefinition;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    sync::Mutex,
};

// Includes the newline, matching the authority's transport.
const LIMIT: usize = 12 * 1024 * 1024;

// The host mounts a dedicated directory provisioned by the operator. Avoid
// redirecting authority traffic or reading credentials through symbolic links.
async fn socket_owner(directory: &Path) -> Result<u32> {
    ensure!(directory.is_absolute());
    let mount = tokio::fs::symlink_metadata(directory).await?;
    ensure!(mount.is_dir() && mount.mode() & 0o022 == 0);
    let socket = tokio::fs::symlink_metadata(directory.join("authority.sock")).await?;
    ensure!(socket.file_type().is_socket() && socket.mode() & 0o007 == 0);
    Ok(socket.uid())
}

pub struct Isolated {
    pub directory: PathBuf,
    pub config: Config,
}

impl Isolated {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.directory.is_absolute(),
            "absolute connector authority directory required"
        );
        let model = self.config.main_model();
        crate::config::validate_model(model)?;
        let name = model["model_name"].as_str().context("missing model name")?;
        ensure!(
            name.bytes().all(|b| b.is_ascii_graphic()) && !name.eq_ignore_ascii_case("daedalus"),
            "isolated chat requires an explicit model"
        );
        let base = reqwest::Url::parse(model["base_url"].as_str().context("missing model URL")?)?;
        ensure!(
            base.scheme() == "https"
                && matches!(base.path(), "/v1" | "/v1/")
                && base.fragment().is_none()
                && base.query().is_none(),
            "isolated chat requires one HTTPS model endpoint ending in /v1"
        );
        Ok(())
    }

    pub async fn available(&self) -> bool {
        socket_owner(&self.directory).await.is_ok()
    }

    pub(super) async fn prepare(
        &self,
        owner: &str,
        run: &str,
        conversation: &str,
        body: &Value,
    ) -> Result<(PreparedRun, Connectors)> {
        self.validate()?;
        ensure!(!owner.is_empty() && !run.is_empty() && !conversation.is_empty());
        ensure!(
            body.get("autonomy_task").is_none() && body.get("autonomy_output_schema").is_none()
        );
        let (mut prepared, _) = base_prepare(&self.config, body, false)?;
        ensure!(
            prepared.model.model_name == self.config.main_model()["model_name"],
            "model changes disabled"
        );
        prepared.model.max_retries = 0;
        let client = Client {
            directory: self.directory.clone(),
            owner: owner.to_owned(),
            run: run.to_owned(),
            conversation: conversation.to_owned(),
        };
        let catalogue = client.call("catalog", json!({})).await?;
        let (definitions, targets) = menu(catalogue)?;
        prepared.tools = definitions;
        // No legacy briefing workflow, dynamic discovery or implicit helpers.
        prepared.daily_summary = false;
        prepared.final_tools.clear();
        prepared.parallel_tool_calls = false;
        Ok((
            prepared,
            Connectors {
                client,
                targets,
                stopped: Mutex::new(false),
            },
        ))
    }
}

struct Client {
    directory: PathBuf,
    owner: String,
    run: String,
    conversation: String,
}

fn contains_secret(value: &Value, secret: &str) -> bool {
    match value {
        Value::String(s) => s.contains(secret),
        Value::Array(a) => a.iter().any(|v| contains_secret(v, secret)),
        Value::Object(obj) => obj
            .iter()
            .any(|(k, v)| k.contains(secret) || contains_secret(v, secret)),
        _ => false,
    }
}

impl Client {
    async fn call(&self, action: &str, params: Value) -> Result<Value> {
        // Reopen on every call. A missing or rotated credential never falls
        // back to a default identity or the legacy execution path.
        let exchange = async {
            let expected_uid = socket_owner(&self.directory).await?;
            let path = self.directory.join(format!("{}.token", hash(&self.owner)));
            let file = tokio::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
                .open(path)
                .await?;
            let info = file.metadata().await?;
            ensure!(info.is_file() && info.mode() & 0o137 == 0);
            let mut raw = String::new();
            file.take(257).read_to_string(&mut raw).await?;
            let token = raw.trim();
            ensure!(
                raw.len() <= 256
                    && (43..=128).contains(&token.len())
                    && token.bytes().all(|b| b.is_ascii_graphic())
            );
            let mut request = serde_json::to_vec(&json!({
                "token": token, "owner": self.owner, "action": action, "params": params
            }))?;
            ensure!(request.len() < LIMIT);
            request.push(b'\n');
            let mut stream = UnixStream::connect(self.directory.join("authority.sock")).await?;
            ensure!(stream.peer_cred()?.uid() == expected_uid);
            stream.write_all(&request).await?;
            let mut frame = Vec::new();
            BufReader::new(stream.take(LIMIT as u64 + 1))
                .read_until(b'\n', &mut frame)
                .await?;
            ensure!(frame.ends_with(b"\n") && frame.len() <= LIMIT);
            let mut reply: Value = serde_json::from_slice(&frame)?;
            ensure!(
                reply["ok"] == true
                    && reply["value"].is_object()
                    && !contains_secret(&reply["value"], token)
            );
            Ok(reply["value"].take())
        };
        tokio::time::timeout(Duration::from_secs(180), exchange).await?
    }
}

#[derive(Deserialize, PartialEq)]
enum Decision {
    Allow,
    Ask,
}

#[derive(Deserialize)]
struct Target {
    operation: String,
    resource: String,
    decision: Decision,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(flatten)]
    target: Target,
    description: String,
    parameters: Value,
}

fn menu(value: Value) -> Result<(Vec<ToolDefinition>, HashMap<String, Target>)> {
    let entries = value["operations"].as_array().context("invalid catalog")?;
    let mut tools = Vec::new();
    let mut targets = HashMap::new();

    for raw in entries {
        let Entry {
            target,
            description,
            parameters,
        } = serde_json::from_value(raw.clone())?;
        let op = &target.operation;
        let resource = &target.resource;
        for id in [op, resource] {
            ensure!(
                !id.is_empty()
                    && id.len() <= 192
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
            );
        }

        ensure!(
            !description.trim().is_empty()
                && parameters["type"] == "object"
                && parameters["additionalProperties"] == false
        );
        crate::tool_contracts::validator(&parameters)?;
        // Never decode a worker-provided name into a target. Keep the exact
        // operation and resource in the host's immutable run-local map.
        let label: String = op
            .chars()
            .take(36)
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let key = hash(&format!("{op}\0{resource}"));
        let name = format!("connector_{label}_{}", &key[..16]);
        tools.push(ToolDefinition {
            name: name.clone(),
            description,
            parameters,
        });
        ensure!(targets.insert(name, target).is_none());
    }
    Ok((tools, targets))
}

pub(super) struct Connectors {
    client: Client,
    targets: HashMap<String, Target>,
    stopped: Mutex<bool>,
}

fn blocked(message: String) -> ToolOutcome {
    ToolOutcome {
        content: message,
        terminal: true,
        terminal_reason: "connector_blocked".into(),
        is_error: true,
        ..Default::default()
    }
}

impl Connectors {
    pub(super) async fn invoke(&self, name: &str, arguments: &Value) -> ToolOutcome {
        // A pending ticket or an unknown outcome stops the whole batch. A
        // cancelled exchange must also leave subsequent calls blocked.
        let mut stopped = self.stopped.lock().await;
        if *stopped {
            return blocked("This run has stopped at the connector permission check.".into());
        }
        *stopped = true;
        let outcome = self.request(name, arguments).await.unwrap_or_else(|_| {
            blocked("Connector permission could not be verified. Check the request in the trusted approval service.".into())
        });
        *stopped = outcome.terminal;
        outcome
    }

    async fn request(&self, name: &str, arguments: &Value) -> Result<ToolOutcome> {
        let target = self.targets.get(name).context("connector unavailable")?;
        let proposal = self
            .client
            .call(
                "propose",
                json!({
                    "operation": target.operation,
                    "resource": target.resource,
                    "run": self.client.run,
                    "conversation": self.client.conversation,
                    "args": arguments,
                }),
            )
            .await?;
        let ticket = proposal["ticket"]
            .as_str()
            .context("missing connector ticket")?;
        ensure!(
            !ticket.is_empty()
                && ticket.len() <= 128
                && ticket
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        );
        if proposal["state"] == "pending" {
            return Ok(blocked(format!(
                "This action is blocked. Review ticket {ticket} in the trusted approval service. Chat replies cannot approve it."
            )));
        }
        ensure!(target.decision == Decision::Allow && proposal["state"] == "ready");
        let dispatch = self.client.call("dispatch", json!({"ticket":ticket})).await;
        if let Ok(value) = dispatch
            && value["state"] == "completed"
            && let Some(result) = value.get("result")
        {
            return Ok(ToolOutcome {
                content: crate::output::redact_approval_markers(&result.to_string()),
                ..Default::default()
            });
        }
        Ok(blocked(format!(
            "The outcome of connector ticket {ticket} is unknown. Check its receipt before retrying."
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    const TOKEN: &str = "fixture-host-credential-that-must-never-reach-the-model";

    struct Fixture(Isolated);
    impl Fixture {
        fn listen(&self) -> UnixListener {
            let path = self.0.directory.join("authority.sock");
            let listener = UnixListener::bind(&path).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660)).unwrap();
            listener
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0.directory);
        }
    }

    fn fixture() -> Fixture {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(
            directory.join(format!("{}.token", hash("alice"))),
            format!("{TOKEN}\n"),
        )
        .unwrap();
        std::fs::set_permissions(
            directory.join(format!("{}.token", hash("alice"))),
            std::fs::Permissions::from_mode(0o640),
        )
        .unwrap();
        let config = Config::new(json!({
            "llms":{"main":{"base_url":"https://model.invalid/v1","model_name":"fixture","api_key":"model-key"}},
            "functions":{"legacy":{"_type":"legacy_tool"}},
            "workflow":{"_type":"daedalus_rust_agent","llm_name":"main","tools":["legacy"]}
        }),HashMap::new()).unwrap();
        Fixture(Isolated { directory, config })
    }

    fn body() -> Value {
        json!({"messages":[{"role":"user","content":"Daily briefing"}]})
    }
    fn entry(resource: &str, decision: &str) -> Value {
        json!({"operation":"context.search_curated", "resource":resource,"decision":decision,
            "description":"Search approved documents.",
            "parameters":{"type":"object","properties":{"query":{"type":"string"}},
                          "required":["query"], "additionalProperties":false}})
    }
    async fn exchange(socket: &UnixListener, action: &str, params: Value, response: Value) {
        let (conn, _) = socket.accept().await.unwrap();
        let mut reader = BufReader::new(conn);
        let mut request = Vec::new();
        reader.read_until(b'\n', &mut request).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&request).unwrap(),
            json!({"token":TOKEN,"owner":"alice","action":action,"params":params})
        );
        if !response.is_null() {
            let data = format!("{}\n", json!({"ok":true,"value":response}));
            reader.get_mut().write_all(data.as_bytes()).await.unwrap();
        }
    }

    #[tokio::test]
    async fn socket_catalog_binds_each_alias_to_the_original_conversation_and_target() {
        let f = fixture();
        let listener = f.listen();
        assert!(f.0.available().await);
        let peer = tokio::spawn(async move {
            exchange(
                &listener,
                "catalog",
                json!({}),
                json!({"operations":[entry("first","Allow"), entry("second","Allow")]}),
            )
            .await;
            exchange(
                &listener,
                "propose",
                json!({"operation":"context.search_curated", "resource":"second",
                "run":"run-1", "conversation":"chat-1","args":{"query":"synthetic"}}),
                json!({"state":"ready","ticket":"T-1"}),
            )
            .await;
            exchange(
                &listener,
                "dispatch",
                json!({"ticket":"T-1"}),
                json!({"state":"completed","result":{"found":3}}),
            )
            .await;
        });
        let (prepared, services) =
            f.0.prepare("alice", "run-1", "chat-1", &body())
                .await
                .unwrap();
        assert_eq!(prepared.tools.len(), 2);
        assert_ne!(prepared.tools[0].name, prepared.tools[1].name);
        assert!(
            prepared
                .tools
                .iter()
                .all(|tool| tool.name.starts_with("connector_") && tool.name.len() <= 64)
        );
        assert!(!prepared.daily_summary && !prepared.parallel_tool_calls);
        assert_eq!(prepared.model.max_retries, 0);
        assert!(!serde_json::to_string(&prepared).unwrap().contains(TOKEN));
        let result = services
            .invoke(&prepared.tools[1].name, &json!({"query":"synthetic"}))
            .await;
        assert!(!result.is_error && !result.terminal && result.tools.is_empty());
        assert_eq!(result.content, r#"{"found":3}"#);
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn pending_denied_and_lost_receipts_stop_without_legacy_approval_or_retry() {
        for (decision, state, dispatch, text) in [
            ("Ask", "pending", false, "Review ticket T-1"),
            ("Ask", "ready", false, "could not be verified"),
            ("Allow", "ready", true, "ticket T-1 is unknown"),
        ] {
            let f = fixture();
            let listener = f.listen();
            let peer = tokio::spawn(async move {
                exchange(
                    &listener,
                    "catalog",
                    json!({}),
                    json!({"operations":[entry("first",decision)]}),
                )
                .await;
                exchange(
                    &listener,
                    "propose",
                    json!({"operation":"context.search_curated","resource":"first",
                    "run":"r","conversation":"c","args":{"query":"synthetic"}}),
                    json!({"state":state,"ticket":"T-1"}),
                )
                .await;
                if dispatch {
                    exchange(&listener, "dispatch", json!({"ticket":"T-1"}), Value::Null).await;
                }
                listener
            });
            let (prepared, services) = f.0.prepare("alice", "r", "c", &body()).await.unwrap();
            let name = &prepared.tools[0].name;
            let first = tokio::time::timeout(
                Duration::from_secs(2),
                services.invoke(name, &json!({"query":"synthetic"})),
            )
            .await
            .unwrap();
            assert!(first.is_error && first.terminal && first.content.contains(text));
            assert_eq!(first.terminal_reason, "connector_blocked");
            assert!(!first.content.contains(crate::authorization::MARKER));
            let listener = peer.await.unwrap();
            let second = tokio::time::timeout(
                Duration::from_secs(2),
                services.invoke(name, &json!({"query":"second"})),
            )
            .await
            .unwrap();
            assert!(second.terminal && second.content.contains("stopped"));
            assert!(
                tokio::time::timeout(Duration::from_millis(10), listener.accept())
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn missing_owner_token_missing_authority_and_reflected_credentials_fail_closed() {
        let f = fixture();
        assert!(!f.0.available().await);
        assert!(f.0.prepare("alice", "r", "c", &body()).await.is_err());
        let listener = f.listen();
        assert!(f.0.prepare("bob", "r", "c", &body()).await.is_err());
        assert!(f.0.prepare("alice", "r", "", &body()).await.is_err());
        let peer = tokio::spawn(async move {
            exchange(
                &listener,
                "catalog",
                json!({}),
                json!({"operations":[entry(TOKEN,"Allow")]}),
            )
            .await;
        });
        assert!(f.0.prepare("alice", "r", "c", &body()).await.is_err());
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn unsafe_mount_permissions_and_redirected_credentials_fail_before_connect() {
        let f = fixture();
        let listener = f.listen();
        let dir = &f.0.directory;
        let token = dir.join(format!("{}.token", hash("alice")));
        std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(f.0.prepare("alice", "r", "c", &body()).await.is_err());
        std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&token, dir.join(format!("{}.token", hash("bob")))).unwrap();
        assert!(f.0.prepare("bob", "r", "c", &body()).await.is_err());
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o770)).unwrap();
        assert!(!f.0.available().await);
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(
            dir.join("authority.sock"),
            std::fs::Permissions::from_mode(0o666),
        )
        .unwrap();
        assert!(!f.0.available().await);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), listener.accept())
                .await
                .is_err()
        );
    }

    #[test]
    fn malformed_duplicate_or_unattended_catalogs_are_unusable() {
        for decision in ["Grant", "Deny", "unknown"] {
            assert!(menu(json!({"operations":[entry("one",decision)]})).is_err());
        }
        assert!(menu(json!({"operations":[entry("one","Allow"),entry("one","Ask")]})).is_err());
        let mut open = entry("one", "Allow");
        open["parameters"]["additionalProperties"] = json!(true);
        assert!(menu(json!({"operations":[open]})).is_err());
        assert!(menu(json!({})).is_err());
    }

    #[test]
    fn isolated_model_has_one_reviewed_https_base() {
        let mut f = fixture();
        f.0.validate().unwrap();
        f.0.config.raw["llms"]["main"]["model_name"] = json!("daedalus");
        assert!(f.0.validate().is_err());
        f.0.config.raw["llms"]["main"]["model_name"] = json!("fixture");
        for url in [
            "http://model.invalid/v1",
            "https://host.invalid/v1?alternate=1",
            "https://model.invalid/v1#other",
            "https://host.invalid/other",
        ] {
            f.0.config.raw["llms"]["main"]["base_url"] = json!(url);
            assert!(f.0.validate().is_err());
        }
    }
}
