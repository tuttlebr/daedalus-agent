//! Autonomous results use validated tool arguments, never free-form model text.
use anyhow::{Result, bail};
use rig_core::completion::ToolDefinition;
use serde_json::{Value, json};

pub const TOOL: &str = "submit_autonomous_result";
pub const INVALID_REPORT_MESSAGE: &str = "The automation could not produce a valid final report";

/// The runtime can attest to attempted mutations only for a tracked charter task.
#[derive(Debug)]
pub struct InvalidReport {
    pub mutation_attempted: bool,
    pub summary_only: bool,
    pub submissions: usize,
}

impl std::fmt::Display for InvalidReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(INVALID_REPORT_MESSAGE)
    }
}

impl std::error::Error for InvalidReport {}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Validation {
    pub problem: String,
    #[serde(default)]
    pub fallback_summary: Option<String>,
    #[serde(default)]
    pub summary_only: bool,
}
/// Retain the validated findings for this run only. The original schema in
/// the catalog remains authoritative after merging the correction.
pub struct SummaryRepair {
    pub findings: Value,
    pub fallback: Option<String>,
}

impl SummaryRepair {
    pub fn advertise(tool: &mut ToolDefinition) {
        // Use the requesting worker's limit, including during a mixed rollout.
        let outcome = &tool.parameters["properties"]["outcome"];
        let outcome = outcome["$ref"]
            .as_str()
            .and_then(|reference| reference.strip_prefix('#'))
            .and_then(|pointer| tool.parameters.pointer(pointer))
            .unwrap_or(outcome);
        let mut summary = json!({"type":"string","minLength":1,"pattern":r"\S"});
        if let Some(limit) = outcome["properties"]["summary"]["maxLength"].as_u64() {
            summary["maxLength"] = json!(limit);
        }
        tool.description = "Send only outcome.summary. Preserve the requested detail and any unresolved gaps. All other fields are saved.".into();
        tool.parameters = json!({
            "type":"object", "additionalProperties":false, "required":["outcome"],
            "properties":{"outcome":{
                "type":"object","additionalProperties":false,"required":["summary"],
                "properties":{"summary":summary}
            }}
        });
    }

    pub fn merge(&self, revision: &Value) -> Value {
        let mut result = self.findings.clone();
        result["outcome"]["summary"] = revision["outcome"]["summary"].clone();
        result
    }
}

/// JSON Schema rejects a missing, blank or oversized note before the semantic
/// validator can inspect the rest. Only bypass that early exit for this field.
pub fn valid_except_summary(schema: &Value, draft: &Value) -> Result<bool> {
    if !draft["outcome"].is_object() {
        return Ok(false);
    }
    let mut trial = draft.clone();
    trial["outcome"]["summary"] = json!("Pending.");
    Ok(crate::tool_contracts::validator(schema)?.is_valid(&trial))
}

/// Match the worker's UTF-8 document budget. Never truncate a page or
/// elevate ordinary tool output to a public response.
pub fn take_document(content: &mut String) -> Option<String> {
    if content.len() > 4 * 1024 * 1024
        || !content.starts_with("```html\n")
        || !content.ends_with("\n```")
    {
        *content = "The page was incomplete or exceeded the 4 MiB delivery limit. Report the gap and give the sourced findings.".into();
        return None;
    }
    Some(std::mem::replace(content,
        "The validated HTML will accompany the report. Include a short description, evidence and any gaps. Do not reproduce the page.".into()))
}

pub const GUIDANCE: &str = "Finish this autonomous cycle by calling submit_autonomous_result alone, after other tools finish. Its arguments are the final result. Do not return the result as assistant text. Use completed evidence; do not repeat research or actions to format the result.";

pub fn definition(body: &Value, autonomy: bool) -> Result<Option<ToolDefinition>> {
    let Some(schema) = body.get("autonomy_output_schema") else {
        return Ok(None);
    };
    fn local_refs(value: &Value) -> bool {
        match value {
            Value::Object(fields) => fields.iter().all(|(key, value)| {
                if key == "$ref" || key == "$dynamicRef" {
                    value
                        .as_str()
                        .is_some_and(|reference| reference.starts_with('#'))
                } else {
                    local_refs(value)
                }
            }),
            Value::Array(items) => items.iter().all(local_refs),
            _ => true,
        }
    }
    if !autonomy
        || schema["type"] != "object"
        || !schema["properties"].is_object()
        || schema["additionalProperties"] != false
        || schema.to_string().len() > 32 * 1024
        || !local_refs(schema)
    {
        bail!("Invalid autonomous output schema");
    }
    crate::tool_contracts::validator(schema)?;
    Ok(Some(ToolDefinition {
        name: TOOL.into(),
        description: GUIDANCE.into(),
        parameters: schema.clone(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn correction_uses_the_callers_summary_limit() {
        for limit in [600, 16000] {
            let schema = json!({
                "type":"object","additionalProperties":false,
                "properties":{"outcome":{"$ref":"#/$defs/ActionOutcome"}},
                "$defs":{"ActionOutcome":{"type":"object","properties":{
                    "summary":{"type":"string","maxLength":limit}
                }}}
            });
            let mut tool = definition(&json!({"autonomy_output_schema":schema}), true)
                .unwrap()
                .unwrap();
            SummaryRepair::advertise(&mut tool);
            let field = &tool.parameters["properties"]["outcome"]["properties"]["summary"];
            assert_eq!(field["maxLength"], limit);
            assert_eq!(field["pattern"], r"\S");
        }
    }

    #[test]
    fn whitespace_only_required_text_fails_the_worker_schema_pattern() {
        // The worker strips text before publication; its schema marks
        // required strings with a non-space pattern that this validator uses.
        let schema = json!({"type":"object","additionalProperties":false,
            "required":["summary"],
            "properties":{"summary":{"type":"string","minLength":1,"pattern":"\\S"}}});
        let tool = definition(&json!({"autonomy_output_schema":schema}), true)
            .unwrap()
            .unwrap();
        let validator = crate::tool_contracts::validator(&tool.parameters).unwrap();
        assert!(!validator.is_valid(&json!({"summary":" \n\t"})));
        assert!(validator.is_valid(&json!({"summary":" Done. "})));
    }

    #[test]
    fn output_schema_is_scoped_and_cannot_resolve_external_references() {
        let schema = json!({"type":"object", "properties":{"summary":{"type":"string"}},
            "required":["summary"], "additionalProperties":false});
        let body = json!({"autonomy_output_schema":schema});
        assert!(definition(&body, false).is_err());
        assert_eq!(definition(&body, true).unwrap().unwrap().parameters, schema);
        assert!(definition(&json!({}), false).unwrap().is_none());
        for value in [
            json!(null),
            json!({"type":"array"}),
            json!({
                "type":"object","properties":{},"additionalProperties":false,
                "$ref":"file:///private-schema.json"
            }),
        ] {
            assert!(definition(&json!({"autonomy_output_schema":value}), true).is_err());
        }
    }
}
