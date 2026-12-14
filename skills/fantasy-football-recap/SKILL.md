---
name: fantasy-football-recap
description: Write an ESPN fantasy football newspaper or newsletter with weekly matchup recaps, standings, NFL coverage, preseason previews and season reviews.
---

# Fantasy Football Recap

Write an original, league-specific newspaper. Report the league first and
use NFL news to explain what changed. Research and prepare the requested
publication without changing rosters or sending it to managers.

## 1. Establish the edition

Load the required [ESPN adviser](../espn-fantasy-football/SKILL.md) by
`skill_name=espn-fantasy-football` and [reporting contract](references/reporting-contract.md)
with `agent_skills_tool(operation=load_skill, skill_name=fantasy-football-recap, resource=references/reporting-contract.md)`
in the same round as `current_datetime_tool()` when a fresh clock is needed.
Reuse existing evidence. Apply both guides before gathering league data.

- Use the adviser's team mappings, season resolution and read-only
  `espn_mcp_server` procedures. Reuse the league selected by name or team.
  Ask only if the choice still matters and remains ambiguous. Give each
  requested league its own publication and private ledger.
- Use explicit integer league and season IDs. Omit the team filter from
  league-wide scoreboard reads. The user's team guides perspective only.
  Use explicit team and scoring week for individual roster reads.
- Establish the actual season and scoring-period calendar from ESPN. January's
  calendar year may differ from the football season. Default to the latest
  **completed scoring week**, checking status and the schedule; neither the
  current scoring period nor current period minus one proves completion.
- Distinguish a scoring week from a matchup period spanning multiple weeks.
  A completed playoff leg can have an unresolved aggregate result. Honor
  historical requests without importing today's standings or rosters into them.
- For a requested current week, label each matchup final, live, scheduled, or
  unconfirmed. An unfinished game has a leader, never a winner. In preseason,
  produce a preview; after the season, produce a season review using verified
  historical results. Omit inapplicable weekly modules.
- Record season, scoring week or covered range, edition label, publication date,
  and an exact data-as-of timestamp with timezone and UTC offset. UTC is a valid
  fallback when the user's timezone is unknown. Preserve individual fetch times;
  do not imply that old evidence was refreshed by changing the dateline.

Ask only for missing context that materially changes the edition. A failing
connector is not an empty league; use supplied exports if available, or explain
the missing access instead of inventing an edition.

## 2. Report and build the evidence ledger

Read actual settings before interpretation: scoring categories, weights and
bonuses; starter, flex, bench and IR slots; team count; divisions; schedule;
playoffs; standings and matchup tiebreakers; waiver system and budget. Resolve
numeric stat/slot IDs from verified mappings. Never assume PPR or standard rules.

Fetch the complete scoreboard and team list. Retrieve relevant historical
lineups/rosters, previous results, transactions, projections, and the available
player pool when supported. Recover omitted rows with `tool_output_retriever_tool`
when `_daedalus_compacted_tool_output` appears; paginate before exhaustive claims.

Keep one private working ledger with:

- Edition context, rule summary, response timestamps, and source references.
- Every matchup keyed by stable IDs: participants and names, period and week,
  status evidence, weekly scores, aggregate scores where applicable, ESPN winner,
  computed winner/margin or live lead, and any unresolved discrepancy.
- Every team's applicable record, points for/against, rank/seed, division, and
  the period through which those fields are current; previous values only when
  genuinely available. Include byes and inactive postseason teams explicitly.
- Contributors keyed by player ID, fantasy team, week, historical lineup slot,
  and league-applied actual points. Keep projections and forecasts separate.
- Public claims with exact URLs, source dates, and verification times; ownership
  checks for waiver recommendations; evidence required for each proposed honor.

Copy scores from original responses into the checker input; do not retype a
handmade scoreboard as the supposed source. Calculate with decimal arithmetic,
retain source precision, and round only for display. Reuse the checked values
everywhere: tables, headlines, charts, prose, awards, and previews.

Before drafting, load [the scoreboard checker](scripts/check_scoreboard.py)
and [bubblewrap-agent-workflow](../bubblewrap-agent-workflow/SKILL.md)
together. Stage the script and snapshot explicitly in the sandbox and run it
as the reporting contract describes. Loading a script returns text. Never
stage credentials or publish the snapshot. If execution is unavailable, check
the invariants with available calculation tools and report the limit.

Investigate a failing assertion against the
source, refreshing the affected reads once when useful. Do not alter inputs to
make a preferred story pass. If unavailable evidence prevents reconciliation,
mark the affected result unconfirmed and omit dependent claims. Independent
verified material can still be published with a brief limitation.

Research the corresponding NFL week across several reputable sources, including
official results, statistics and injury reports plus independent reporting.
Prioritize consequential games, division races, tactics, emerging players, and
major news. Search public player/team names only; keep private league names,
IDs, account metadata and roster exports out of public search queries.

## 3. Apply the story gates

- **Win/loss:** require confirmed final status and agreement between official
  result and comparable scores. An equal-score win needs the actual tiebreaker.
  A bye is not a played win; a completed multiweek leg is not a series victory.
- **Numbers:** label weekly versus cumulative points, actuals versus projections,
  and regular season versus playoffs. Missing is unknown, never zero. Do not add
  this week's result to a record that already includes it.
- **Consequence:** establish the standings cutoff before saying a team improved
  to a record, moved places, extended a streak, clinched, or was eliminated.
  Show ESPN's published table if its ordering cannot be independently explained;
  do not invent tiebreakers, odds, or clinching scenarios.
- **Superlatives:** compare the full relevant population, state its scope, and
  share tied honors. Week-high score is not a season record. A league-wide award
  needs all teams; a player award needs all eligible starters, not a shortlist.
- **Drama:** call a result an upset only with a dated pregame expectation.
  Require scoring-timeline evidence for a comeback, lead change, walk-off, or
  Monday-night rescue. Final scores and kickoff order alone do not prove any of
  these. A current live projection is not a pregame projection.
- **Bench regret:** verify the player was actually benched that week, eligible
  for a legal replacement slot, and available under roster/lock rules. Compute
  `new total = official total - replaced starter actual + bench player actual`;
  evaluate ties under league rules. Label hindsight. Do not combine incompatible
  swaps, reuse a player, or call a merely higher total a missed win.
- **Transactions:** require an executed transaction before the relevant lock,
  an eligible start, and actual contribution before claiming it affected a result.
- **Interpretation:** signal opinion and forecasts. Never invent quotations,
  motives, interviews, rivalries, traditions, or historical records. Friendly
  humor may follow verified outcomes and decisions, but must not exaggerate
  their significance or obscure uncertainty.

## 4. Edit the newspaper

Aim for roughly two-thirds league coverage, one-third NFL, and 1,500–2,200 words,
adjusting to league size and evidence. Give every matchup attention, distribute
coverage across teams, and prefer a tighter edition to filler. Avoid generic AI
phrasing, forced puns, gambling filler, excessive exclamation marks, and repeated
player summaries. Choose story order for this edition; combine or omit optional
modules when reporting is thin.

Lead stories with the most important supported result and its league or roster
consequence before the play-by-play. Distinguish final results, projections,
interpretation, and recommendations; explain how missing evidence changes the
conclusion. One matchup does not establish a season-long trend. Keep historical
comparisons tied to their actual week and scoring conditions. Present roster
actions as proposals with verified availability and deadlines, never as agreed
or completed transactions.

Use natural English, concrete verbs, familiar words, and focused paragraphs.
Avoid repeated sentence patterns, symmetrical slogans, forced lists of three,
promotional language, em dashes, and vague claims of significance. Let the
reporting earn any restrained humor. Before delivery, check that each story's
conclusion, evidence, and any next decision make sense on their own.

Keep visible content focused on the league and football reporting. Omit blocks
that explain the website, its layout, or how to use it, such as “Here's how this
website works.” Keep necessary data caveats beside the affected reporting.

1. **Front-page lead:** a specific headline, one-sentence deck, and feature on
   the strongest supported league story: what happened, who drove it, and its
   verified significance. Expand the marquee matchup here without duplicating it
   in the scoreboard recap.
2. **League scoreboard:** a compact table with every matchup and explicit status;
   include byes separately. Give each pairing a distinctive short recap with
   verified contributors and consequences, or acknowledge unavailable lineup data.
3. **Standings desk:** ESPN standings, applicable records/points/playoff position,
   and meaningful movement only with historical comparison. Optional power
   rankings are labeled opinion with a stated basis.
4. **Around the NFL:** consequential stories explaining what
   happened, why it matters to real football, and any supported connection to
   this league. Include football analysis beyond fantasy point totals.
5. **Roster desk:** concise injury, role, usage, next-opponent, and waiver advice
   tailored to scoring and roster rules. Verify league availability immediately
   before recommending a pickup. Otherwise label “players to check.” Distinguish
   free agents from waiver claims; tie any FAAB range to actual budget/rules.
6. **Back page:** optional, evidence-backed honors, such as Performance
   of the Week, Narrow Escape, Most Agonizing Loss, Bench Regret, or Transaction
   That Mattered. Omit an honor whose evidence gate fails.
7. **Next week's marquee:** use the next confirmed league schedule, verify the
   stakes, and identify relevant players/developments. If pairings are unknown,
   say so and preview confirmed dates or decisions. Finish with a What to Watch
   box containing no more than three concrete items.

## 5. Design, check, and deliver

For every report, load both resources in one round. Read [the design pattern](references/design-pattern.md) and
load [the standalone newspaper template](assets/newspaper-template.html) through
`agent_skills_tool` using their skill-relative resource paths. Copy the loaded
HTML into the artifact workspace and populate it from the checked ledger; the
template is text, not a renderer or evidence source.

Keep the Fowling Dispatch typography, white canvas, burgundy accents and
responsive layout for each league and any matching PDF unless the user
requests a different design. Adapt the masthead and story selection. The
daily briefing renderer is reserved for Daily Daedalus.

Use embedded CSS and system fonts, with no external assets, fonts, scripts or
tracking. Escape source text and allow only safe public source URLs in links.
Charts derive from checked data; generate their widths for this edition rather
than copying sample proportions. Preserve the template's mobile stacking,
semantic tables, tabular numerals, white canvas, and print rules. Keep long
sections breakable and check that all table columns remain visible in print.

Link important public claims next to the reporting to exact articles or official
reports. Include a compact sources footer naming ESPN league data with its
season/week and retrieval time, plus the public reporting used. Never expose
private access links, IDs, emails, private messages, raw responses, or technical
MCP details in the publication, filename, metadata, or HTML comments. Team names
are the default identifiers. Keep the working ledger private.

Before release, refresh volatile scores/statuses, standings, injuries and selected
waiver availability. If facts changed, update the ledger and regenerate all affected
prose, tables, awards, charts and previews. Check every numerical and directional
claim against the final ledger, including “beat,” “lost,” “ahead,” and record
changes. Confirm all matchups are covered and headlines satisfy the story gates.
Remove stale news, unsupported certainty, duplication, template placeholders, and
website-explainer copy. Check the design pattern's release checklist, including
the exact palette and `#FFFFFF` page and newspaper canvas.

When tools allow, inspect the actual rendered HTML at desktop and mobile widths
and inspect print layout. If PDF generation is available, export from the same
final HTML, visually inspect its pages, and provide the matching PDF too. State
any unavailable rendering check briefly; never claim an unperformed check.

Save and publish the verified HTML using the host's artifact tools and return
the real download link with a brief delivery note, plus the PDF link if produced.
In Daedalus this requires successful sandbox `publish_file`, not just `write_file`.
If file creation or publication is unavailable, return the complete HTML in one
`html` code block. Do not fabricate a download URL or expose sandbox host paths.
