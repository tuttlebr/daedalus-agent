//! Keep the strongest task hit and use at most one slot for a scoped preference.
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub(super) struct Rule {
    pub title: String,
    pub setting: Option<String>,
    pub direct: bool,
    topic: Regex,
    intent: Regex,
    exclude: Option<Regex>,
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    let rules: Vec<Value> = serde_json::from_str(include_str!(
        "../../../nat_helpers/src/nat_helpers/hindsight_page_rules.json"
    ))
    .unwrap();
    let compile = |pattern: &str| Regex::new(&format!("(?i){pattern}")).unwrap();
    rules
        .iter()
        .map(|row| Rule {
            title: row["title"].as_str().unwrap().into(),
            direct: row["direct"].as_bool().unwrap_or(false),
            setting: row["setting"].as_str().map(str::to_owned),
            topic: compile(row["topic"].as_str().unwrap()),
            intent: compile(row["intent"].as_str().unwrap()),
            exclude: row["exclude"].as_str().map(compile),
        })
        .collect()
});

pub(super) fn rule(hint: &str) -> Option<&'static Rule> {
    let query = hint.split_whitespace().collect::<Vec<_>>().join(" ");
    RULES.iter().find(|rule| {
        rule.topic.is_match(&query)
            && rule.intent.is_match(&query)
            && !rule.exclude.as_ref().is_some_and(|re| re.is_match(&query))
    })
}

pub(super) fn scope(hint: &str) -> Option<String> {
    static SCOPE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(?:project|task):[a-z0-9][a-z0-9_-]{0,47}").unwrap());
    let mut scope = None;
    for found in SCOPE.find_iter(hint) {
        if hint[found.end()..]
            .chars()
            .next()
            .is_some_and(|c| !c.is_whitespace() && !".!?,".contains(c))
        {
            continue;
        }
        let name = found.as_str().to_ascii_lowercase();
        if scope.as_ref().is_some_and(|s| s != &name) {
            return None;
        }
        scope = Some(name);
    }
    Some(scope.unwrap_or_else(|| "global".into()))
}

fn topic(name: &str) -> &str {
    static ORDINAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+[.)]\s+").unwrap());
    let name = name.trim();
    let name = ORDINAL
        .find(name)
        .map_or(name, |prefix| &name[prefix.end()..]);
    name.rsplit(" — ").next().unwrap_or(name)
}

/// Never manufacture an ID or search a second bank. Ambiguity preserves rank.
pub(super) fn select<'a>(hits: &'a Value, preferred: Option<&str>) -> Vec<&'a str> {
    let mut ids = Vec::new();
    let mut matches = Vec::new();
    for hit in hits.as_array().into_iter().flatten().take(10) {
        let Some(id) = hit["id"].as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        if ids.len() < 2 && !ids.contains(&id) {
            ids.push(id);
        }
        if let Some(title) = preferred
            && hit["name"].as_str().map(topic) == Some(title)
        {
            matches.push(id);
        }
    }
    if let [id] = matches.as_slice()
        && !ids.contains(id)
    {
        ids.truncate(1);
        ids.push(id);
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn intent_and_selection_match_the_shared_contract() {
        let examples: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/memory-page-selection.json"
        ))
        .unwrap();
        for (name, queries) in examples.as_object().unwrap() {
            let expected = (name != "ordinary").then_some(name.as_str());
            for query in queries.as_array().unwrap() {
                assert_eq!(
                    rule(query.as_str().unwrap()).map(|r| r.title.as_str()),
                    expected,
                    "{query}"
                );
            }
            let mut hits = json!([{"id":"task"}, {"id":"second"}, {"id":"third"},
                {"id":"rule","name":format!("02. Example — {name}")}]);
            let second = if expected.is_some() { "rule" } else { "second" };
            assert_eq!(select(&hits, expected), ["task", second]);
            hits[2]["name"] = json!(name);
            assert_eq!(select(&hits, expected), ["task", "second"]);
        }
        let hits =
            json!([{"id":""}, {"id":"task","name":"Policy"}, {"id":"task"}, {"id":"second"}]);
        assert_eq!(select(&hits, Some("Policy")), ["task", "second"]);
        assert_eq!(select(&hits, Some("Missing")), ["task", "second"]);
    }
}
