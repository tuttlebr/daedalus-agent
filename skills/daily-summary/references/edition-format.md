# Daily Daedalus structured edition

Pass the following **shape** as the value of `briefing_renderer_tool`'s
`edition` argument. The tool serializes the object. Use the nested schema
from [edition-schema.json](edition-schema.json). No extra keys, wrapper
strings, markup, template tokens or pre-escaped text.

State what remains unknown in plain language. For example, write “The start
time has not been announced.” In Sports copy the renderer expands a date
such as “Jan. (TBD)” to “Jan. (details pending)” without assuming what is
missing. Other unfinished copy, including a standalone `TBD` or `TODO`,
returns a field path for correction. Keep source URLs intact.

## Minimal valid example

This synthetic example shows a single lead with no other stories and two
unavailable personal modules. Replace all example content, including the
timestamp, claims, source and statuses. Copy `policy_version` from policy.
Use the reader's local ISO timestamp with offset, matching display time and
edition name. Never infer today's reporting or coverage from this example.

```json
{
  "format": "daily-daedalus/v1",
  "policy_version": "2026-10-02",
  "generated_at": {
    "iso": "2026-10-02T08:11:00-04:00",
    "display": "Friday, October 2, 2026 · 8:11 a.m. EDT",
    "issue_label": "Morning Edition"
  },
  "description": "Synthetic edition for format testing.",
  "lead": {
    "desk_key": "technology",
    "headline": "A lab tests a faster cache transfer",
    "dek": "The trial measures transfer time on one server.",
    "paragraphs": ["The test leaves production costs unresolved."],
    "source": {
      "kind": "web",
      "label": "Example lab",
      "url": "https://example.org/study"
    }
  },
  "day_ahead": {
    "weather": {
      "status": "unavailable",
      "title": "Saline weather",
      "rows": [],
      "note": "The forecast could not be verified."
    },
    "email_calendar": {
      "status": "unavailable",
      "agenda": [],
      "actions": [],
      "lookahead": []
    }
  },
  "operations_details": [],
  "departments": [],
  "coverage": [
    { "desk_key": "technology", "status": "covered" },
    { "desk_key": "business", "status": "quiet" },
    { "desk_key": "health", "status": "quiet" },
    { "desk_key": "sports", "status": "unavailable" },
    { "desk_key": "world", "status": "quiet" },
    { "desk_key": "us", "status": "quiet" },
    { "desk_key": "science", "status": "quiet" },
    { "desk_key": "opinion", "status": "quiet" },
    { "desk_key": "arts", "status": "quiet" },
    { "desk_key": "style", "status": "quiet" },
    { "desk_key": "travel", "status": "quiet" },
    { "desk_key": "michigan-region", "status": "quiet" },
    { "desk_key": "weather", "status": "unavailable" },
    { "desk_key": "email-calendar", "status": "unavailable" },
    { "desk_key": "cluster-infrastructure", "status": "quiet" },
    { "desk_key": "outdoors-field", "status": "quiet" },
    { "desk_key": "culture-leisure", "status": "quiet" }
  ]
}
```

## Reporting and provenance

Each lead, story or operation has one source. For web reporting use the
fetched HTTPS page supporting the entire headline, dek and body. For
connected evidence, use safe tool names in `refs`. For example,
`{"kind":"tool","label":"Live league standings","refs":["espn_mcp_server"]}`.
Both forms accept optional `detail`. A label cannot cite a second article.
Omit unsupported details or give a distinct development its own sourced item.

- The lead requires a policy news desk, headline, dek, one or two paragraphs
  and source. Exclude Opinion, Weather and Email & Calendar. Optional fields
  are `snapshot` (columns and up to five equal-width rows), `verdict`
  (label and tone of stable, watch or urgent) and `figure`.
- Each department has `desk_key`, `title` and nonempty `stories`. Each story
  has `headline`, optional `dek`, `source` and nonempty `blocks`.
- `operations_details` holds modules with `title`, `source` and `blocks`
  only for warranted exceptions. Otherwise send `[]`.

Use flat, typed blocks. Each table row must match the column count.

- `{"type":"paragraph","text":"..."}` or `{"type":"subhead","text":"..."}`
- `{"type":"list","items":["..."]}`
- `{"type":"table","columns":["..."],"rows":[["..."]]}`
- `{"type":"briefs","items":[{"title":"...","body":"..."}]}` with a
  separate `source` on each item relying on a different page
- `{"type":"figure","url":"https://example.org/p.jpg","source_page":"https://example.org/report","credit":"Publisher"}`
  with optional source-supplied `alt` and `caption`. Use the same shape for
  `lead.figure`. Omit `data_url` and let the renderer embed the image.

## Personal modules

Use only `covered` or `unavailable`. A covered module requires a source.
Unavailable modules keep all arrays empty, as in the example.

- Weather needs a title and note even without a forecast. When covered, give
  exactly four rows, today first. Each has strings for `day`, `conditions`,
  `high`, `low`, `wind` and `precip`. Preserve units, use an empty string
  for a missing measurement and distinguish observations from forecasts.
  The renderer supplies weather symbols.
- Use `email_calendar` in `day_ahead` and `email-calendar` in coverage.
  Cite only the successful reads with
  `{"kind":"tool","label":"Gmail and Calendar","refs":["gmail_mcp_server","calendar_mcp_server"]}`.
  If only one succeeded, keep `covered`, use its single ref and adjust the
  label. With Gmail alone leave `agenda` and `lookahead` empty. With Calendar
  alone leave `actions` empty. Use `unavailable` when neither succeeded.
- Today's `agenda` items need `time`, `event` and `location` (empty string
  if absent). Mail `actions` need `title` and `body`. Put the next three days
  in `lookahead` as strings. The renderer moves overflow after four events
  and two actions into the continuation. Each array holds up to 20 items.

## Coverage

Include each policy key exactly once with `desk_key` and `status`. Add a
`label` only for an extra remembered desk. No source, explanation or
`editors_note` fields.

- `covered` requires reporting in the lead, a department, a personal module
  or an operations report. The lead counts once for its own desk. Operations
  require covered `cluster-infrastructure`. Match both personal statuses exactly.
- `quiet` means the due check yielded no distinct material update, or a
  conditional desk had no trigger. It never certifies system health.
- `unavailable` means evidence for a required check was missing, blocked or
  insufficient and no verified reporting remains for that desk. Retain
  partial coverage when another team or the fantasy beat supports Sports.
