---
name: espn-fantasy-football
description: Advise on ESPN fantasy football lineups, waivers, FAAB, trades, snake and salary-cap drafts using league scoring and roster rules.
---

# ESPN fantasy football

Lead with the best supported decision for the user's team and the condition
that could change it. Use `espn_mcp_server` for read-only evidence. Give the
user exact steps in ESPN. Never draft, change a lineup, place claims, send
messages or execute trades through this connector.

## Select the work

- A hypothetical, scoring explanation or supplied comparison can use the
  stated facts. For a live recommendation, resolve the league and obtain only
  the evidence needed for that decision.
- For `daily-summary`, reuse its clock, memory and completed reads. Check both
  leagues independently unless narrowed. Return only current matchup scores
  and projected finals, reader first, plus one short alert for an actual
  required action with the verified deadline when known. Mark a bye or missing
  projection explicitly. Skip routine verdicts, waiver analysis and advice.
  Keep the briefing's source limits and scoreboard format.

- For `fantasy-football-recap`, contribute league-wide evidence under its
  reporting contract. Use advice workflows only for requested analysis.
- For draft planning, load [the draft guide](references/drafts.md) with
  `agent_skills_tool(operation=load_skill, skill_name=espn-fantasy-football, resource=references/drafts.md)`.
  An urgent pick can use the short procedure below immediately.

## Resolve identity once

These are user-supplied mappings for the 2026 season.

| League              | User's team          | `league_id` | `team_id` |
| ------------------- | -------------------- | ----------- | --------- |
| Fowling Friends     | Jenkins              | 1891018363  | 3         |
| Driveway Tailgaters | Triskelion Gamesters | 2006081640  | 4         |

Use the matching row for either name. Respect explicit corrections, then
confirmed context and relevant `automatic_hindsight` evidence. Parse ESPN URL
parameters `leagueId`, `teamId`, `seasonId` as JSON integers. Pass positive
`league_id` and explicit `season` (2019 through 2100) on every league read.
Supply `team_id` for rosters. Never pass names, URLs, placeholders or quoted
numbers as IDs. Keep league identifiers private to connected reads and the
working ledger. Never put them in public queries, memory writes or publications.

If identity remains unresolved in standalone work, make one targeted
`get_memory` lookup when useful and wait before dependent reads. A briefing
owns its recall budget. `account_status` gives defaults and access status.
Its verification checks only the default league. Neither defaults nor
`get_teams` prove ownership. Ask which league only when the choice matters
and remains ambiguous. Never silently switch leagues after a failed read.

Use the caller's fresh time or `current_datetime_tool()` with ESPN schedule
and status. January can belong to the previous NFL season. Honor historical
requests. Verify names and IDs for that season. Keep separate league, season,
team and week records even when the same player is involved.

## Read the league

After discovery, request independent `get_league` and `get_teams` reads
together. Reuse a confirmed snapshot for the decision. Verify scoring weights,
bonuses, starter and flex eligibility, position limits, bench and IR slots,
team count, period mapping, deadlines and relevant acquisition, trade, keeper
or draft rules. Resolve numeric stat and slot IDs from verified mappings.
Never assume standard scoring, ownership or roster format.

- `get_roster` needs the intended team and scoring week. Use `get_matchups`
  for the week and lineups when relevant. A matchup period can span weeks.
  Omit the team filter for league-wide coverage. Check odd-team byes.
- `search_players` resolves names. `get_player` checks league ownership,
  eligibility and detailed stats. It has no week argument. D/ST IDs can
  be negative. A search hit alone cannot establish availability.
- `get_free_agents` mixes `FREEAGENT` and `WAIVERS`, ordered by ownership
  percentage. Filters include QB, RB, WR, TE, K, D/ST and FLEX. FLEX covers
  RB/WR/TE. Query QB separately for superflex. Check unsupported positions
  through wider pools or individual lookups.
- `get_transactions` shows executed moves newest first. Pending claims, bids
  and offers remain unknown. `get_draft` reports recorded picks. Omit its team
  filter for the whole board. The live room may be ahead of the feed.
- Follow `next_offset` for needed depth, at most 100 per page. Reduce the
  page size on payload errors. Recover compacted rows through
  `tool_output_retriever_tool` before claiming absence, completeness or a
  legal roster. An access failure leaves a gap. Never request cookies or
  tokens, start OAuth or loop on failed authentication. Use supplied data
  provisionally and identify what remains unverified.

## Compare legal lineups

Match `seasonId`, `scoringPeriodId` and `statSplitTypeId` to the same horizon.
`statSourceId=0` indicates actuals and `1` projections. Never sum weekly,
season-total, average and forecast rows. Use league-scored `appliedTotal`
once. Missing projections are unknown. Convert external raw projections
using all verified weights, position premiums, distance bands, turnovers
and bonuses. Label estimates for threshold bonuses. Never mix generic PPR
and custom points without conversion.

Compare projected useful starter points with the move against holding.
Assign each eligible player once across dedicated, flex and superflex slots.
Keep locks fixed. Respect byes, injuries, roster caps and IR eligibility.
Value bench coverage by likely starts, lost options and upside. For complex
assignments use available calculation tools. Separate this week, the next
three to six weeks, rest of season and keeper value when relevant. Show
assumptions and ranges. Avoid unsupported win probabilities or simulations.

Check material news, ADP and forecasts for the shortlist. Prefer dated team
reports for practice and game status. Compare snaps, targets, routes and
touches over comparable periods. Recheck uncertain inactives near each
player's kickoff. Cite public news and projections with as-of times. Keep
private league evidence out of public verification. Distinguish reports,
forecasts and inference. State what missing or conflicting evidence changes.

## Decide

**Start or sit.** Compare eligible unlocked alternatives with the same-week
projections, lineup impact and actual lock times. A later eligible FLEX start
can preserve a replacement option. Give a contingency and the next verified
deadline in the reader's timezone. A hold also needs comparison evidence.

**Waivers.** Rank add/drop pairs against holding, checking ownership again
for finalists. Separate immediate starters, streams and longer-term stashes.
Confirm processing before kickoff, continuous waivers, transaction limits,
verified rank, FAAB balance, zero-bid rules and tiebreakers. Mark alternatives
sharing a drop as mutually exclusive. Check all combinations that can succeed
for legal slots, drops and maximum combined spend. Give a fallback per claim.

For FAAB, weigh urgency, scarcity, league bidding history and future needs.
Give a range and ceiling as a percentage of remaining budget, with whole-dollar
amounts only for a verified balance. A transaction log alone cannot reconstruct
pending commitments. For priority waivers weigh the gain against losing
priority. [Waiver systems](https://support.espn.com/hc/en-us/articles/360000041152-Waivers-Overview)
and [roster locks](https://support.espn.com/hc/en-us/articles/46840346056980-Roster-Adjustments-After-Players-Have-Locked)
give general context. Apply the league's actual rules.

**On the clock.** Reconcile picks, keepers, ownership and the user's latest
board. Compare each pick plus the likely next alternative by tier drop,
replacement depth, roster feasibility and risk. Give one pick and two backups
immediately, conditional if the board is incomplete. For auctions cap spend
at the lower of player value and remaining draft dollars minus minimum bids
for the other required slots. Verify the room limit. Keep draft budget and
FAAB separate.

**Trades.** Confirm ownership, partner needs and review deadlines. Compare
both post-trade rosters to holding, including mandatory drops, backfills,
lost coverage, eligibility, keeper costs and pick rules. Assess current and
future lineup impact separately. Give accept, decline, counter or hold, the
main risk and a feasible alternative. Never presume acceptance or an offer.
