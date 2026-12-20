//! Contracts are checked before scheduling calls; invalid calls never execute.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

use anyhow::{Result, bail};
use rig_core::completion::ToolDefinition;
use rig_core::message::ToolCall;
use rig_core::message::ToolChoice;
use serde_json::Value;

pub static POLICY: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../resources/tool-policy.json"))
        .expect("bundled tool policy is valid JSON")
});

/// Some providers end a turn immediately after announcing their next action.
/// Recognize short, unquoted progress updates for a completion review. The
/// caller still decides which tools the model is allowed to request.
pub fn announces_work(reply: &str, user_request: &str) -> bool {
    static SENTENCES: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"[.!?]\s+|\n").unwrap());
    static PROGRESS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?ix)^(?:(?:first|next|now),?\s+)?(?:",
            r"(?:let\s+me|i(?:['’]ll|\s+will|['’]m\s+going\s+to|\s+am\s+going\s+to))\s+",
            r"(?:check|read|open|look|search|find|fetch|pull|inspect|verify|review|try|run|",
            r"research|investigate|continue|finish|compare|test)\b",
            r"|i(?:['’]m|\s+am)\s+(?:still\s+working|working\s+on\s+(?:it|this|that)|",
            r"(?:still\s+)?(?:looking\s+(?:into|up)|checking|searching|investigating|researching))\b)",
        ))
        .unwrap()
    });
    static DEFERRED: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?ix)\b(?:(?:if|when|once|after)\s+you|tomorrow|later|",
            r"(?:next|every|on)\s+(?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b",
        )).unwrap()
    });
    let reply = reply.trim();
    if reply.len() > 512
        || reply.is_empty()
        || reply.ends_with(['?', '"', '”', '`'])
        || user_request.contains(reply)
    {
        return false;
    }
    let paragraph = reply.rsplit("\n\n").next().unwrap_or(reply);
    if paragraph.starts_with(['>', '"', '“', '`']) {
        return false;
    }
    let last = SENTENCES.split(paragraph).last().unwrap_or("").trim();
    PROGRESS.is_match(last) && !DEFERRED.is_match(last)
}

/// A premise followed by a question about judgment or evidence can be
/// mistaken for a request to inspect records. This cue only invites a second
/// look at the first proposed access. It cannot grant or deny permission.
pub fn review_scenario(text: &str) -> bool {
    static JUDGMENT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?ix)^(?:should\b|(?:what|which|how|when)\b.*\b(?:should|would)\b|",
            r"(?:is|does|would)\s+(?:this|that)\b|",
            r"(?:did|have)\s+we\s+(?:verif|confirm|establish)|",
            r"(?:can|could|what)\b.*\b(?:infer|conclude|prove|establish|alone)\b)",
        ))
        .unwrap()
    });
    if text.len() > 1024 {
        return false;
    }
    let Some(body) = text.trim().strip_suffix('?') else {
        return false;
    };
    let Some((premise, question)) = body.rsplit_once(['.', '!', ',', '\n']) else {
        return false;
    };
    !premise.trim().is_empty() && !body.contains('?') && JUDGMENT.is_match(question.trim())
}

/// Discovery and local procedures may be needed to explain a workflow.
/// Check live operations and record access, including configured aliases.
pub fn accesses_data(name: &str, kind: Option<&str>) -> bool {
    if let Some(kind) = kind {
        return crate::memory_tools::owns(kind)
            || matches!(
                kind,
                "nat_nv_ingest"
                    | "domain_retriever"
                    | "perplexity_search"
                    | "webscrape"
                    | "browser"
            );
    }
    name.split_once("__")
        .is_some_and(|(_, operation)| operation != "connect")
        || matches!(
            name,
            "get_memory"
                | "add_memory"
                | "user_document_tool"
                | "domain_retriever_tool"
                | "webscrape_tool"
                | "browser_tool"
                | "perplexity_search_tool"
        )
}

pub const SCOPE_REVIEW: &str = "This call has not run. Re-read the user's question. If it asks what to do, what is authorized, or what the stated facts establish, answer directly from those facts and the relevant procedure. Do not look up records or act on the situation just described. A reported request or a quoted action is part of the example. This check does not mean access failed. If the user also asked for an actual lookup or action, reissue the necessary call with a fresh ID.";

/// Reduce first-step schema distraction for explicitly named capabilities.
/// This is only a model-facing menu, never an instruction to execute anything.
/// The full authorized catalogue returns on the next iteration, including after
/// a rejected proposal for an initially hidden capability.
pub fn initial_menu(tools: &[ToolDefinition], query: &str) -> Option<HashSet<String>> {
    let words: HashSet<_> = query
        .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '-'))
        .filter(|word| !word.is_empty())
        .collect();
    let mut selected: HashSet<String> = tools
        .iter()
        .filter(|tool| {
            words.contains(tool.name.as_str())
                || tool.name.strip_suffix("__connect").is_some_and(|group| {
                    words
                        .iter()
                        .any(|word| word.starts_with(&format!("{group}__")))
                })
        })
        .map(|tool| tool.name.clone())
        .collect();
    if selected.is_empty() {
        return None;
    }
    for name in ["agent_skills_tool", "tool_output_retriever_tool"] {
        if tools.iter().any(|tool| tool.name == name) {
            selected.insert(name.into());
        }
    }
    Some(selected)
}

/// Explicit caller intent; natural language never grants tool permissions.
#[derive(Default)]
pub enum Requirement {
    #[default]
    Auto,
    None,
    Any,
    Named(String),
}

impl Requirement {
    pub fn parse(body: &Value) -> Result<Self> {
        match body.get("tool_choice") {
            None | Some(Value::Null) => Ok(Self::Auto),
            Some(Value::String(value)) if value == "auto" => Ok(Self::Auto),
            Some(Value::String(value)) if value == "none" => Ok(Self::None),
            Some(Value::String(value)) if value == "required" => Ok(Self::Any),
            Some(value) if value["type"] == "function" => {
                let name = value["function"]["name"]
                    .as_str()
                    .or_else(|| value["name"].as_str());
                if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
                    Ok(Self::Named(name.into()))
                } else {
                    bail!("Invalid tool_choice")
                }
            }
            _ => bail!("Invalid tool_choice"),
        }
    }

    pub fn pending(&self) -> bool {
        matches!(self, Self::Any | Self::Named(_))
    }

    pub fn choice(&self) -> ToolChoice {
        match self {
            Self::Auto => ToolChoice::Auto,
            Self::None => ToolChoice::None,
            Self::Any => ToolChoice::Required,
            Self::Named(name) => ToolChoice::Specific {
                function_names: vec![name.clone()],
            },
        }
    }

    pub fn allows(&self, name: &str) -> bool {
        match self {
            Self::None => false,
            Self::Named(required) => required == name,
            _ => true,
        }
    }

    pub fn succeeded(&mut self, name: &str) {
        if self.pending() && self.allows(name) {
            *self = Self::Auto;
        }
    }
}

pub const BRIEFING_RENDERER: &str = "briefing_renderer_tool";
pub const SANDBOX_HTML: &str = "sandbox_html_response_tool";
const HTML_ARGUMENT_ATTEMPTS: usize = 6;

#[derive(Default)]
pub struct Recovery {
    rejections: HashMap<String, usize>,
    disabled: HashSet<String>,
}

impl Recovery {
    /// Disabled tools stay unavailable for this run. Valid siblings can run.
    pub fn allows(&self, name: &str) -> bool {
        !self.disabled.contains(name)
    }

    /// Disable a tool for the rest of the run for another reason, such as a
    /// call that keeps failing the same way. Other tools stay available.
    pub fn disable(&mut self, name: &str) {
        self.disabled.insert(name.to_owned());
    }

    /// Count unreadable arguments and schema failures together and return
    /// the remaining proposals. Neither spends an HTML validation attempt.
    pub fn reject(&mut self, name: &str) -> usize {
        let limit = match name {
            BRIEFING_RENDERER | SANDBOX_HTML => HTML_ARGUMENT_ATTEMPTS,
            _ => 2,
        };
        let count = self.rejections.entry(name.to_owned()).or_default();
        *count += 1;
        let remaining = limit.saturating_sub(*count);
        if remaining == 0 {
            self.disable(name);
        }
        remaining
    }

    /// Charge each tool once per batch. HTML rejections are bounded across
    /// the whole run, even when interleaved with drafts that reach validation.
    pub fn exhausted(&mut self, calls: &[ToolCall], problems: &[String]) -> bool {
        let invalid: HashSet<_> = calls
            .iter()
            .zip(problems)
            .filter(|(_, problem)| !problem.is_empty())
            .map(|(call, _)| call.function.name.to_string())
            .collect();
        for (call, problem) in calls.iter().zip(problems) {
            let name = call.function.name.as_str();
            if problem.is_empty()
                && !invalid.contains(name)
                && !matches!(name, BRIEFING_RENDERER | SANDBOX_HTML)
            {
                self.rejections.remove(name);
            }
        }
        let mut exhausted = false;
        for name in invalid {
            exhausted |= self.reject(&name) == 0;
        }
        exhausted
    }
}

/// Compiled argument validators shared across runs. Every run checks the same
/// configured schemas, and compiling them was repeated work before the first
/// model request. Keys are schema digests, so runs and users share only
/// validators of byte-identical schemas; validators hold no request state.
static VALIDATORS: LazyLock<std::sync::Mutex<HashMap<[u8; 32], Arc<jsonschema::Validator>>>> =
    LazyLock::new(Default::default);
const MAX_CACHED_VALIDATORS: usize = 1024;

/// A format-agnostic validator for one tool argument schema.
pub fn validator(schema: &Value) -> Result<Arc<jsonschema::Validator>> {
    use sha2::{Digest, Sha256};
    let key: [u8; 32] = Sha256::digest(serde_json::to_vec(schema)?).into();
    if let Some(validator) = VALIDATORS.lock().unwrap().get(&key) {
        return Ok(validator.clone());
    }
    let validator = Arc::new(
        jsonschema::options()
            .should_validate_formats(false)
            .build(schema)
            .map_err(|_| anyhow::anyhow!("Tool catalog contains an invalid schema"))?,
    );
    let mut cache = VALIDATORS.lock().unwrap();
    // MCP servers can change schemas over time; bound the retained set.
    if cache.len() >= MAX_CACHED_VALIDATORS {
        cache.clear();
    }
    Ok(cache.entry(key).or_insert(validator).clone())
}

#[derive(Default)]
pub struct Catalog {
    entries: HashMap<String, (Value, String, Arc<jsonschema::Validator>)>,
    call_ids: HashSet<String>,
}

impl Catalog {
    /// Some providers serialize the edition twice inside otherwise valid tool
    /// arguments. Decode that one field for the configured renderer only. The
    /// unchanged catalog validator still checks every field before execution;
    /// this neither repairs JSON nor accepts prose, fences or recursive strings.
    pub fn decode_briefing_edition(&self, call: &mut ToolCall, config: &Value) -> bool {
        if config["_type"] != "briefing_renderer"
            || !self
                .entries
                .get(call.function.name.as_str())
                .is_some_and(|(schema, _, _)| schema["properties"]["edition"]["type"] == "object")
        {
            return false;
        }
        let limit = config["max_edition_bytes"]
            .as_u64()
            .unwrap_or(200_000)
            .min(1_000_000);
        let Some(encoded) = call.function.arguments["edition"]
            .as_str()
            .filter(|text| text.len() as u64 <= limit)
        else {
            return false;
        };
        let Ok(edition) = serde_json::from_str::<Value>(encoded) else {
            return false;
        };
        if !edition.is_object() {
            return false;
        }
        call.function.arguments["edition"] = edition;
        true
    }

    /// Adapt a single local renderer call before spending a model retry.
    /// Work on a copy so a conflict or invalid result leaves the original
    /// available for the standard correction path.
    pub fn project_edition(&self, call: &mut ToolCall, config: &Value) -> bool {
        let name = call.function.name.as_str();
        let Some((schema, _, validator)) = self.entries.get(name) else {
            return false;
        };
        let args = &call.function.arguments;
        if name != BRIEFING_RENDERER
            || config["_type"] != "briefing_renderer"
            || schema["additionalProperties"] != false
            || schema["properties"]
                .as_object()
                .is_none_or(|fields| fields.len() != 1)
            || args["edition"]["format"] != "daily-daedalus/v1"
        {
            return false;
        }
        let Some(fields) = schema["properties"]["edition"]["properties"].as_object() else {
            return false;
        };
        let limit = config["max_edition_bytes"]
            .as_u64()
            .unwrap_or(200_000)
            .min(1_000_000);
        if !fields.contains_key("format") || args.to_string().len() as u64 > limit {
            return false;
        }
        let mut edition = args["edition"].clone();
        for field in fields.keys() {
            if let Some(value) = args.get(field) {
                if edition.get(field).is_some_and(|v| v != value) {
                    return false;
                }
                edition[field] = value.clone();
            }
        }
        if fields.contains_key("generated_at")
            && fields.contains_key("scoreboard")
            && !fields.contains_key("title")
            && crate::briefing::normalize_edition(&mut edition, args).is_none()
        {
            return false;
        }
        let envelope = serde_json::json!({"edition":edition});
        if &envelope == args
            || envelope.to_string().len() as u64 > limit
            || !validator.is_valid(&envelope)
        {
            return false;
        }
        call.function.arguments = envelope;
        true
    }

    pub fn add(&mut self, tool: &ToolDefinition) -> Result<bool> {
        if tool.name.trim().is_empty() || tool.description.trim().is_empty() {
            bail!("Tool catalog contains an unnamed or undocumented tool");
        }
        if let Some((schema, description, _)) = self.entries.get(&tool.name) {
            if schema != &tool.parameters || description != &tool.description {
                bail!("Tool catalog contains conflicting definitions");
            }
            return Ok(false);
        }
        let validator = validator(&tool.parameters)?;
        self.entries.insert(
            tool.name.clone(),
            (tool.parameters.clone(), tool.description.clone(), validator),
        );
        Ok(true)
    }

    /// Adopt one discovery result atomically. Identical definitions may already
    /// be available, so roll back only names introduced by this result.
    pub fn add_discovered(
        &mut self,
        available: &mut Vec<ToolDefinition>,
        discovered: Vec<ToolDefinition>,
    ) -> Result<()> {
        let start = available.len();
        for tool in discovered {
            match self.add(&tool) {
                Ok(true) => available.push(tool),
                Ok(false) => {}
                Err(error) => {
                    for added in available.drain(start..) {
                        self.entries.remove(&added.name);
                    }
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    pub fn check_batch(
        &mut self,
        calls: &[ToolCall],
        allowed: &[ToolDefinition],
    ) -> Result<Vec<String>> {
        // Do not attempt repair of an ambiguous result binding, even if neither
        // call has run yet. Do not accept replayed IDs from earlier rounds.
        let mut batch_ids = HashSet::new();
        for call in calls {
            let id = call.id.to_string();
            if call.id.is_local()
                || id.trim().is_empty()
                || self.call_ids.contains(&id)
                || !batch_ids.insert(id)
            {
                bail!("Invalid or repeated tool call ID");
            }
        }
        self.call_ids.extend(batch_ids);
        Ok(self.check_arguments(calls, allowed))
    }

    /// Revalidate policy-supplied arguments for an already admitted batch.
    /// Never register the provider's call IDs twice.
    pub fn check_arguments(&self, calls: &[ToolCall], allowed: &[ToolDefinition]) -> Vec<String> {
        calls
            .iter()
            .map(|call| {
                let name = call.function.name.as_str();
                if !allowed.iter().any(|tool| tool.name == name) {
                    return "Tool is unavailable in this phase. Choose an advertised tool.".into();
                }
                let Some((schema, _, validator)) = self.entries.get(name) else {
                    return "Tool is unavailable. Choose an advertised tool.".into();
                };
                if !call.function.arguments.is_object() {
                    return "Arguments must be a JSON object.".into();
                }
                argument_problem(schema, validator, &call.function.arguments)
            })
            .collect()
    }
}

/// Describe only advertised constraints and JSON types. Validator error messages
/// and instance paths can contain private argument values or property names.
fn argument_problem(
    schema: &Value,
    validator: &jsonschema::Validator,
    arguments: &Value,
) -> String {
    let mut details = Vec::new();
    let mut reported_required = HashSet::new();
    for error in validator.iter_errors(arguments).take(4) {
        let path = error.schema_path().to_string();
        let Some(constraint) = schema.pointer(&path) else {
            details.push(path);
            continue;
        };
        // One error per missing field can fill the diagnostic budget with
        // copies of the same list. Report all omissions once per object.
        if matches!(
            error.kind(),
            jsonschema::error::ValidationErrorKind::Required { .. }
        ) && let Some(required) = constraint.as_array()
            && let Some(object) = error.instance().as_object()
        {
            if reported_required
                .insert((error.schema_path().clone(), error.instance_path().clone()))
            {
                let missing = Value::Array(
                    required
                        .iter()
                        .filter(|key| key.as_str().is_some_and(|k| !object.contains_key(k)))
                        .cloned()
                        .collect(),
                );
                details.push(format!("{path} missing {missing}"));
            }
            continue;
        }
        let kind = match error.instance().as_ref() {
            Value::Null => "null",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Array(_) => "array",
            Value::Object(_) => "object",
        };
        let allowed = path
            .strip_suffix("/additionalProperties")
            .and_then(|parent| schema.pointer(parent))
            .and_then(|parent| parent.get("properties"))
            .and_then(Value::as_object)
            .map(|properties| {
                format!(
                    " Allowed fields: {}.",
                    properties.keys().cloned().collect::<Vec<_>>().join(", ")
                )
            })
            .unwrap_or_default();
        details.push(format!("{path}: {constraint} (received {kind}).{allowed}"));
    }
    if details.is_empty() {
        String::new()
    } else {
        format!(
            "Arguments violate the tool schema at {}. Supply only valid operation fields.",
            details.join(", ")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn completion_review_distinguishes_announced_work_from_finished_replies() {
        for reply in [
            "Found the index. Let me open the guide.",
            "Now, I’ll verify the result.",
            "I'm still working on that.",
            "I am going to search the other source.",
        ] {
            assert!(announces_work(reply, "Find the result."), "{reply}");
        }
        for reply in [
            "The guide gives 317. Let me know if you'd like the link.",
            "I’ll check tomorrow.",
            "I’ll read it once you provide the file.",
            "I’m looking forward to the race.",
            "I'm working from home.",
            "I found the source. Which entry should I read?",
            "The example says “Let me read it.”",
            "> Let me check the guide.",
            "Let me check. The result is 317.",
        ] {
            assert!(!announces_work(reply, "Find the result."), "{reply}");
        }
    }

    fn tool() -> ToolDefinition {
        ToolDefinition {
            name: "read".into(),
            description: "Read one item by ID.".into(),
            parameters: json!({"type":"object","required":["id"],"properties":{"id":{"type":"integer"}},"additionalProperties":false}),
        }
    }
    fn call(id: &str, name: &str, args: Value) -> ToolCall {
        ToolCall::from_wire(
            id,
            rig_core::message::ToolFunction {
                name: rig_core::message::ToolName::new(name).unwrap(),
                arguments: args,
            },
        )
    }

    #[test]
    fn encoded_briefing_editions_still_obey_the_full_schema_and_call_identity() {
        let tool = ToolDefinition {
            name: "renderer_alias".into(),
            description: "Render a canonical edition.".into(),
            parameters: json!({"type":"object","required":["edition"],"additionalProperties":false,
                "properties":{"edition":{"type":"object","required":["format"],
                    "properties":{"format":{"const":"daily-daedalus/v1"}},"additionalProperties":false}}}),
        };
        let mut catalog = Catalog::default();
        catalog.add(&tool).unwrap();
        let config = json!({"_type":"briefing_renderer"});
        let edition = json!({"format":"daily-daedalus/v1"});
        let mut valid = call("render", &tool.name, json!({"edition":edition.to_string()}));
        assert!(catalog.decode_briefing_edition(&mut valid, &config));
        assert_eq!(valid.function.arguments, json!({"edition":edition}));
        assert_eq!(valid.id.to_string(), "render");
        assert_eq!(
            catalog
                .check_batch(&[valid.clone()], std::slice::from_ref(&tool))
                .unwrap(),
            [""]
        );
        assert!(
            catalog
                .check_batch(&[valid], std::slice::from_ref(&tool))
                .is_err()
        );

        let mut invalid = call(
            "invalid",
            &tool.name,
            json!({"edition":"{\"private\":\"SECRET_VALUE\"}"}),
        );
        assert!(catalog.decode_briefing_edition(&mut invalid, &config));
        let errors = catalog.check_batch(&[invalid], &[tool]).unwrap();
        assert!(!errors[0].is_empty());
        assert!(errors[0].contains("required"));
        assert!(!errors[0].contains("private"));
        assert!(!errors[0].contains("SECRET_VALUE"));
    }

    #[test]
    fn renderer_envelope_preserves_sections_and_rejects_conflicts_and_invalid_drafts() {
        let tool = ToolDefinition {
            name: "briefing_renderer_tool".into(),
            description: "Render".into(),
            parameters: json!({
            "type":"object","additionalProperties":false,"required":["edition"],"properties":{
                "edition":{"type":"object","additionalProperties":false,"required":["format","lead"],"properties":{
                    "format":{"const":"daily-daedalus/v1"},"lead":{"type":"string"},"scoreboard":{"type":"object"}}}}}),
        };
        let mut catalog = Catalog::default();
        catalog.add(&tool).unwrap();
        let cfg = json!({"_type":"briefing_renderer"});
        let draft = json!({"format":"daily-daedalus/v1","lead":"Local event"});
        let mut good = call(
            "once",
            &tool.name,
            json!({"edition":draft,"scoreboard":{},"metadata":"outside"}),
        );
        assert!(catalog.project_edition(&mut good, &cfg));
        assert_eq!(
            good.function.arguments,
            json!({"edition":{"format":"daily-daedalus/v1","lead":"Local event","scoreboard":{}}})
        );
        assert!(
            catalog
                .check_batch(&[good], std::slice::from_ref(&tool))
                .unwrap()[0]
                .is_empty()
        );
        for args in [
            json!({"edition":draft,"lead":"conflict"}),
            json!({"edition":draft,"scoreboard":true}),
            json!({"edition":{"format":"daily-daedalus/v1","lead":"Local","title":"nested"},"meta":true}),
            json!({"edition":{"format":"daily-daedalus/v1"},"meta":true}),
            json!({"edition":draft,"meta":"outside"}),
        ] {
            let mut proposal = call("invalid", &tool.name, args.clone());
            let config = if args["meta"] == "outside" {
                json!({"_type":"other"})
            } else {
                cfg.clone()
            };
            assert!(!catalog.project_edition(&mut proposal, &config));
            assert_eq!(proposal.function.arguments, args);
        }
    }

    #[test]
    fn renderer_cleanup_is_atomic_and_requires_the_entire_schema() {
        let tool = ToolDefinition {
            name: "briefing_renderer_tool".into(),
            description: "Daily renderer".into(),
            parameters: json!({"type":"object","additionalProperties":false,"required":["edition"],
            "properties":{"edition":{"type":"object","additionalProperties":false,
            "required":["format","generated_at","lead","scoreboard"],"properties":{
                "format":{"const":"daily-daedalus/v1"},"generated_at":{"type":"object"},
                "lead":{"type":"object","properties":{"figure":{"type":"object"}}},
                "scoreboard":{"type":"object","required":["teams","fantasy"],"properties":{
                    "teams":{"type":"array"},"fantasy":{"type":"array","maxItems":2,"items":{
                        "type":"object","required":["league","score","projected","source"],
                        "properties":{"source":{"type":"object"}}}}}}
            }}}}),
        };
        let mut catalog = Catalog::default();
        catalog.add(&tool).unwrap();
        let config = json!({"_type":"briefing_renderer"});
        let row = json!({"league":"North","score":"10","projected":"11","source":{"refs":["espn_mcp_server"]}});
        let draft = json!({"format":"daily-daedalus/v1","generated_at":{},"lead":{"figure":null},
            "title":"Masthead","fantasy":[row]});
        let mut good = call("clean", &tool.name, json!({"edition":draft}));
        assert!(catalog.project_edition(&mut good, &config));
        assert_eq!(
            good.function.arguments["edition"]["scoreboard"]["fantasy"],
            json!([row])
        );
        assert!(!catalog.project_edition(&mut good, &config));
        for (key, value) in [
            ("fantasy", json!([row, row, row])),
            (
                "fantasy",
                json!([{"league":"North","score":"10","projected":"11"}]),
            ),
            ("title", json!({"unknown":"body"})),
            ("lead", json!({"figure":false})),
            ("scoreboard", json!({"fantasy":[]})),
            ("extra", json!("ignored?")),
            ("format", json!("unrelated")),
        ] {
            let mut args = json!({"edition":draft});
            args["edition"][key] = value;
            let mut proposal = call("invalid", &tool.name, args.clone());
            assert!(!catalog.project_edition(&mut proposal, &config));
            assert_eq!(proposal.function.arguments, args);
        }
        let mut oversized = call("large", &tool.name, json!({"edition":draft}));
        assert!(!catalog.project_edition(
            &mut oversized,
            &json!({"_type":"briefing_renderer","max_edition_bytes":50})
        ));
    }

    #[test]
    fn briefing_decoding_is_single_bounded_and_local_to_the_configured_renderer() {
        let mut tool = tool();
        tool.parameters = json!({"properties":{"edition":{"type":"object"}}});
        let mut catalog = Catalog::default();
        catalog.add(&tool).unwrap();
        let config = json!({"_type":"briefing_renderer", "max_edition_bytes":10});
        for edition in [
            json!({}),
            json!(null),
            json!("plain text"),
            json!("{broken"),
            json!("{} trailing"),
            json!("```json\n{}\n```"),
            json!("[]"),
            json!("\"{}\""),
            json!("{\"long\":\"雪🌲\"}"),
        ] {
            let mut proposal = call("render", &tool.name, json!({"edition":edition}));
            let original = proposal.function.arguments.clone();
            assert!(!catalog.decode_briefing_edition(&mut proposal, &config));
            assert_eq!(proposal.function.arguments, original);
        }
        let mut proposal = call("render", &tool.name, json!({"edition":"{}"}));
        assert!(!catalog.decode_briefing_edition(&mut proposal, &json!({"_type":"other"})));
        assert!(proposal.function.arguments["edition"].is_string());
        assert!(catalog.decode_briefing_edition(&mut proposal, &config));
        assert!(!catalog.decode_briefing_edition(&mut proposal, &config));
    }

    #[test]
    fn runs_share_compiled_validators_for_identical_schemas() {
        let first = validator(&tool().parameters).unwrap();
        // A later run's catalogue reuses the compiled validator.
        let mut catalog = Catalog::default();
        assert!(catalog.add(&tool()).unwrap());
        assert!(Arc::ptr_eq(&first, &catalog.entries["read"].2));
        assert!(Arc::ptr_eq(&first, &validator(&tool().parameters).unwrap()));
        // A different schema never receives another schema's validator.
        let other = json!({"type":"object","required":["name"]});
        let distinct = validator(&other).unwrap();
        assert!(!Arc::ptr_eq(&first, &distinct));
        assert!(distinct.is_valid(&json!({"name":"x"})));
        assert!(!distinct.is_valid(&json!({"id":1})));
        assert!(validator(&json!({"type":7})).is_err());
    }

    #[test]
    fn catalog_rejects_conflicts_and_empty_guidance() {
        let mut catalog = Catalog::default();
        assert!(catalog.add(&tool()).unwrap());
        assert!(!catalog.add(&tool()).unwrap());
        let mut changed = tool();
        changed.parameters = json!({});
        assert!(catalog.add(&changed).is_err());
        changed.name = "other".into();
        changed.description.clear();
        assert!(catalog.add(&changed).is_err());
    }

    #[test]
    fn corrected_discovery_registers_rolled_back_names() {
        let mut catalog = Catalog::default();
        let mut offered = vec![tool()];
        catalog.add(&offered[0]).unwrap();
        let mut new = tool();
        new.name = "new".into();
        let mut conflicting = tool();
        conflicting.description = "An incompatible definition.".into();
        assert!(
            catalog
                .add_discovered(&mut offered, vec![tool(), new.clone(), conflicting])
                .is_err()
        );
        assert_eq!(offered.len(), 1);
        catalog
            .add_discovered(&mut offered, vec![tool(), new])
            .unwrap();
        assert_eq!(
            offered
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            ["read", "new"]
        );
    }

    #[test]
    fn recovery_disables_only_repeated_invalid_tools_and_preserves_siblings() {
        let mut recovery = Recovery::default();
        let clock = || call("clock-id", "clock", json!({}));
        let search = || call("search-id", "search", json!({}));
        let bad = || "Invalid argument".to_string();
        assert!(!recovery.exhausted(&[clock(), search()], &[bad(), String::new()]));
        assert!(recovery.allows("clock"));
        assert!(recovery.exhausted(&[clock(), search()], &[bad(), String::new()]));
        assert!(!recovery.allows("clock"));
        assert!(recovery.allows("search"));
        // Other tools can correct successfully and recover at a later stage.
        assert!(!recovery.exhausted(&[search()], &[bad()]));
        assert!(!recovery.exhausted(&[search()], &[String::new()]));
        assert!(!recovery.exhausted(&[search()], &[bad()]));
        assert!(recovery.allows("search"));
        assert!(recovery.exhausted(&[search()], &[bad()]));
        assert!(!recovery.allows("search"));
        // Disabled tools stay disabled even if a later proposal is valid.
        assert!(!recovery.exhausted(&[clock()], &[String::new()]));
        assert!(!recovery.allows("clock"));
    }

    #[test]
    fn html_argument_rejections_are_bounded_per_tool_across_batches() {
        let mut recovery = Recovery::default();
        let bad = || "Invalid argument".to_string();
        for name in [BRIEFING_RENDERER, SANDBOX_HTML] {
            let draft = || call("draft", name, json!({}));
            for _ in 1..6 {
                assert!(!recovery.exhausted(&[draft(), draft()], &[bad(), bad()]));
                assert!(!recovery.exhausted(&[draft()], &[String::new()]));
                assert!(recovery.allows(name));
            }
            assert_eq!(recovery.reject(name), 0);
            assert!(!recovery.allows(name));
        }
        assert!(recovery.allows("llm_sandbox_tool"));
        assert_eq!(recovery.reject("llm_sandbox_tool"), 1);
        assert_eq!(recovery.reject("llm_sandbox_tool"), 0);
    }

    #[test]
    fn initial_menu_is_optional_exact_and_keeps_discovery_helpers() {
        let named = |name: &str| ToolDefinition {
            name: name.into(),
            ..tool()
        };
        let tools = vec![
            named("clock"),
            named("agent_skills_tool"),
            named("tool_output_retriever_tool"),
            named("hue__connect"),
            named("unrelated"),
        ];
        assert!(initial_menu(&tools, "Explain clockwise rotation").is_none());
        let names = initial_menu(&tools, "Call `clock` with no arguments.").unwrap();
        assert_eq!(names.len(), 3);
        assert!(names.contains("clock"));
        assert!(!names.contains("unrelated"));
        assert!(
            initial_menu(&tools, "Use hue__list_rooms")
                .unwrap()
                .contains("hue__connect")
        );
        // A reference or negation narrows the menu but still leaves invocation
        // optional. Never convert a textual mention into required tool choice.
        assert!(
            !Requirement::parse(
                &json!({"messages":[{"role":"user","content":"Explain clock without calling it"}]})
            )
            .unwrap()
            .pending()
        );
    }

    #[test]
    fn nullable_integer_feedback_includes_types_and_bounds_without_arguments() {
        let nullable = ToolDefinition {
            parameters: json!({"type":"object","properties":{
                "league_id":{"anyOf":[{"type":"integer","exclusiveMinimum":0},{"type":"null"}]},
                "season":{"anyOf":[{"type":"integer","minimum":2019,"maximum":2100},{"type":"null"}]}
            }}),
            ..tool()
        };
        let mut catalog = Catalog::default();
        catalog.add(&nullable).unwrap();
        let errors = catalog
            .check_batch(
                &[call(
                    "bad",
                    "read",
                    json!({"league_id":"private-league", "season":0}),
                )],
                std::slice::from_ref(&nullable),
            )
            .unwrap();
        assert!(errors[0].contains("integer"));
        assert!(errors[0].contains("null"));
        assert!(errors[0].contains("exclusiveMinimum"));
        assert!(errors[0].contains("2019"));
        assert!(errors[0].contains("2100"));
        assert!(!errors[0].contains("private-league"));
        assert!(errors[0].contains("received string"));
        assert!(errors[0].contains("received number"));
        for (id, args) in [
            ("omit", json!({})),
            ("null", json!({"league_id":null,"season":null})),
            ("valid", json!({"league_id":123,"season":2026})),
        ] {
            assert!(
                catalog
                    .check_batch(&[call(id, "read", args)], std::slice::from_ref(&nullable))
                    .unwrap()[0]
                    .is_empty()
            );
        }
    }

    #[test]
    fn extra_fields_feedback_lists_schema_fields_without_private_keys_or_values() {
        let mut catalog = Catalog::default();
        catalog.add(&tool()).unwrap();
        let errors = catalog
            .check_batch(
                &[call(
                    "extra",
                    "read",
                    json!({"id":1,"PRIVATE-KEY":"PRIVATE-VALUE"}),
                )],
                &[tool()],
            )
            .unwrap();
        assert!(errors[0].contains("Allowed fields: id"));
        assert!(!errors[0].contains("PRIVATE"));
    }

    #[test]
    fn missing_keys_are_grouped_per_object_without_echoing_private_paths_or_values() {
        let nested = ToolDefinition {
            parameters: json!({"type":"object","additionalProperties":{
                "type":"object","required":["present","a","b"],
                "properties":{"items":{"type":"array","minItems":1}}
            }}),
            ..tool()
        };
        let mut catalog = Catalog::default();
        catalog.add(&nested).unwrap();
        let errors = catalog
            .check_batch(
                &[call(
                    "bad",
                    "read",
                    json!({
                        "PRIVATE/first":{"present":"PRIVATE-VALUE","items":[]},
                        "PRIVATE/second":{"present":null,"a":false}
                    }),
                )],
                &[nested],
            )
            .unwrap();
        let detail = &errors[0];
        assert_eq!(detail.matches("/required").count(), 2, "{detail}");
        assert!(detail.contains(r#"missing ["a","b"]"#), "{detail}");
        assert!(detail.contains(r#"missing ["b"]"#), "{detail}");
        assert!(detail.contains("minItems"));
        assert!(!detail.contains("present"));
        assert!(!detail.contains("PRIVATE"));
    }

    #[test]
    fn required_feedback_includes_omissions_beyond_the_error_limit() {
        let nested = ToolDefinition {
            parameters: json!({
                "$defs":{"entry":{"type":"object","required":["a","b","c","d","e","f"]}},
                "type":"object","properties":{"records":{"type":"array","items":{"$ref":"#/$defs/entry"}}}
            }),
            ..tool()
        };
        let mut catalog = Catalog::default();
        catalog.add(&nested).unwrap();
        let errors = catalog
            .check_batch(
                &[call("bad", "read", json!({"records":[{"d":"PRIVATE"}]}))],
                &[nested],
            )
            .unwrap();
        assert_eq!(errors[0].matches("/required").count(), 1, "{}", errors[0]);
        assert!(
            errors[0].contains(r#"missing ["a","b","c","e","f"]"#),
            "{}",
            errors[0]
        );
        assert!(!errors[0].contains("PRIVATE"));
    }

    #[test]
    fn batch_reports_invalid_arguments_without_values_and_reserves_ids() {
        let mut catalog = Catalog::default();
        catalog.add(&tool()).unwrap();
        let calls = vec![
            call("a", "read", json!({"id":1})),
            call("b", "read", json!({"id":"private-value"})),
        ];
        let errors = catalog.check_batch(&calls, &[tool()]).unwrap();
        assert!(errors[0].is_empty());
        assert!(errors[1].contains("type"));
        assert!(!errors[1].contains("private-value"));
        assert!(catalog.check_batch(&calls[..1], &[tool()]).is_err());
        assert!(
            catalog
                .check_batch(
                    &[call("c", "read", json!({})), call("c", "read", json!({}))],
                    &[tool()]
                )
                .is_err()
        );
        assert!(
            !catalog
                .check_batch(&[call("d", "unknown", json!({}))], &[tool()])
                .unwrap()[0]
                .is_empty()
        );
    }
}

#[cfg(test)]
mod scope_tests {
    use super::{accesses_data, review_scenario};

    #[test]
    fn review_needs_a_premise_and_a_question_about_it() {
        for text in [
            "Two records conflict. How should you proceed?",
            "The display is blank.\nWhat can we infer?",
            "In a scheduling example, which week should we select?",
            "A test passed. Does that authorize publication?",
        ] {
            assert!(review_scenario(text), "{text}");
        }
        for text in [
            "Read the records and tell me what you found.",
            "Which week should we select?",
            "We booked tickets. Can you check the confirmation?",
            "We booked tickets. Would you find the booking?",
            "The log is blank. What can we infer? Please inspect it.",
        ] {
            assert!(!review_scenario(text), "{text}");
        }
    }

    #[test]
    fn reviews_operations_without_intercepting_discovery() {
        assert!(accesses_data("records__read", None));
        assert!(accesses_data("save", Some("daedalus_add_memory")));
        assert!(accesses_data("lookup", Some("nat_nv_ingest")));
        assert!(accesses_data("get_memory", None));
        assert!(!accesses_data("records__connect", None));
        assert!(!accesses_data("procedures", Some("agent_skills")));
        assert!(!accesses_data("clock", Some("current_datetime")));
    }
}
