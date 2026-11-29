//! Fit a scoped excerpt of an already-ranked Hindsight page in the model context.
use crate::output::clip;
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

static OUTLINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^ {0,3}(?:(#{1,6})[\t ]+([^\r\n]+)|(`{3,}|~{3,})([^\r\n]*))").unwrap()
});

struct Heading<'a> {
    start: usize,
    level: usize,
    title: &'a str,
}

fn headings(body: &str) -> Vec<Heading<'_>> {
    let mut headings = Vec::new();
    let mut fence: Option<&str> = None;
    for captures in OUTLINE.captures_iter(body) {
        if let Some(marker) = captures.get(3) {
            let marker = marker.as_str();
            if let Some(open) = fence {
                if marker.starts_with(open) && captures[4].trim().is_empty() {
                    fence = None;
                }
            } else {
                fence = Some(marker);
            }
        } else if fence.is_none() {
            headings.push(Heading {
                start: captures.get(0).unwrap().start(),
                level: captures[1].len(),
                title: captures.get(2).unwrap().as_str(),
            });
        }
    }
    headings
}

fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| word.chars().nth(2).is_some())
        .map(str::to_lowercase)
        .filter(|word| {
            !matches!(
                word.as_str(),
                "and" | "are" | "for" | "from" | "how" | "the" | "what" | "with"
            )
        })
}

pub(super) fn select(body: &str, query: &str, limit: usize) -> String {
    let prefix = clip(body, limit);
    if prefix.len() == body.len() || query.is_empty() {
        return prefix;
    }
    let outline = headings(body);
    let mut remaining = outline.as_slice();
    while let Some(level) = remaining.iter().map(|h| h.level).min() {
        // Skip a shared title or ancestor. All its introductory text stays in the excerpt.
        let peers: Vec<_> = remaining.iter().filter(|h| h.level == level).collect();
        if peers.len() == 1 && remaining[0].level == level {
            remaining = &remaining[1..];
            continue;
        }
        if peers.len() < 2 || remaining[0].level != level {
            break;
        }
        let terms: HashSet<_> = words(query).collect();
        let mut parts = vec![body[..peers[0].start].trim_end()];
        let mut selected = 0;
        for (index, heading) in peers.iter().enumerate() {
            if words(heading.title).any(|word| terms.contains(&word)) {
                let end = peers.get(index + 1).map_or(body.len(), |h| h.start);
                parts.push(body[heading.start..end].trim_end());
                selected += 1;
            }
        }
        // Keep a whole section, including its nested rules and exceptions. If the
        // question is broad or the matched sections don't fit, keep the ranked page prefix.
        if selected > 0 && selected < peers.len() {
            if parts[0].is_empty() {
                parts.remove(0);
            }
            let size =
                parts.iter().map(|p| p.chars().count()).sum::<usize>() + 2 * (parts.len() - 1);
            if size <= limit {
                return parts.join("\n\n");
            }
        }
        break;
    }
    prefix
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        query: String,
        body: String,
        limit: usize,
        excerpt: Option<String>,
    }

    #[test]
    fn page_selection_matches_the_python_preparation_contract() {
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../tests/fixtures/memory-page-excerpts.json"
        ))
        .unwrap();
        for case in cases {
            let expected = case.excerpt.unwrap_or_else(|| clip(&case.body, case.limit));
            assert_eq!(
                select(&case.body, &case.query, case.limit),
                expected,
                "{}",
                case.name
            );
        }
    }
}
