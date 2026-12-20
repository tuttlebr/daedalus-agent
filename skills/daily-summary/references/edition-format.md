# Renderer input

Use this synthetic example as the value of `edition`. Replace all data,
including coverage and timestamps. Use the policy version and local ISO time
with offset, matching display and issue label. Follow the [schema](edition-schema.json).
Omit unused options, nulls, `edition.title`, markup and placeholders. Use
plain language for unknowns. Never encode the edition as a string.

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

## Reporting

Each lead, story and operation needs one supporting HTTPS page or authenticated
tool source as shown. Use safe group names for `refs`. Optional `detail` adds
context. Never invent URLs or cite a second page in a label.

- Lead with a news desk excluding Sports, Opinion, Weather and Email & Calendar.
  Include one or two paragraphs. Optional `snapshot` takes columns and up to
  five rows. Optional `verdict` needs label and tone (stable, watch or urgent).
- Departments require `desk_key`, `title`, nonempty `stories`. Stories require
  `headline`, `dek`, `source`, nonempty `blocks`. Use `operations_details`
  only for exceptions with `title`, `source` and `blocks`.
- Flat block forms include paragraph or subhead with `text`, list with
  `items`, table with `columns` and matching `rows`, briefs with `items`
  of title, body and separate source when different. Set `type` on each block.
  For photos including `lead.figure` use
  `{"type":"figure","url":"https://example.org/p.jpg","source_page":"https://example.org/report","credit":"Publisher"}`.
  Optional `alt`, `caption`. Omit `data_url`.

## Scores and personal modules

Supply `scoreboard` only for covered Sports. Both arrays required. Up to four
team rows with last final and opponent, record, next opponent, site and ET
date/time, optional `live`. Include only verified ESPN matchups or byes
(up to two). No scoreboard notes or placeholder leagues. Use strings and
“Unavailable” for missing projections. Only add `alert` for a verified action
and its known deadline.

Weather and Email & Calendar allow `covered` with source or `unavailable` with
empty arrays. Weather always needs title and note. Covered weather needs four
rows starting today with `day`, `conditions`, `high`, `low`, `wind`, `precip`
as strings with units. Use empty strings for missing measurements.

Cite only successful `gmail_mcp_server` and `calendar_mcp_server` reads.
Either suffices for covered. Calendar supplies today's agenda (empty location
if absent) and three days of lookahead strings. Gmail supplies actions with
title and body. Keep unsupported arrays empty. Limit each to 20 items.

Up to eight `day_ahead.follow_ups` for plans underway or within seven days.
Use birthday, holiday, travel, conference, outdoor, ticket or plan as `kind`.
Use local dates and optional inclusive `end_date`. Cite one to four sources
including a successful personal group from `email_calendar.source`, plus
each supporting page. Omit without personal reads.

## Coverage

Use each policy key once. Add `label` only for extra remembered desks.

- `covered` requires lead, department, scoreboard, personal module or operations
  reporting. Match personal statuses. Follow-ups count under email-calendar
  alone. Operations require covered cluster-infrastructure. Only covered
  Health requires `"personal_alert":"confirmed"`.
- `quiet` requires a completed check without a distinct story or an untriggered
  conditional desk. It says nothing about system health.
- `unavailable` means missing required evidence with no verified reporting.
  Retain partial Sports coverage when any row is verified.
