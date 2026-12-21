//! Interactive daily editions. Keep source discovery bounded and preserve completed reads.
use crate::output;
use chrono::{Datelike, NaiveDate};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

/// Only the ordinary edition uses household defaults. A longer request can
/// specify sources, exclusions or a different audience and must retain them.
pub fn standard_request(query: &str) -> bool {
    static STANDARD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        r"(?i)^\s*(?:please\s+)?(?:(?:can|could|would) you\s+)?",
        r"(?:(?:run|prepare|fetch|generate|create|show|get|give|send|provide|read|make)(?: me)?\s+)?",
        r"(?:(?:my|the|today['’]s)\s+)?(?:daily (?:summary|summry|briefing|brief)|morning brief(?:ing)?|catch me up on today)",
        r"(?: for today| today)?(?:,? please)?[?!.\s]*$"
    )).unwrap()
    });
    STANDARD.is_match(query)
}

pub const MATCHUPS: &str = "espn_mcp_server__get_matchups";
pub const FEED: &str = "curated_feed_search_tool";

/// An alternate spelling must never overwrite a different score or section.
fn put_once(object: &mut Map<String, Value>, key: &str, value: Value) -> Option<()> {
    match object.get(key) {
        Some(existing) => (existing == &value).then_some(()),
        None => {
            object.insert(key.into(), value);
            Some(())
        }
    }
}

/// Only the v1 renderer owns the masthead. Keep titles on stories, weather,
/// reminders and every other nested object. Never construct a source or
/// silently remove a row. The caller validates the entire result.
pub fn normalize_edition(draft: &mut Value, args: &Value) -> Option<()> {
    let edition = draft.as_object_mut()?;
    if edition
        .get("title")
        .is_some_and(|v| v.is_string() || v.is_null())
    {
        edition.remove("title");
    }
    if let Some(lead) = edition.get_mut("lead").and_then(Value::as_object_mut)
        && lead.get("figure").is_some_and(Value::is_null)
    {
        lead.remove("figure");
    }
    for key in ["fantasy", "fantasy_rows"] {
        for rows in [edition.remove(key), args.get(key).cloned()]
            .into_iter()
            .flatten()
        {
            let board = edition.entry("scoreboard").or_insert_with(|| json!({}));
            put_once(board.as_object_mut()?, "fantasy", rows)?;
        }
    }
    let Some(board) = edition.get_mut("scoreboard") else {
        return Some(());
    };
    let board = board.as_object_mut()?;
    if let Some(rows) = board.remove("fantasy_rows") {
        put_once(board, "fantasy", rows)?;
    }
    if board.contains_key("fantasy") || board.contains_key("teams") {
        board.entry("teams").or_insert_with(|| json!([]));
        board.entry("fantasy").or_insert_with(|| json!([]));
    }
    let fantasy = board.get_mut("fantasy")?;
    if let Some(wrapper) = fantasy.as_object_mut()
        && wrapper.len() == 1
    {
        *fantasy = wrapper.remove("rows")?;
    }
    for row in fantasy.as_array_mut()? {
        let row = row.as_object_mut()?;
        for (alias, field) in [
            ("league_name", "league"),
            ("current_score", "score"),
            ("projected_final", "projected"),
            ("projection", "projected"),
        ] {
            if let Some(value) = row.remove(alias) {
                put_once(row, field, value)?;
            }
        }
        for field in ["score", "projected"] {
            if let Some(value) = row.get_mut(field) {
                match value {
                    Value::Number(n) => *value = Value::String(n.to_string()),
                    Value::Null => *value = Value::String("Unavailable".into()),
                    _ => {}
                }
            }
        }
        if row
            .get("alert")
            .is_some_and(|v| v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()))
        {
            row.remove("alert");
        }
    }
    Some(())
}

/// Track attempts, including byes and unavailable results. Never infer a
/// verified score or retry a failed read from the number of leagues seen.
#[derive(Default)]
pub struct MatchupChecks(std::collections::HashSet<u64>);

impl MatchupChecks {
    pub fn record(&mut self, args: &Value) {
        if let Some(id) = args["league_id"].as_u64().filter(|id| *id > 0) {
            self.0.insert(id);
        }
    }

    pub fn guidance(&self) -> Option<&'static str> {
        match self.0.len() {
            0 => Some(
                "If permitted and in season, use confirmed private IDs to call get_matchups for both leagues in parallel. The default covers only one. Never guess IDs. Mention gaps in text fallback.",
            ),
            1 => Some(
                "A bye or failed read covers one league. If permitted and in season, check the other league using its confirmed ID. Keep only verified rows. Mention gaps in text fallback.",
            ),
            _ => None,
        }
    }
}

/// RSS and web searches can arrive in either order in the same tool round.
/// Only fill an existing request, using public defaults from the workflow.
#[derive(Default)]
pub struct Discovery {
    feeds_started: bool,
    web_started: bool,
    suggested_feeds: bool,
    suggest_reads: bool,
    pub headlines: Vec<Value>,
}

impl Discovery {
    pub fn guidance(&mut self, feed_available: bool, page_available: bool) -> Option<&'static str> {
        if self.suggest_reads && page_available {
            self.suggest_reads = false;
            return Some(
                "Open the most promising new feed articles alongside local reads. Look beyond the lead topic, especially for wildlife, energy or culture. Keep supported stories through renderer corrections. The renderer can link additional publisher headlines separately.",
            );
        }
        if feed_available && !self.feeds_started && !self.suggested_feeds {
            self.suggested_feeds = true;
            return Some(
                "Pair curated_feed_search_tool mode=discover with the first public searches for this edition.",
            );
        }
        None
    }

    /// Keep only public citation fields from successful discovery in this run.
    /// A rejected renderer call must not consume them or require another search.
    pub fn record_feeds(
        &mut self,
        content: &str,
        now: chrono::DateTime<chrono::Utc>,
        seen: impl Fn(&str) -> bool,
    ) {
        let Ok(data) = serde_json::from_str::<Value>(content) else {
            return;
        };
        if data["success"] != true || data["mode"] != "discover" {
            return;
        }
        for row in data["results"].as_array().into_iter().flatten() {
            if row["success"] != true || row["ranking"] != "reranked" {
                continue;
            }
            for (rank, item) in row["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .take(3)
                .enumerate()
            {
                let (Some(title), Some(url), Some(scope), Some(published)) = (
                    item["title"].as_str(),
                    item["url"].as_str(),
                    item["feed_scope"].as_str(),
                    item["published"]
                        .as_str()
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()),
                ) else {
                    continue;
                };
                if item["evidence"] != "feed_summary"
                    || title.len() > 960
                    || url.len() > 2048
                    || scope.len() > 64
                    || published > now
                    || published < now - chrono::Duration::days(7)
                    || self.headlines.iter().any(|old| old["url"] == url)
                    || seen(url)
                {
                    continue;
                }
                if self.headlines.len() >= 30 {
                    return;
                }
                self.suggest_reads = true;
                self.headlines.push(json!({"title":title,"url":url,"feed_scope":scope,"published":published.to_rfc3339(),"rank":rank}));
            }
        }
    }

    pub fn batch(&mut self, name: &str, args: &Value, workflow: &Value) -> Option<Value> {
        match name {
            FEED if !self.feeds_started && args["mode"] == "discover" => {
                // A named first search also settles discovery. A later auto
                // query may be looking for a specific gap in that coverage.
                self.feeds_started = true;
                // The RSS factory also checks query/queries exclusivity and
                // whitespace. Leave invalid proposals for its normal diagnostic.
                let auto = |q: &Value| q.get("feed_scope").is_none_or(|s| s == "auto");
                let generic = if let Some(items) = args["queries"].as_array() {
                    args.get("query").is_none_or(|q| q == "")
                        && !items.is_empty()
                        && items.iter().all(|q| auto(q) && !blank(&q["query"]))
                } else {
                    !blank(&args["query"])
                };
                if !auto(args) || !generic {
                    return None;
                }
                let queries = workflow["daily_summary_feed_queries"].as_array()?;
                if queries.is_empty()
                    || queries
                        .iter()
                        .any(|q| auto(q) || blank(&q["feed_scope"]) || blank(&q["query"]))
                {
                    return None;
                }
                let top_k = args["top_k"].as_u64().unwrap_or(3).min(3);
                Some(json!({"mode":"discover","queries":queries,"top_k":top_k}))
            }
            "perplexity_search_tool" if !self.web_started => {
                // A filtered lookup may be a follow-up to a feed article.
                if args
                    .as_object()?
                    .iter()
                    .any(|(key, value)| match key.as_str() {
                        "query" | "max_results" => false,
                        "search_recency_filter" => value != "week" && value != "",
                        _ => value != "",
                    })
                {
                    return None;
                }
                let topics = workflow["daily_summary_discovery_queries"].as_array()?;
                if topics.len() != 5 || topics.iter().any(blank) {
                    return None;
                }
                self.web_started = true;
                Some(json!({"query":topics,"max_results":10,"search_recency_filter":"week"}))
            }
            _ => None,
        }
    }
}

fn blank(value: &Value) -> bool {
    value.as_str().is_none_or(|s| s.trim().is_empty())
}

/// An MCP server may send the identical object as both text and structured
/// content. Drop only a proven duplicate, retaining all envelope metadata.
pub fn deduplicate(name: &str, content: &mut String) {
    if !matches!(
        name.split_once("__"),
        Some((
            "espn_mcp_server" | "calendar_mcp_server" | "gmail_mcp_server",
            _
        ))
    ) {
        return;
    }
    let Ok(mut data) = serde_json::from_str::<Value>(content) else {
        return;
    };
    let Some([part]) = data["content"].as_array().map(Vec::as_slice) else {
        return;
    };
    if part.as_object().is_some_and(|m| m.len() == 2)
        && part["type"] == "text"
        && data["structuredContent"].is_object()
        && let Some(text) = part["text"].as_str()
        && let Ok(other) = serde_json::from_str::<Value>(text)
        && other == data["structuredContent"]
    {
        data.as_object_mut().unwrap().remove("content");
        *content = data.to_string();
    }
}

/// Use contiguous, verbatim windows. Schedule pages often start with several
/// screens of navigation. Rank game dates nearest the local edition day first.
pub fn page_preview(content: &str, url: &str, day: NaiveDate, retriever: &str) -> String {
    let chars: Vec<char> = content.chars().collect();
    let blocks: Vec<_> = chars
        .chunks(1000)
        .map(|v| v.iter().collect::<String>())
        .collect();
    let schedule = url.to_ascii_lowercase().contains("schedule");
    let mut selected = std::collections::BTreeSet::from([0]);
    if schedule {
        let mut hits = Vec::new();
        let lower: Vec<_> = blocks.iter().map(|b| b.to_ascii_lowercase()).collect();
        for offset in -14i64..=14 {
            let Some(date) = day.checked_add_signed(chrono::Duration::days(offset)) else {
                continue;
            };
            let mut terms = vec![
                date.format("%Y-%m-%d").to_string(),
                date.format("%m/%d").to_string(),
            ];
            for format in ["%b", "%B"] {
                let month = date.format(format).to_string().to_lowercase();
                terms.extend([
                    format!("{} {}", month, date.day()),
                    format!("{} {:02}", month, date.day()),
                ]);
            }
            // Ignore the scrape timestamp in the first block. It is already retained.
            for (i, text) in lower.iter().enumerate().skip(1) {
                if terms.iter().any(|term| {
                    text.match_indices(term).any(|(pos, _)| {
                        !text[pos + term.len()..].starts_with(|c: char| c.is_ascii_digit())
                    })
                }) {
                    hits.push((offset.abs(), i));
                }
            }
        }
        hits.sort_unstable();
        for (_, i) in hits {
            selected.extend([i.saturating_sub(1), i, (i + 1).min(blocks.len() - 1)]);
            if selected.len() >= 8 {
                break;
            }
        }
    }
    for i in 0..blocks.len() {
        if selected.len() >= 8 {
            break;
        }
        selected.insert(i);
    }
    let excerpts: Vec<_> = selected
        .into_iter()
        .map(|i| json!({"offset":i*1000,"text":blocks[i]}))
        .collect();
    json!({output::MARKER:{"reference":output::reference(content),"retrieve_with":retriever,
         "retrieval":"Partial page. Search the original for dates, teams or missing details before making claims. An omitted fact is unknown."},
         "source":{"url":url},"original_chars":chars.len(),"excerpts":excerpts}).to_string()
}

/// Last resort if the separate, tool-free writer also times out. Only use
/// typed current public observations. Never copy mail, memory, or scraped prose.
pub fn forecast(content: &str) -> Option<String> {
    let data: Value = serde_json::from_str(content).ok()?;
    let f = &data["forecast"];
    if f["status"] != "ok" || f["freshness"] != "current" {
        return None;
    }
    let url = f["source_url"].as_str()?;
    if !url.starts_with("https://api.weather.gov/gridpoints/")
        || !url.ends_with("/forecast")
        || !url
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b":/.,-".contains(&c))
    {
        return None;
    }
    let safe = |v: &Value| {
        v.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 96
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || " ,.-'".contains(c))
        })
    };
    let mut lines = vec![];
    for period in f["periods"].as_array()?.iter().take(3) {
        if !safe(&period["name"])
            || !safe(&period["shortForecast"])
            || !matches!(period["temperatureUnit"].as_str(), Some("F" | "C"))
        {
            continue;
        }
        lines.push(format!(
            "- **{}**  {}, {}°{}",
            period["name"].as_str()?,
            period["shortForecast"].as_str()?,
            period["temperature"].as_i64()?,
            period["temperatureUnit"].as_str()?
        ));
    }
    if lines.is_empty() {
        return None;
    }
    let place = &data["location"];
    let location = if safe(&place["city"]) && safe(&place["state"]) {
        format!(
            " for {}, {}",
            place["city"].as_str()?,
            place["state"].as_str()?
        )
    } else {
        String::new()
    };
    Some(format!(
        "## The Daily Daedalus\n\nThe full edition timed out. Here’s the [National Weather Service forecast{location}]({url}).\n\n{}",
        lines.join("\n")
    ))
}

pub fn edition_day(skill: &str) -> Option<NaiveDate> {
    skill.lines().find_map(|line| {
        let data: Value = serde_json::from_str(line).ok()?;
        if data["source"] != "daily_summary_runtime_clock" {
            return None;
        }
        chrono::DateTime::parse_from_rfc3339(data["local"].as_str()?)
            .ok()
            .map(|t| t.date_naive())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_headlines_require_recent_ranked_publication_and_never_carry_excerpts() {
        let mut discovery = Discovery::default();
        let now = "2026-12-21T12:00:00Z".parse().unwrap();
        assert!(discovery.guidance(false, true).is_none());
        assert!(discovery.guidance(true, false).is_some());
        assert!(discovery.guidance(true, true).is_none());
        for (date, ranking, success, path) in [
            ("2026-12-14T11:59:00Z", "reranked", true, "stale"),
            ("2026-12-21T12:01:00Z", "reranked", true, "future"),
            ("", "reranked", true, "undated"),
            ("2026-12-21T09:00:00Z", "unranked", true, "unranked"),
            ("2026-12-21T09:00:00Z", "reranked", false, "failed"),
            ("2026-12-21T09:00:00Z", "reranked", true, "seen"),
            ("2026-12-21T09:00:00Z", "reranked", true, "new"),
        ] {
            let source = json!({"evidence":"feed_summary","feed_scope":"aldf","title":"Ruling","url":format!("https://aldf.org/{path}"),"published":date,"excerpt":"discard","fetched_at":now});
            let result = json!({"success":true,"mode":"discover","results":[{"success":success,"ranking":ranking,"sources":[source,source]}]});
            discovery.record_feeds(&result.to_string(), now, |url| url.ends_with("/seen"));
        }
        assert_eq!(discovery.headlines.len(), 1);
        assert_eq!(discovery.headlines[0]["url"], "https://aldf.org/new");
        assert!(discovery.headlines[0].get("excerpt").is_none());
        assert!(discovery.guidance(false, false).is_none());
        assert!(discovery.guidance(false, true).is_some());
        assert!(discovery.guidance(false, true).is_none());
    }

    #[test]
    fn edition_cleanup_preserves_nested_titles_and_fantasy_evidence() {
        let source = json!({"kind":"tool","label":"ESPN","refs":["espn_mcp_server"]});
        let row = json!({"league_name":"North","current_score":0,"projection":null,"source":source,"alert":null});
        let other = json!({"league":"South","score":"Bye","projected":"Bye","source":source,"alert":"Set lineup"});
        let mut draft = json!({"title":"Discard", "lead":{"figure":null,"headline":"Lead"},
            "day_ahead":{"weather":{"title":"Forecast"}},"fantasy_rows":[row,other]});
        normalize_edition(&mut draft, &json!({})).unwrap();
        assert_eq!(
            draft,
            json!({"lead":{"headline":"Lead"},"day_ahead":{"weather":{"title":"Forecast"}},
            "scoreboard":{"teams":[],"fantasy":[
                {"league":"North","score":"0","projected":"Unavailable","source":source},other]}})
        );
        let before = draft.clone();
        normalize_edition(&mut draft, &json!({})).unwrap();
        assert_eq!(draft, before);
    }

    #[test]
    fn fantasy_rows_need_unambiguous_placement_and_values() {
        let mut draft = json!({"scoreboard":{"teams":[{"team":"A"}]}});
        let rows = json!([{"league":"West","score":"7–2","projected_final":13.5}]);
        normalize_edition(&mut draft, &json!({"fantasy":{"rows":rows}})).unwrap();
        assert_eq!(draft["scoreboard"]["teams"][0]["team"], "A");
        assert_eq!(draft["scoreboard"]["fantasy"][0]["projected"], "13.5");
        assert!(draft["scoreboard"]["fantasy"][0].get("source").is_none());
        for mut bad in [
            json!({"scoreboard":{"fantasy":[]},"fantasy":rows}),
            json!({"scoreboard":{"fantasy":rows,"fantasy_rows":[]}}),
            json!({"fantasy":[{"score":"7","current_score":"8"}]}),
            json!({"fantasy":[{"projected":"7","projection":"8"}]}),
            json!({"fantasy":{"rows":rows,"extra":true}}),
            json!({"fantasy":[null]}),
        ] {
            assert!(normalize_edition(&mut bad, &json!({})).is_none());
        }
    }

    #[test]
    fn a_bye_or_a_repeat_does_not_settle_the_second_league() {
        let mut checks = MatchupChecks::default();
        for args in [json!({}), json!({"league_id":0}), json!({"team_id":2})] {
            checks.record(&args);
        }
        assert!(checks.guidance().unwrap().contains("in parallel"));
        for week in [15, 16] {
            checks.record(&json!({"league_id":11,"week":week}));
            assert!(checks.guidance().unwrap().contains("other league"));
        }
        checks.record(&json!({"league_id":22}));
        assert!(checks.guidance().is_none());
    }

    #[test]
    fn first_batch_is_balanced_without_broadening_a_scoped_request() {
        for q in [
            "Please run my daily summary.",
            "daily briefing",
            "Catch me up on today",
            "Get my daily summary for today",
        ] {
            assert!(standard_request(q), "{q}")
        }
        for q in [
            "Only local daily summary",
            "Daily summary without web searches",
            "Daily summary. Skip sports.",
            "Tell me how the daily briefing works",
        ] {
            assert!(!standard_request(q), "{q}")
        }
        let topics = json!(["Local", "Birds", "Music", "Science fiction", "Engineering"]);
        let workflow = json!({"daily_summary_discovery_queries":topics});
        let mut discovery = Discovery::default();
        let web = "perplexity_search_tool";
        for args in [
            json!({"query":"court order","search_domain_filter":"example.org"}),
            json!({"query":"hearing","search_after_date_filter":"2026-12-01"}),
            json!({"query":"update","search_recency_filter":"day"}),
        ] {
            assert!(discovery.batch(web, &args, &workflow).is_none());
        }
        let args = json!({"query":"vendor"});
        assert_eq!(
            discovery.batch(web, &args, &workflow).unwrap()["query"],
            topics
        );
        assert!(discovery.batch(web, &args, &workflow).is_none());
    }

    #[test]
    fn feed_defaults_are_public_bounded_and_only_for_initial_auto_discovery() {
        let feeds = "curated_feed_search_tool";
        let queries = json!([{"query":"Wildlife protection","feed_scope":"aldf"}]);
        let workflow = json!({"daily_summary_feed_queries":queries});
        let auto = json!({"mode":"discover","query":"generic","top_k":1});
        let mut discovery = Discovery::default();
        assert!(
            discovery
                .batch(
                    feeds,
                    &json!({"mode":"article","query":"specific"}),
                    &workflow
                )
                .is_none()
        );
        assert_eq!(
            discovery.batch(feeds, &auto, &workflow).unwrap(),
            json!({"mode":"discover","queries":queries,"top_k":1})
        );
        assert!(discovery.batch(feeds, &auto, &workflow).is_none());

        for args in [
            json!({"mode":"discover","query":"wildlife","feed_scope":"aldf"}),
            json!({"mode":"discover","queries":[{"query":"general"},{"query":"power","feed_scope":"nyfocus"}]}),
            json!({"mode":"discover","query":"conflict","queries":[{"query":"other"}]}),
            json!({"mode":"discover","query":" "}),
            json!({"mode":"discover"}),
        ] {
            let mut discovery = Discovery::default();
            assert!(discovery.batch(feeds, &args, &workflow).is_none());
            assert!(discovery.batch(feeds, &auto, &workflow).is_none());
        }
        for cfg in [
            json!({}),
            json!({"daily_summary_feed_queries":[]}),
            json!({"daily_summary_feed_queries":[{"query":"wildlife","feed_scope":"auto"}]}),
            json!({"daily_summary_feed_queries":[{"query":"wildlife","feed_scope":" "}]}),
            json!({"daily_summary_feed_queries":[{"query":" ","feed_scope":"aldf"}]}),
        ] {
            assert!(Discovery::default().batch(feeds, &auto, &cfg).is_none());
        }
    }

    #[test]
    fn duplicate_mcp_text_requires_exact_data_and_no_extra_metadata() {
        let mut content = json!({"content":[{"type":"text","text":"{ \"k\": 5 }"}],"structuredContent":{"k":5},"isError":false});
        for expected in [5, 6] {
            content["structuredContent"]["k"] = json!(expected);
            let mut result = content.to_string();
            deduplicate("calendar_mcp_server__list_events", &mut result);
            if expected == 5 {
                assert_eq!(
                    serde_json::from_str::<Value>(&result).unwrap(),
                    json!({"structuredContent":{"k":5},"isError":false})
                );
            } else {
                assert_eq!(result, content.to_string())
            }
        }
        content["structuredContent"]["k"] = json!(5);
        content["content"][0]["annotations"] = json!({});
        let mut result = content.to_string();
        deduplicate("gmail_mcp_server__search_threads", &mut result);
        assert_eq!(result, content.to_string());
    }

    #[test]
    fn schedule_preview_centers_local_day_and_keeps_exact_offsets() {
        let day=edition_day("Skill\n{\"source\":\"daily_summary_runtime_clock\",\"local\":\"2026-12-17T23:55:01-05:00\"}\n").unwrap();
        assert_eq!(day.day(), 17);
        let page = format!(
            "# Schedule\n{} Mon 12/14 FINAL 24–7 {} Dec 19 (Sat) 5 PM {}",
            "🐦".repeat(15000),
            "x".repeat(4000),
            "y".repeat(16000)
        );
        let preview = page_preview(&page, "https://example.com/schedule", day, "open");
        assert!(preview.len() < page.len() / 2);
        assert!(preview.contains("FINAL 24–7") && preview.contains("Dec 19 (Sat)"));
        let data: Value = serde_json::from_str(&preview).unwrap();
        assert_eq!(data[output::MARKER]["reference"], output::reference(&page));
        for chunk in data["excerpts"].as_array().unwrap() {
            assert_eq!(
                chunk["text"],
                page.chars()
                    .skip(chunk["offset"].as_u64().unwrap() as usize)
                    .take(1000)
                    .collect::<String>()
            );
        }
    }

    #[test]
    fn minimal_forecast_uses_only_current_public_fields() {
        let mut w = json!({"private":"SECRET","forecast":{"status":"ok","freshness":"current","source_url":"https://api.weather.gov/gridpoints/ABC/1,2/forecast",
            "periods":[{"name":"Today","temperature":36,"temperatureUnit":"F","shortForecast":"Snow"}]}});
        let edition = forecast(&w.to_string()).unwrap();
        assert!(edition.contains("Snow, 36°F") && !edition.contains("SECRET"));
        w["forecast"]["freshness"] = json!("stale");
        assert!(forecast(&w.to_string()).is_none());
        w["forecast"]["freshness"] = json!("current");
        w["forecast"]["source_url"] = json!("https://wrong.invalid/");
        assert!(forecast(&w.to_string()).is_none());
    }
}
