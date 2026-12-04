//! Compare source identities and passages across successful discovery calls within one run.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MAX_PASSAGES: usize = 2048;
const CODE_COVERAGE: &str = "Code search is a partial index. Open the pinned README for documented behavior and the exact definition for implementation details. For an apparent gap, list the repository root at the requested ref and inspect relevant files. A similarly named identifier does not establish the requested fact.";
const GUIDANCE: &str = "These search results contain only sources or passages already returned. If an inspected source establishes the requested fact, cite it and answer now. Otherwise switch to a direct read. For a pinned repository, open its top-level README and inspect the directory at the requested revision for the implementation. A code search can omit documentation. Read the relevant files before declaring a field missing. A similarly named field is not evidence for the requested one.";

#[derive(Default)]
pub struct SourceSearch {
    seen: HashSet<[u8; 32]>,
    repeated: usize,
    observed: bool,
}

impl SourceSearch {
    pub fn guidance(&mut self, body: &str, code_search: bool) -> Option<&'static str> {
        let first_result = !self.observed;
        if self.observe(body) {
            return Some(GUIDANCE);
        }
        (code_search && first_result && self.observed).then_some(CODE_COVERAGE)
    }

    // Ignore query echoes, rank changes and request IDs. An unrecognized or
    // partly opaque result must never be mistaken for an empty result.
    fn observe(&mut self, body: &str) -> bool {
        let Some(next) = fingerprints(body) else {
            self.repeated = 0;
            self.observed = false;
            return false;
        };
        let mut novel = !self.observed;
        self.observed = true;
        for fingerprint in next {
            if self.seen.contains(&fingerprint) {
                continue;
            }
            if self.seen.len() == MAX_PASSAGES {
                self.seen.clear();
            }
            self.seen.insert(fingerprint);
            novel = true;
        }
        self.repeated = if novel {
            0
        } else {
            self.repeated.saturating_add(1)
        };
        matches!(self.repeated, 1 | 3)
    }
}

fn fingerprints(body: &str) -> Option<Vec<[u8; 32]>> {
    let mut result = Vec::new();
    for row in source_rows(body)? {
        let source = ["html_url", "link", "url", "source_id", "node_id", "path"]
            .iter()
            .find_map(|key| row[*key].as_str().filter(|s| !s.is_empty()))?;
        let mut hash = Sha256::new();
        hash.update(source.as_bytes());
        if let Some(repo) = row["repository"]["full_name"].as_str() {
            hash.update([0]);
            hash.update(repo.as_bytes());
        }
        for field in [
            "sha",
            "title",
            "snippet",
            "passage",
            "text",
            "body",
            "description",
            "content",
        ] {
            if let Some(value) = row.get(field) {
                hash.update([0]);
                hash.update(field);
                hash.update(value.to_string().as_bytes());
            }
        }
        result.push(hash.clone().finalize().into());
        if let Some(matches) = row["text_matches"].as_array() {
            for part in matches {
                let mut passage = hash.clone();
                passage.update([0]);
                passage.update(part.get("fragment").unwrap_or(part).to_string().as_bytes());
                result.push(passage.finalize().into());
            }
        }
    }
    Some(result)
}

fn source_rows(body: &str) -> Option<Vec<Value>> {
    if let Some((_, encoded)) = body.rsplit_once("<searchresults>") {
        let payload: Value =
            serde_json::from_str(encoded.strip_suffix("</searchresults>")?).ok()?;
        if payload.get("organic_results").is_none() && body.contains("No results returned.") {
            return Some(vec![]);
        }
        return payload["organic_results"].as_array().cloned();
    }
    let envelope: Value = serde_json::from_str(body).ok()?;
    fn rows(value: &Value) -> Option<&Vec<Value>> {
        value
            .as_array()
            .or_else(|| value["items"].as_array())
            .or_else(|| value["results"].as_array())
    }
    if let Some(list) = rows(&envelope["structuredContent"]) {
        return Some(list.clone());
    }
    let mut result = Vec::new();
    let blocks = envelope["content"].as_array()?;
    if blocks.is_empty() {
        return None;
    }
    for block in blocks {
        let value: Value = serde_json::from_str(block["text"].as_str()?).ok()?;
        result.extend(rows(&value)?.iter().cloned());
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reordered_hits_steer_and_new_passages_restore_progress() {
        let result = |items: Value| {
            json!({"content":[{"type":"text","text":json!({"items":items}).to_string()}]})
                .to_string()
        };
        let a = json!({"html_url":"a","snippet":"one"});
        let b = json!({"html_url":"b","snippet":"two"});
        let mut state = SourceSearch::default();
        assert!(!state.observe(&result(json!([a, b]))));
        assert!(state.observe(&result(json!([b, a]))));
        assert!(!state.observe(&result(json!([a]))));
        assert!(state.observe(&result(json!([a]))));
        assert!(!state.observe(&result(json!([{"html_url":"a","snippet":"fresh"}]))));
        assert!(state.observe(&result(json!([a]))));
        assert!(!state.observe("unrecognized"));
        assert!(!state.observe(&result(json!([a]))));
    }

    #[test]
    fn explains_code_index_coverage_only_when_a_result_is_recognized() {
        let mut state = SourceSearch::default();
        let empty = r#"{"structuredContent":{"items":[]}}"#;
        assert_eq!(state.guidance("unrecognized", true), None);
        assert_eq!(state.guidance(empty, true), Some(CODE_COVERAGE));
        assert_eq!(state.guidance(empty, true), Some(GUIDANCE));
        assert_eq!(SourceSearch::default().guidance(empty, false), None);
    }

    #[test]
    fn counts_new_fragments_and_preserves_opaque_results() {
        let response = |parts: Value| {
            json!({"structuredContent":{"items":[{"path":"code.rs","text_matches":parts}]}})
                .to_string()
        };
        let mut state = SourceSearch::default();
        assert!(!state.observe(&response(
            json!([{"fragment":"alpha","matches":[0]}, {"fragment":"beta"}])
        )));
        assert!(state.observe(&response(
            json!([{"fragment":"beta"},{"fragment":"alpha","matches":[4]}])
        )));
        assert!(!state.observe(&response(json!([{"fragment":"new paragraph"}]))));
        assert!(!state.observe(r#"{"structuredContent":{"other":"nonempty"},"content":[]}"#));
        assert!(!state.observe(&response(json!([{"fragment":"alpha"}]))));
    }

    #[test]
    fn empty_results_and_perplexity_metadata() {
        let mut state = SourceSearch::default();
        for (query, expected) in [("one", false), ("two", true), ("three", false)] {
            let body = format!(
                "No results returned.\n<searchresults>{{\"query\":\"{query}\"}}</searchresults>"
            );
            assert_eq!(state.observe(&body), expected);
        }
        assert!(!state.observe(
            r#"<searchresults>{"organic_results":[{"link":"a","snippet":"new"}]}</searchresults>"#
        ));
    }
}
