# Daily Daedalus structured edition format

Use this reference when composing the data consumed by
`scripts/render_daybook.py`. The format discriminator is
`daily-daedalus/v1`. Supply structured text and provenance only; never put HTML,
CSS, Markdown, or template tokens in a field. Pass this structure as the `edition`
object to `briefing_renderer_tool`; the backend performs JSON serialization. The
renderer is the authoritative validator and returns field-specific errors.

Apply [the editorial voice](editorial-spec.md#reporting-density-and-voice) to
every text field, including headlines, deks, and briefs.
Lead with a supported conclusion and its consequence; preserve evidence scope
and uncertainty. Structured provenance supports the reporting but does not
replace explaining whether a result is observed, reported, estimated, or proposed.

The same publication rules apply to HTML and text fallback: source each story
as a complete unit, and keep coverage records and privacy checks internal.

## Root object

```json
{
  "format": "daily-daedalus/v1",
  "policy_version": "2026-10-02",
  "generated_at": {
    "iso": "2026-10-02T08:11:00-04:00",
    "display": "Friday, October 2, 2026 · 8:11 a.m. EDT",
    "issue_label": "Morning Edition"
  },
  "description": "A current personalized daily briefing.",
  "lead": {},
  "day_ahead": { "weather": {}, "email_calendar": {} },
  "operations_details": [],
  "departments": [],
  "coverage": []
}
```

Unknown keys are errors. `policy_version` must match the loaded policy.

## Sources

A web source has `kind`, `label`, `url`, and optional `detail`:

```json
{
  "kind": "web",
  "label": "NVIDIA Developer Blog",
  "url": "https://developer.nvidia.com/example",
  "detail": "Published October 2, 2026"
}
```

A live tool source uses `refs` instead of `url`:

```json
{
  "kind": "tool",
  "label": "Live Kubernetes and UniFi reads",
  "refs": ["k8s_mcp_server", "unifi_mcp_server"]
}
```

Web URLs must be HTTPS. Tool references contain only lowercase letters,
digits, underscores, and hyphens. The renderer links public headlines to their
source pages and keeps tool references in validation attributes. There is no
separate Sources section. Image credits appear only in their figure captions.

A lead or supporting story links a single source. Its headline link and source
line cite the whole piece: every claim in its headline, dek, and body must be
supported by that linked source. Naming other documents in the label or detail
does not cite them. Pick the page that best supports the story. Omit details
that only another page supports unless they establish a separate development
that warrants its own sourced story or `briefs` item.
The run must have fetched and read that page's supporting body; a linked URL
or search snippet alone is insufficient. Apply the verification and pre-render
consistency gates in [research-and-sourcing.md](research-and-sourcing.md) before
submission. A structurally valid source object does not prove a claim was checked.

## Validation and fallback

Correct all returned validation errors together and retry once when
`attempts_remaining=1` and workflow time allows. The renderer permits at most
two attempts. If rendering remains unavailable, no attempts remain, or workflow
time prevents the correction, deliver the collected reporting as sourced plain
text. Briefly state that HTML validation could not be completed and put material
source gaps beside the affected reporting. Keep links on the stories they
support; do not append coverage recaps or privacy audit notes. Describe the
returned validation failure truthfully; do not claim the tool budget or attempts are exhausted unless the returned counter says so.
Never publish unvalidated HTML or restart research to replace the fallback.

## Lead and front page

`lead` requires `desk_key` for the selected policy news desk, `headline`, `dek`,
one or two `paragraphs`, and a `source`. `verdict`, `snapshot` and `figure` are optional. A linked lead photo uses the
same figure object as the supported block below.
Choose the strongest current news; Opinion, Weather and Email & Calendar cannot
be the reported-news lead. Aim for about 220 words across the paragraphs, but
word counts are editorial targets, not validation limits. Longer paragraphs,
snapshot text, source captions and attribution do not trigger a correction or
text fallback. Preserve the supplied reporting; do not rerun merely to shorten
it. The snapshot has `columns` and at most five same-width `rows`.

```json
{
  "desk_key": "technology",
  "headline": "A serving change reduces cache-transfer work in a controlled test",
  "dek": "The measured workload supports a narrower claim than a production cost reduction.",
  "paragraphs": [
    "Describe the sourced capability, workload, version, measurement date and constraint here. This format example is not a report of a real result."
  ],
  "source": {
    "kind": "web",
    "label": "Primary technical report",
    "url": "https://example.org/technical-report",
    "detail": "Format example only; replace with verified source and date"
  }
}
```

Verdict tones are `stable`, `watch`, and `urgent`.

`day_ahead.weather` has `status`, `title`, `rows`, `note`, and an optional
`source` (required when covered). Covered weather contains exactly four rows—today plus three days—with
`day`, `conditions`, `high`, `low`, `wind`, and `precip` fields. The renderer
preserves those strings in a two-by-two forecast grid, labels the first day
Today, and selects bundled decorative weather symbols from `conditions`.
Keep supplied units and precision; highs are forecast highs, not current
temperatures. No icon URLs, image generation, or additional fields are needed.

`day_ahead.email_calendar` has `status`, `agenda`, `actions`, `lookahead`, and
a `source` required when covered (optional when unavailable). Agenda items contain `time`, `event`, and `location`;
actions contain `title` and `body`; look-ahead items are plain strings. The
renderer keeps the first four agenda entries and first two actions at the top
of the right rail, then puts all remaining items and the look-ahead in a
continuation within that same rail. Nothing is silently dropped.

## Operations and departments

The tool exposes the nested field shapes from [edition-schema.json](edition-schema.json).
The same contract checks all structural errors before rendering; correct every
reported path in the one allowed correction. The source and HTML quality gates
still run after structural validation.

`operations_details` is required; supply `[]` for an ordinary news edition. When a current operational
exception or explicit request warrants it, supply an array of independent modules with `title`,
`source`, and `blocks`. It is reserved for warranted operational evidence, never routine healthy
counts. A non-empty array requires covered `cluster-infrastructure` coverage.
Keep each incident in one place, including when it leads.

Each supporting department contains `desk_key`, `title`, and one or more
`stories`. The lead alone satisfies `covered` for its desk. Include a matching
department only for other stories. Omit empty departments. The renderer checks
the lead, stories, operation reports and briefs for duplicate headlines and
overlapping reporting. Check the underlying events even when the wording and
links differ.

A story has `headline`, optional `dek`, `source`, and `blocks`. The
renderer lays main-column stories out as equal pairs with a final unpaired
story spanning the column. Policy-designated rail desks stack stories in a
single column; Health follows the weather panel near the top of that rail.

Supported block shapes:

- `{"type":"paragraph","text":"..."}`
- `{"type":"subhead","text":"..."}`
- `{"type":"list","items":["...","..."]}`
- `{"type":"table","columns":["..."],"rows":[["..."]]}`
- `{"type":"briefs","items":[{"title":"...","body":"...","source":{...}}]}`
- `{"type":"figure","url":"https://...","source_page":"https://...","credit":"Publisher","alt":"...","caption":"..."}`

The renderer escapes every text value. Include a figure when the source article
provides a linked photo. `url`, `source_page` and `credit` are required. `caption`
and `alt` are optional: use the source's description and alt text, not an
AI-written description. If alt is missing, the renderer uses the caption or
“Photo from [credit]”; if caption is missing, it displays the linked credit only.

Normally omit `data_url`. The briefing tool downloads bounded public HTTPS
PNG/JPEG/GIF/WebP photos and embeds their bytes before calling the canonical
renderer. It may make a compact display copy, without AI analysis. Up to six
distinct linked photos are fetched, three at a time; each download is bounded
to two MB and ten seconds, and embedded bytes to 74 KB. Prioritize photos in
lead and high-priority stories when an edition has more candidates. Failed or
unsupported photos are omitted; do not retry the edition merely for a photo.
Already embedded `data_url` values remain supported (100,000-character limit).
The standalone CLI expects embedded bytes; fetching belongs to the backend
briefing tool. The final HTML never loads images or fonts from the network.

## Coverage

`coverage` is internal validation data and is never rendered as a desk ledger.
Do not translate it into `Coverage:` labels or status-only desk lists in a text
fallback. Omit quiet desks; disclose material source gaps beside affected
reporting.
Every policy desk appears exactly once with only `desk_key` and `status`:

```json
{ "desk_key": "cluster-infrastructure", "status": "quiet" }
```

Valid statuses are `covered`, `quiet`, and `unavailable`. For a conditional
desk, `quiet` also means no timely trigger required a check; it does not assert
operational health. The selected lead desk must be `covered`. The renderer derives
policy labels; include `label` only for an additional remembered desk. Do not
include `explanation` or duplicate `source` objects here. Covered desks must
have sourced reporting elsewhere in the edition. Quiet desks are omitted from
the page; material unavailable-source limitations belong beside affected
reporting. Do not supply `editors_note` or add an Editor’s Note section.
