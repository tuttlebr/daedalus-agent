# The Daily Daedalus editorial specification

Use this reference to rank and edit a daily edition. The deterministic renderer
owns markup and CSS; the editor owns selection, evidence and hierarchy.

## Identity and composition

Preserve **The Daily Daedalus** and **One reader. One editor. No filler.**
Keep the newspaper identity with serif headlines, compact sans-serif utility
text, fine rules, a centered masthead and a double-rule department rail. Default
to the application's Alaska palette: navy `#161D27` paper, snow `#F5F7F8` text,
glacier `#9DB5B5` secondary text, steel `#4C6D8B` rules, slate `#253D56` weather
cells and apricot `#F5A35F` accents. The standalone template embeds these colors
from `frontend/styles/appearance.css`; it does not inherit the host or system
theme. Printing uses white paper and dark ink. Do not copy the Times nameplate,
logo or prose. Keep square editorial cells and omit shadows and gradients.

The canonical `daybook-v4.html` asset retains its runtime filename and version
markers for compatibility. Its current composition is:

1. Dated utility strap, masthead, standing line and links to populated desks.
2. A desktop grid with two equal, independently flowing columns. The main column
   contains the selected news lead followed immediately by ranked departments.
   The equally wide personal rail opens with weather, then Health when covered, mail,
   calendar and their continuation, followed by Opinion and selective lifestyle desks as
   designated by policy placement. Its stories stack in a single column. One column's length never postpones the other's next story.
3. Optional operational exceptions after the newspaper grid.
4. Edition footer. No Sources appendix or desk ledger;
   citations stay on their reporting and image credits in captions.

At 740px and below, the DOM-backed grid becomes one column: lead, personal
rail, ranked departments, any operational exceptions. Long
headlines wrap, tables scroll within focusable labeled containers, and no text
is clipped or line-clamped. Printing uses normal document flow, repeated table
headers and breakable long articles so a long desk does not create blank pages.

Everything needed to render is in one HTML document: embedded CSS, local
Georgia/Times serif and Arial/Helvetica utility stacks, local weather symbols,
embedded article-photo bytes, and no scripts, remote fonts or external assets. Source hyperlinks
remain ordinary HTTPS citations. Typography and semantic tables must look
complete when there are no photographs. Never add imagery merely to fill space.

## Selection and opening budgets

`edition-policy.json` owns desk interests and priority. Choose the strongest
verified lead by personal consequence and deadline, setting `lead.desk_key`.
Technology, Business and Health get first attention; Sports is highest priority
during football season when fantasy decisions are live. World and U.S. can
lead when their implications warrant it. Opinion is separate and cannot serve
as the reported-news lead. Cluster health has no reserved front-page position:
only a current consequential incident or explicit request warrants research.

Use one headline, one dek, one or two lead paragraphs targeting about 220
words, and optionally one table with at most five rows. Opening word counts
guide editing; they do not invalidate an edition. Accept a somewhat longer
lead to preserve reporting and avoid another model pass. Captions, table text
and attribution never cause a word-count rejection. `verdict` is optional and useful only
for an actual operational condition. Keep important mechanisms and comparisons
in the lead itself. The next headline must introduce a different development.
For example, a model launch and its published benchmark results belong in one
story. A separate decision by a customer to deploy it can stand on its own
when a verified source documents the decision. Lead that story with the
customer's decision and skip the launch recap.

The personal agenda opens with four agenda items and two mail actions; the
renderer preserves the remainder and three-day look-ahead below them in that
rail. Covered weather includes today plus three complete days in a two-by-two
grid, with today's cell accented, large explicitly labeled highs and lows,
conditions, wind and precipitation. The renderer selects fixed decorative
symbols from the supplied condition text; unknown conditions get a neutral
symbol, and unavailable weather never receives an invented forecast. Conditions
remain visible text and all source values and units are preserved. No weather
image generation or external icon requests are allowed.

Department stories form equal pairs; a final unpaired story spans the column.
Below 1100px, stories stack within each column for readability. Quiet desks
are omitted. Lower-priority items can be briefs or absent, never filler panels.

## Reporting density and voice

Lead with the supported conclusion and what changes for compute supply, cost,
competition, work, health, a lineup or a trip. Explain the mechanism. Keep
observations, published reports, forecasts, analyst speculation and editorial
inference distinguishable. Attribute projections to their named originators.
Attribute quoted or paraphrased analyst views to the analyst. Label the editor's
interpretation `Synthesis:`; do not present it as an observed fact.
Vendor claims require workload, configuration, baseline, date and limitations;
a claimed speedup is not production evidence or proof of cheaper inference.

Date every numerical claim by its measurement date or reporting period. Keep
source precision, units, denominator, timezone and comparison basis in text or
semantic tables, with the source beside the claim. An edition timestamp alone
is insufficient. Market comparisons use the same session. Fantasy reporting
uses the actual league rules and scoring period. Health studies retain design,
population, effect size, absolute and relative risk where available, time horizon
and uncertainty; say when a requested measure was not reported or derivable.
The HTML structure validates presentation and provenance, not factual truth.

When later final numbers supersede earlier live estimates, replace the old
claim in the story and add a dated correction naming both values and the
source. Never present both as current. An archived edition should make the
correction understandable without access to an earlier conversation.

Allow at most one caveat per story, and only when it changes the reader's
decision. Combine material uncertainty into that one concise qualification;
omit boilerplate and repeated “this is not evidence of…” sentences. Preserve
measurement conditions and factual attribution without padding them with
disclaimers. If a claim needs more qualification than the story can explain
clearly, narrow or omit it rather than hide a material limitation.

Opinion is labeled at both desk and story level. Name the writer, state the
argument and show its evidence chain, uncertainty and material counterevidence.
Do not include an Editor’s Note; put corrections and material source limitations
beside the affected reporting.

Private Hindsight context selects relevant coverage; it is not publishable
copy. Do not reproduce diagnoses, medication schedules, supplement lists,
clinical history, raw mail or attendee details. A missing medical profile does
not make Health a low-priority desk. Do not infer personal applicability or
recommend dosing changes.

Keep privacy checks internal. Do not add audit notes about excluded private
information or repeat restricted values, partial identifiers or revealing aliases
to describe their omission. This applies to HTML and the text fallback alike.

Use concrete verbs, declarative headlines, explanatory deks and focused
paragraphs. Avoid promotional language, “revolutionary,” slogans, forced lists
of three, em dashes and invented consequences. Five to ten minutes is a guide,
not a quota. Compress low-relevance copy before removing a useful mechanism.
Apply the same evidence standard and voice to the sourced text fallback.

## Structured provenance and validation

Use the source objects and blocks in `edition-format.md`. Public reporting has
an HTTPS `data-source-url` linked within its article; connected tools have safe
`data-source-ref` identifiers. `source.detail` can state publication/as-of dates,
but numeric dates must also be visible beside the claim. Include linked article photos when available, with embedded raster bytes,
original image URL, source page and credit. Use source-provided descriptions
and alt text; when neither exists, use only the neutral source label. Never
require AI analysis or invent a photo description. Remote image URLs remain
provenance only in the finished HTML; the backend fetches bytes before rendering.

Keep the canonical `data-daybook-version="4"`,
`data-template-version="daybook-v4"`, `data-lead-grid`, `data-lead-story`,
`data-layout-slot`, `data-department-rail` and internal coverage markers. The
lead marker identifies the selected desk, not a fixed infrastructure desk.
The optional operations continuation alone uses `data-lead-continuation`.
Do not hand-edit rendered HTML. Return exactly the validated standalone
document inside one `html` fence.
