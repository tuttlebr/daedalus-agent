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

## Valid example with a reminder and scoreboard

Use these exact object boundaries. The renderer supplies the title and
masthead. Put the edition name in `generated_at.issue_label`. Place
`follow_ups` beside `email_calendar` under `day_ahead`. Place `scoreboard`
beside `day_ahead` under `edition`. Put both fantasy rows inside
`scoreboard.fantasy`. Omit `edition.title`, any unused `lead.figure` and
any unused `alert`. Never fill optional fields with null.

Replace all example content, including the
timestamp, claims, source and statuses. Copy `policy_version` from policy.
Use the reader's local ISO timestamp with offset, matching display time and
edition name. Never infer today's reporting or coverage from this example.

```json
{
  "format": "daily-daedalus/v1",
  "policy_version": "2026-12-17",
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
      "status": "covered",
      "agenda": [{ "time": "9 a.m.", "event": "Review", "location": "Office" }],
      "actions": [],
      "lookahead": [],
      "source": {
        "kind": "tool",
        "label": "Calendar",
        "refs": ["calendar_mcp_server"]
      }
    },
    "follow_ups": [
      {
        "kind": "holiday",
        "date": "2026-10-09",
        "title": "Holiday next Friday",
        "body": "The park has announced shorter hours.",
        "sources": [
          {
            "kind": "tool",
            "label": "Calendar",
            "refs": ["calendar_mcp_server"]
          },
          {
            "kind": "web",
            "label": "Park notice",
            "url": "https://example.org/park"
          }
        ]
      }
    ]
  },
  "scoreboard": {
    "teams": [
      {
        "team": "Example team",
        "last": "W 2–1 vs. East",
        "record": "3–1",
        "next": "at West · Oct 4 · 2 p.m.",
        "source": {
          "kind": "web",
          "label": "Schedule",
          "url": "https://example.org/team"
        }
      }
    ],
    "fantasy": [
      {
        "league": "Example league A",
        "score": "31–28",
        "projected": "110–106",
        "source": {
          "kind": "tool",
          "label": "ESPN",
          "refs": ["espn_mcp_server"]
        }
      },
      {
        "league": "Example league B",
        "score": "Bye",
        "projected": "No matchup",
        "source": {
          "kind": "tool",
          "label": "ESPN",
          "refs": ["espn_mcp_server"]
        }
      }
    ]
  },
  "operations_details": [],
  "departments": [],
  "coverage": [
    { "desk_key": "technology", "status": "covered" },
    { "desk_key": "business", "status": "quiet" },
    { "desk_key": "health", "status": "quiet" },
    { "desk_key": "sports", "status": "covered" },
    { "desk_key": "world", "status": "quiet" },
    { "desk_key": "us", "status": "quiet" },
    { "desk_key": "science", "status": "quiet" },
    { "desk_key": "opinion", "status": "quiet" },
    { "desk_key": "arts", "status": "quiet" },
    { "desk_key": "style", "status": "quiet" },
    { "desk_key": "travel", "status": "quiet" },
    { "desk_key": "michigan-region", "status": "quiet" },
    { "desk_key": "weather", "status": "unavailable" },
    { "desk_key": "email-calendar", "status": "covered" },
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
  and source. Exclude Sports, Opinion, Weather and Email & Calendar. Optional fields
  are `snapshot` (columns and up to five equal-width rows), `verdict`
  (label and tone of stable, watch or urgent) and `figure`.
- Each department has `desk_key`, `title` and nonempty `stories`. Each story
  has `headline`, one short takeaway in `dek`, `source` and nonempty `blocks`.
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

## Scoreboard

For covered Sports supply the top-level `scoreboard` object, never a Sports
department or lead. Otherwise omit it. Supply both arrays, leaving one empty
if needed. Each in-season team gets one linked row and each active fantasy
league one connected row. Use strings for scores, records and dates.

- `teams` (up to four) requires `team`, `last` (final score and opponent),
  `record`, `next` (opponent, site, date, time in ET), `source` (web).
  Optional `live` gives opponent, score, period and as-of time.
- `fantasy` (up to two) requires `league`, `score`, `projected` (final)
  and `source` (tool, refs ["espn_mcp_server"]). Use reader score first.
  Omit `alert` unless action is needed, then give one short instruction
  and the verified deadline. Use “Unavailable” for a missing projection.
  Report a bye only when verified. A zero score alone establishes neither
  a bye nor the season phase. Leave off unverified game status labels.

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

### Coming up

Optional `day_ahead.follow_ups` is a list of up to eight distinct reminders
or changes. Each requires `kind` (birthday, holiday, travel, conference,
outdoor, ticket or plan), `date` (local YYYY-MM-DD), `title`, `body` and
`sources` (one to four source objects). Use optional inclusive `end_date`
for ongoing trips or events. Only include events underway or starting within
seven days. Birthdays and holidays are due today or exactly seven days out.
Use one short takeaway with an optional grounded idea. Cite checked Gmail
or Calendar using its actual group ref from `email_calendar.source`, and
each relevant public page separately. Do not expose private details or cite
memory as confirmation. Omit when neither personal service was available.

## Coverage

Include each policy key exactly once with `desk_key` and `status`. Add a
`label` only for an extra remembered desk. No source, explanation or
`editors_note` fields.

- `covered` requires reporting in the lead, a department, a personal module
  or the scoreboard or an operations report. The lead counts once for its own desk. Operations
  require covered `cluster-infrastructure`. Match both personal statuses exactly.
  Follow-ups count under Email & Calendar. Do not mark Travel covered for
  a follow-up alone. Only for covered Health add `"personal_alert":"confirmed"`
  to its coverage item after verifying personal applicability. Omit general
  Health reporting and never describe the private match.
- `quiet` means the due check yielded no distinct material update, or a
  conditional desk had no trigger. It never certifies system health.
- `unavailable` means evidence for a required check was missing, blocked or
  insufficient and no verified reporting remains for that desk. Retain
  partial coverage when another team or the fantasy beat supports Sports.
