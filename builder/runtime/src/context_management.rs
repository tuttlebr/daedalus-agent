//! Run-scoped projection of completed evidence. The event stream retains the original receipts.
use crate::agent::ToolOutcome;
use crate::config::{Config, truthy};
use crate::output::{self, OutputStore};
use rig_core::completion::ToolDefinition;
use rig_core::message::{Message, ToolResultContent, UserContent};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, Write};

pub const TOOL: &str = "manage_context";
const MAX_GROUP: usize = 64;

pub fn definition() -> ToolDefinition {
    ToolDefinition {
        name: TOOL.into(),
        description: "Manage completed evidence when the current context is nearly full. List run-local tags, or collapse selected tags together with a short working summary. Search or page a returned reference to reopen the original evidence.".into(),
        parameters: json!({"type":"object","properties":{
            "operation":{"type":"string","enum":["list","collapse"]},
            "tags":{"type":"array","items":{"type":"integer","minimum":1},"minItems":1,"maxItems":MAX_GROUP,"uniqueItems":true},
            "summary":{"type":"string","minLength":1,"maxLength":1024},
            "after":{"type":"integer","minimum":0}
        },"required":["operation"],"additionalProperties":false}),
    }
}

fn text(message: &mut Message) -> Option<&mut String> {
    let Message::User { content } = message else {
        return None;
    };
    let [UserContent::ToolResult(result)] = content.as_mut_slice() else {
        return None;
    };
    let [ToolResultContent::Text(text)] = result.content.as_mut_slice() else {
        return None;
    };
    Some(&mut text.text)
}

/// Only recognized read results and the data portion of a sandbox execution can be projected.
/// Everything else, including memory, approvals, writes and published artifacts,
/// remains inline. The retrieved original includes the entire receipt, including its attribution.
fn attribution(kind: &str, args: &Value, receipt: &str) -> Option<Value> {
    match kind {
        "webscrape" => {
            let url = args.get("url")?.as_str()?;
            let mut source = json!({"url":url});
            if let Ok(value) = serde_json::from_str::<Value>(receipt)
                && let Some(origin) = value.get("source")
            {
                source["document"] = origin.clone();
            }
            Some(source)
        }
        "domain_retriever" => {
            let value: Value = serde_json::from_str(receipt).ok()?;
            let sources: Vec<_> = value["results"]
                .as_array()?
                .iter()
                .filter_map(|r| r.get("source"))
                .collect();
            Some(
                json!({"domain":value["domain"],"sources":sources,"ranking":value["ranking_status"],"results_truncated":value["results_truncated"]}),
            )
        }
        "nat_nv_ingest" if args["operation"] == "search" => {
            let mut lines = receipt.lines();
            let collection = lines.next()?.strip_prefix("Collection: ")?;
            let n: usize = lines.next()?.strip_prefix("Passages: ")?.parse().ok()?;
            let mut headings = Vec::new();
            for line in lines {
                if let Some((index, _)) = line.split_once(". ")
                    && let Ok(index) = index.parse::<usize>()
                {
                    if index != headings.len() + 1 {
                        return None;
                    }
                    headings.push(line);
                }
            }
            (n == headings.len()).then(|| json!({"collection":collection,"passages":headings}))
        }
        "llm_sandbox"
            if args["operation"] == "execute"
                && receipt.starts_with("## Sandbox Execution Result\n") =>
        {
            let metadata: Vec<_> = receipt
                .lines()
                .filter(|line| {
                    ![
                        "stdout (JSON string): ",
                        "stderr (JSON string): ",
                        "content (UTF-8 JSON string): ",
                        "content (base64 JSON string): ",
                    ]
                    .iter()
                    .any(|prefix| line.starts_with(prefix))
                })
                .collect();
            Some(json!({"execution_receipt":metadata.join("\n")}))
        }
        _ => None,
    }
}

#[derive(Default)]
struct Bytes(usize);
impl Write for Bytes {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn bytes(value: &impl Serialize) -> usize {
    let mut n = Bytes::default();
    serde_json::to_writer(&mut n, value).expect("model input is JSON");
    n.0
}

#[derive(Default)]
pub struct Budget {
    previous: Option<(String, usize, usize)>,
}
impl Budget {
    pub fn observe(&mut self, model: &str, bytes: usize, tokens: u64) {
        if bytes > 0 && tokens > 0 {
            self.previous = Some((model.to_owned(), bytes, tokens as usize));
        }
    }
    fn tokens(&self, model: &str, bytes: usize) -> usize {
        if let Some((previous_model, size, tokens)) = &self.previous
            && previous_model == model
        {
            // Anchor the whole request to reported answering-model usage. Bound the estimate
            // for newly appended content so an unusually compressible prefix cannot hide it.
            if bytes >= *size {
                let delta = bytes - size;
                return tokens.saturating_add(
                    delta
                        .saturating_mul(*tokens)
                        .div_ceil(*size)
                        .max(delta.div_ceil(4)),
                );
            }
            return bytes.saturating_mul(*tokens).div_ceil(*size);
        }
        bytes.div_ceil(3)
    }
}

struct Receipt {
    name: String,
    bytes: usize,
    reference: String,
    attribution: Value,
    archived: bool,
    reopened: bool,
    rejection_only: bool,
}

pub struct Evidence<'a> {
    config: &'a Config,
    store: &'a OutputStore,
    user: String,
    retriever: String,
    receipts: BTreeMap<usize, Receipt>,
    mcp_policies: std::sync::OnceLock<Option<crate::authorization::Policies>>,
    pub budget: Budget,
    model_edits: bool,
    bound_pages: bool,
    seen: usize,
}

impl<'a> Evidence<'a> {
    pub fn new(
        config: &'a Config,
        store: &'a OutputStore,
        user: &str,
        tools: &[ToolDefinition],
    ) -> Option<Self> {
        if user.is_empty()
            || !store.settings.enabled
            || !truthy(&config.workflow()["context_management_enabled"])
            || tools.iter().any(|t| t.name == TOOL)
        {
            return None;
        }
        let retriever = tools
            .iter()
            .find(|t| config.raw["functions"][&t.name]["_type"] == "tool_output_retriever")?;
        Some(Self {
            config,
            store,
            user: user.into(),
            retriever: retriever.name.clone(),
            receipts: BTreeMap::new(),
            mcp_policies: Default::default(),
            budget: Budget::default(),
            model_edits: truthy(&config.workflow()["context_model_edits_enabled"]),
            bound_pages: false,
            seen: 0,
        })
    }

    pub async fn briefing_page(&self, content: &mut String, url: &str, day: chrono::NaiveDate) {
        let settings = &self.store.settings;
        if content.len() < settings.min_chars.max(12000)
            || content.len() > settings.max_original.saturating_mul(4)
            || content.contains(output::MARKER)
            || !content.starts_with('#')
        {
            return;
        }
        let original = output::chars(content);
        if original > settings.max_original || original < settings.min_chars.max(12000) {
            return;
        }
        let preview = crate::briefing::page_preview(content, url, day, &self.retriever);
        let size = output::chars(&preview);
        if size + settings.min_savings <= original
            && size as f64 <= settings.ratio * original as f64
            && self
                .store
                .persist(&self.user, content, &output::reference(content))
                .await
        {
            tracing::info!(
                event = "briefing_page_compacted",
                original_chars = original,
                compacted_chars = size
            );
            *content = preview;
        }
    }

    // Dynamic MCP names come from a group. Only an explicit read-only policy
    // qualifies. A successful auto-approved operation may have changed data.
    fn mcp_read(&self, name: &str, args: &Value) -> Option<Value> {
        let (group, operation) = name.split_once("__")?;
        let policies = self
            .mcp_policies
            .get_or_init(|| {
                // OpenShell workers receive only the host's projected policy.
                let raw = if self.config.policy_raw.is_null() {
                    &self.config.raw
                } else {
                    &self.config.policy_raw
                };
                crate::authorization::Policies::new(raw).ok()
            })
            .as_ref()?;
        (operation != "connect"
            && policies.read_only(group, operation)
            && policies.allowed(group, operation, args, &Value::Null))
        .then(|| json!({"mcp_read":name}))
    }

    pub fn register(&mut self, tag: usize, name: &str, args: &Value, content: &str) {
        if content.len() < 256
            || content.contains(output::MARKER)
            || content.len() > self.store.settings.max_original.saturating_mul(4)
        {
            return;
        }
        let kind = self.config.raw["functions"][name]["_type"].as_str();
        let reopened = name == self.retriever;
        let source = if reopened {
            // Preserve the original query, offsets and continuation state. Only
            // first-generation lookups which the model has seen can yield space.
            let Ok(mut lookup) = serde_json::from_str::<Value>(content) else {
                return;
            };
            if lookup["reference"] != args["reference"]
                || !self
                    .receipts
                    .values()
                    .any(|r| !r.reopened && r.archived && lookup["reference"] == r.reference)
            {
                return;
            }
            match lookup["mode"].as_str() {
                Some("exact_page") => {
                    lookup.as_object_mut().unwrap().remove("content");
                }
                Some("literal_search") => {
                    for hit in lookup["matches"].as_array_mut().into_iter().flatten() {
                        if let Some(fields) = hit.as_object_mut() {
                            fields.remove("content");
                        }
                    }
                }
                _ => return,
            }
            Some(json!({"previous_lookup":lookup}))
        } else if let Some(kind) = kind {
            attribution(kind, args, content)
        } else if content.len() >= self.store.settings.min_chars {
            self.mcp_read(name, args)
        } else {
            None
        };
        let Some(attribution) = source else {
            return;
        };
        let length = output::chars(content);
        if length > self.store.settings.max_original
            || (kind.is_none() && length < self.store.settings.min_chars)
            || bytes(&attribution) + 224 >= content.len()
        {
            return;
        }
        self.receipts.insert(
            tag,
            Receipt {
                name: name.into(),
                bytes: content.len(),
                reference: output::reference(content),
                attribution,
                archived: false,
                reopened,
                rejection_only: kind.is_none(),
            },
        );
    }

    fn open(&self, rejected: bool) -> impl Iterator<Item = (&usize, &Receipt)> {
        self.receipts.iter().filter(move |(tag, r)| {
            !r.archived && (!r.reopened || **tag < self.seen) && (rejected || !r.rejection_only)
        })
    }

    pub fn observed_history(&mut self, len: usize) {
        self.seen = len;
    }

    pub fn can_retrieve(&self, tools: &[ToolDefinition]) -> bool {
        tools.iter().any(|t| t.name == self.retriever)
    }

    /// The ordinary page default can refill the window when several archived
    /// sources are opened together. Preserve explicit sizes and literal searches.
    pub fn page_arguments(&self, name: &str, args: &Value) -> Option<Value> {
        if !self.bound_pages
            || name != self.retriever
            || !args["query"].is_null()
            || !args["max_chars"].is_null()
        {
            return None;
        }
        let reference = args["reference"].as_str()?;
        if !self
            .receipts
            .values()
            .any(|r| r.archived && r.reference == reference)
        {
            return None;
        }
        let mut bounded = args.clone();
        bounded["max_chars"] = json!(1000);
        Some(bounded)
    }

    pub fn input_bytes(history: &[Message], tools: &[ToolDefinition]) -> usize {
        bytes(&history) + bytes(&tools)
    }

    /// A single tool batch can cross both thresholds. Archive immediately at the hard
    /// boundary, even when no model has seen a soft warning. Keep room for new output.
    pub async fn preflight(
        &mut self,
        history: &mut [Message],
        tools: &[ToolDefinition],
        window: Option<usize>,
        model: &str,
        allow_edit: bool,
        guidance_bytes: usize,
    ) -> (bool, Option<String>) {
        let Some(window) = window.filter(|_| self.can_retrieve(tools)) else {
            return (false, None);
        };
        if self.receipts.is_empty() {
            return (false, None);
        }
        let room = window.saturating_sub((window / 8).clamp(1, 8192));
        let size = Self::input_bytes(history, tools) + guidance_bytes;
        let estimate = self.budget.tokens(model, size);
        let soft = room.saturating_mul(85) / 100;
        self.bound_pages = estimate >= soft;
        if !self.bound_pages || self.open(false).next().is_none() {
            return (false, None);
        }
        let hint = format!(
            "The answering model has a {window}-token combined window. Consider using {TOOL} to list and summarize older completed evidence. Continue the task and reopen an exact reference when needed."
        );
        let may_offer = self.model_edits && allow_edit;
        let control_bytes = if may_offer {
            bytes(&definition()) + hint.len() + 64
        } else {
            0
        };
        if self.budget.tokens(model, size + control_bytes) >= room {
            let target_bytes = size
                .saturating_mul(estimate.saturating_sub(soft))
                .div_ceil(estimate.max(1))
                + control_bytes;
            let saved = self.archive_oldest(history, target_bytes, false).await;
            tracing::info!(
                event = "context_pressure",
                estimated_input_tokens = estimate,
                context_window = window,
                saved_bytes = saved
            );
        }
        let show = may_offer
            && self.open(false).next().is_some()
            && self
                .budget
                .tokens(model, Self::input_bytes(history, tools) + guidance_bytes)
                >= soft;
        (show, show.then_some(hint))
    }

    pub async fn recover(&mut self, history: &mut [Message], tools: &[ToolDefinition]) -> usize {
        if !self.can_retrieve(tools) {
            return 0;
        }
        // A provider rejection makes full MCP reads eligible for exact
        // archival. An estimate alone must not hide rows from an exact query.
        let total: usize = self.open(true).map(|(_, r)| r.bytes).sum();
        let saved = self.archive_oldest(history, total.div_ceil(2), true).await;
        self.bound_pages |= saved > 0;
        saved
    }

    async fn archive_oldest(
        &mut self,
        history: &mut [Message],
        target_bytes: usize,
        rejected: bool,
    ) -> usize {
        let mut saved = 0;
        let tags: Vec<_> = self.open(rejected).map(|(tag, _)| *tag).collect();
        for tag in tags {
            match self.collapse(history, &[tag], "").await {
                Ok(n) => saved += n,
                Err("archive unavailable") => break,
                Err(_) => continue,
            }
            if saved >= target_bytes {
                break;
            }
        }
        saved
    }

    async fn collapse(
        &mut self,
        history: &mut [Message],
        tags: &[usize],
        summary: &str,
    ) -> Result<usize, &'static str> {
        let mut edits = BTreeMap::new();
        let mut original_bytes = 0;
        let mut replacement_bytes = 0;
        for tag in tags {
            let receipt = self
                .receipts
                .get(tag)
                .filter(|r| {
                    !r.archived
                        && (!r.reopened || *tag < self.seen)
                        && (summary.is_empty() || !r.rejection_only)
                })
                .ok_or("tag is unavailable")?;
            let original = history
                .get_mut(*tag)
                .and_then(text)
                .ok_or("receipt changed")?;
            if original.len() != receipt.bytes || output::reference(original) != receipt.reference {
                return Err("receipt changed");
            }
            let mut marker = json!({output::MARKER:{"reference":receipt.reference,"tag":tag,"retrieve_with":self.retriever,
                                    "retrieval":"Completed read. Search the original by a short literal query for a specific fact, or page by offset."},
                                    "source":receipt.attribution});
            if edits.is_empty() && !summary.is_empty() {
                marker["model_summary"] = json!(output::redact_approval_markers(summary));
            }
            if summary.is_empty()
                && original.len() >= 1200
                && self.config.raw["functions"][&receipt.name]["_type"] == "webscrape"
            {
                let tail: Vec<_> = original.chars().rev().take(128).collect();
                marker["verbatim_head"] = json!(original.chars().take(128).collect::<String>());
                marker["verbatim_tail"] = json!(tail.into_iter().rev().collect::<String>());
            }
            let replacement = marker.to_string();
            if edits.contains_key(tag) {
                return Err("duplicate tag");
            }
            original_bytes += original.len();
            replacement_bytes += replacement.len();
            if !self
                .store
                .persist(&self.user, original, &receipt.reference)
                .await
            {
                return Err("archive unavailable");
            }
            edits.insert(*tag, replacement);
        }
        if replacement_bytes >= original_bytes {
            return Err("selection does not save space");
        }
        // Collapse is atomic from the model's perspective. A failed Redis write leaves
        // every original inline and any already persisted copies expire normally.
        for (tag, replacement) in edits {
            *text(&mut history[tag]).unwrap() = replacement;
            self.receipts.get_mut(&tag).unwrap().archived = true;
        }
        Ok(original_bytes - replacement_bytes)
    }

    pub async fn invoke(&mut self, args: &Value, history: &mut [Message]) -> ToolOutcome {
        let result = match args["operation"].as_str() {
            Some("list") => {
                let after = args["after"].as_u64().unwrap_or(0) as usize;
                let items: Vec<_> = self
                    .receipts
                    .range((std::ops::Bound::Excluded(after), std::ops::Bound::Unbounded))
                    .filter(|(_, r)| !r.rejection_only)
                    .take(MAX_GROUP)
                    .map(|(tag, r)| {
                        json!({"tag":tag,"tool":r.name,"bytes":r.bytes,"archived":r.archived,
                                         "source_hint":output::clip(&r.attribution.to_string(), 192),
                                         "reference":r.archived.then_some(&r.reference)})
                    })
                    .collect();
                Ok(json!({"receipts":items,"retrieve_with":self.retriever}))
            }
            Some("collapse") => {
                let tags: Vec<_> = args["tags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_u64)
                    .map(|n| n as usize)
                    .collect();
                if tags.is_empty()
                    || tags.len() > MAX_GROUP
                    || args["summary"]
                        .as_str()
                        .is_none_or(|s| s.trim().is_empty() || s.chars().count() > 1024)
                {
                    Err("supply completed tags and a short summary")
                } else {
                    self.collapse(history,&tags,args["summary"].as_str().unwrap()).await.map(|saved| {
                        tracing::info!(event="context_group_collapsed",receipts=tags.len(),saved_bytes=saved);
                        json!({"archived":tags,"saved_bytes":saved,"retrieve_with":self.retriever})
                    })
                }
            }
            _ => Err("unknown context operation"),
        };
        match result {
            Ok(value) => ToolOutcome {
                content: value.to_string(),
                ..Default::default()
            },
            Err(problem) => ToolOutcome {
                content: json!({"error":problem}).to_string(),
                is_error: true,
                ..Default::default()
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn large_mcp_reads_are_available_only_for_rejected_continuations() {
        let raw = json!({
            "workflow":{"context_management_enabled":true,"context_model_edits_enabled":true},
            "functions":{"reopen":{"_type":"tool_output_retriever"}},
            "function_groups":{"calendar_mcp_server":{
                "_type":"per_user_mcp_client",
                "tool_overrides":{
                    "list_events":{"approval_policy":"read_only"},
                    "create_event":{"approval_policy":"auto_approve"},
                    "delete_event":{"approval_policy":"approval_required"}
                }
            }}
        });
        let config = Config {
            policy_raw: raw.clone(),
            raw,
            env: [("REDIS_URL".into(), "redis://127.0.0.1:0".into())].into(),
            python_tools: false,
        };
        let store = OutputStore::new(&config).unwrap();
        let tools = [ToolDefinition {
            name: "reopen".into(),
            description: String::new(),
            parameters: json!({}),
        }];
        let mut evidence = Evidence::new(&config, &store, "owner", &tools).unwrap();
        let read = "calendar_mcp_server__list_events";
        let result = json!({"structuredContent":{"events":["event".repeat(132490)]}}).to_string();
        evidence.register(1, read, &json!({}), &result);
        evidence.register(2, read, &json!({"method":"delete"}), &result);
        evidence.register(3, "calendar_mcp_server__create_event", &json!({}), &result);
        evidence.register(4, "calendar_mcp_server__delete_event", &json!({}), &result);
        evidence.register(5, "unknown__list_events", &json!({}), &result);
        evidence.register(6, read, &json!({}), &"x".repeat(1024));
        assert_eq!(evidence.receipts.len(), 1);
        assert_eq!(evidence.receipts[&1].reference, output::reference(&result));
        assert!(evidence.open(false).next().is_none());
        assert_eq!(evidence.open(true).count(), 1);
        let listed = evidence.invoke(&json!({"operation":"list"}), &mut []).await;
        assert_eq!(
            serde_json::from_str::<Value>(&listed.content).unwrap()["receipts"],
            json!([])
        );
        let guessed = json!({"operation":"collapse","tags":[1],"summary":"events"});
        let denied = evidence.invoke(&guessed, &mut []).await;
        assert!(denied.is_error && denied.content.contains("tag is unavailable"));
    }

    #[test]
    fn model_usage_is_scoped_to_the_served_target() {
        let mut budget = Budget::default();
        budget.observe("a", 1000, 100);
        assert_eq!(budget.tokens("a", 1000), 100);
        assert_eq!(budget.tokens("a", 1400), 200);
        assert_eq!(budget.tokens("b", 1400), 467);
    }

    #[test]
    fn keep_citations_and_execution_status_inline() {
        let documents =
            "Collection: reports\nPassages: 2\n\n1. report-a p.7\nalpha\n\n2. report-b p.3\nbeta";
        let docs = attribution("nat_nv_ingest", &json!({"operation":"search"}), documents).unwrap();
        assert_eq!(
            docs["passages"],
            json!(["1. report-a p.7", "2. report-b p.3"])
        );
        let ambiguous = documents.replace("alpha", "2. a numbered paragraph");
        assert!(attribution("nat_nv_ingest", &json!({"operation":"search"}), &ambiguous).is_none());
        let domain =
            json!({"domain":"science","ranking_status":"reranked","results_truncated":true,
            "results":[{"source":"report-a p.7","content":"alpha"}]})
            .to_string();
        let result = attribution("domain_retriever", &json!({}), &domain).unwrap();
        assert_eq!(result["sources"], json!(["report-a p.7"]));
        assert_eq!(result["results_truncated"], true);
        let receipt = "## Sandbox Execution Result\nRequest ID: \"r3\"\nExit code: 7\nTimed out: False\nTruncated: True\nstdout (JSON string): \"detail\"\nstderr (JSON string): \"detail\"\nCollected file \"out.txt\" (6 bytes, mode 644, truncated=False):\ncontent (UTF-8 JSON string): \"detail\"\nMissing files (JSON): [\"other\"]";
        let header = attribution("llm_sandbox", &json!({"operation":"execute"}), receipt).unwrap();
        let header = header["execution_receipt"].as_str().unwrap();
        assert!(
            [
                "Request ID:",
                "Exit code: 7",
                "Truncated: True",
                "out.txt",
                "other"
            ]
            .iter()
            .all(|v| header.contains(v))
        );
        assert!(!header.contains("detail"));
    }

    #[test]
    fn protected_operations_and_artifact_publication_are_ineligible() {
        for (kind, operation) in [
            ("hindsight_memory", "recall"),
            ("hindsight_memory", "retain"),
            ("nat_nv_ingest", "ingest"),
            ("llm_sandbox", "publish"),
            ("mcp", "update"),
            ("tool_output_retriever", "read"),
        ] {
            assert!(attribution(kind, &json!({"operation":operation}), "receipt").is_none());
        }
        assert!(
            attribution(
                "llm_sandbox",
                &json!({"operation":"execute"}),
                "## Sandbox Artifact Published\nDownload: file"
            )
            .is_none()
        );
    }
}
