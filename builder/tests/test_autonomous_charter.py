"""Behavioral contracts for discovery, durable scheduling and action outcomes."""

import json
from copy import deepcopy
from datetime import datetime

import pytest
from autonomous_agent.charter import CalendarEvent, CharterConfig, CharterOutput
from autonomous_agent.prompt import (
    fallback_summary,
    parse_structured_output,
    validated_findings,
)
from autonomous_agent.scheduling import (
    accept_observations,
    action,
    empty_state,
    finish,
    prune,
    recover,
    schedule,
    select_due,
)
from pydantic import ValidationError


def ms(value):
    return int(datetime.fromisoformat(value).timestamp() * 1000)


NOW = ms("2026-11-07T12:00:00-05:00")


def output(**kwargs):
    return CharterOutput.model_validate(
        {
            "outcome": {
                "status": "completed",
                "summary": "Verified source.",
                "evidence": [{"description": "Read official schedule."}],
            },
            **kwargs,
        }
    )


def event(**kwargs):
    return {
        "sourceKey": "saline-leaves-2026",
        "sourceUrl": "https://www.salinemi.gov/newslist.php",
        "title": "Leaf pickup",
        "applicability": "Official citywide collection window.",
        "allDay": True,
        "start": "2026-11-09",
        "end": "2026-11-14",
        **kwargs,
    }


def game(**kwargs):
    return {
        "sourceKey": "msu-game-2026-11-07",
        "sourceUrl": "https://msuspartans.com/sports/football/schedule",
        "sport": "football",
        "opponent": "Opponent",
        "start": "2026-11-07T13:00:00-05:00",
        "status": "scheduled",
        **kwargs,
    }


@pytest.mark.parametrize(
    "legacy",
    [
        {"mode": "hybrid"},
        {"actionPolicy": "broad_autonomy"},
        {"feedDedupeEnabled": True},
        {"intervalSeconds": 14400},
        {"expansionPolicy": "unrestricted"},
        {
            "responsibilities": {
                "cluster": {"configurationSource": "external_repository"}
            }
        },
    ],
)
def test_retired_configuration_is_not_accepted(legacy):
    with pytest.raises(ValidationError):
        CharterConfig.model_validate(legacy)


def test_old_feed_output_is_rejected_without_echoing_private_text():
    with pytest.raises(ValueError) as error:
        parse_structured_output('{"summary":"PRIVATE", "feed_items": []}')
    assert "PRIVATE" not in str(error.value)


def test_all_day_collection_windows_remain_date_only():
    value = CalendarEvent.model_validate(event())
    assert value.calendar_times() == {
        "start": {"date": "2026-11-09"},
        "end": {"date": "2026-11-14"},
    }
    assert not value.is_past(NOW)
    assert value.is_past(ms("2026-11-14T00:00:00-05:00"))


@pytest.mark.parametrize(
    ("start", "expected"),
    [
        ("2026-07-01T18:00:00Z", "2026-07-01T14:00:00-04:00"),
        ("2026-12-01T18:00:00Z", "2026-12-01T13:00:00-05:00"),
    ],
)
def test_timed_events_follow_michigan_daylight_saving(start, expected):
    value = CalendarEvent.model_validate(
        event(allDay=False, start=start, end=start.replace("18:", "19:"))
    )
    assert value.calendar_times()["start"] == {
        "dateTime": expected,
        "timeZone": "America/Detroit",
    }


@pytest.mark.parametrize(
    "values",
    [
        {"allDay": False, "start": "2026-11-09T12:00:00", "end": "2026-11-09T13:00:00"},
        {"start": "2026-11-09", "end": "2026-11-09"},
        {"start": "2026-11-09T00:00:00Z"},
        {"sourceUrl": "https://user:secret@example.org/event"},
    ],
)
def test_ambiguous_or_invalid_calendar_inputs_fail_closed(values):
    with pytest.raises(ValidationError):
        CalendarEvent.model_validate(event(**values))


def test_calendar_discovery_skips_stale_year_and_deduplicates_current_event():
    state, config = empty_state(), CharterConfig()
    task = action("calendar_discovery", "today", NOW)
    observations = output(
        calendarEvents=[
            event(),
            event(sourceKey="old", start="2025-11-09", end="2025-11-14"),
        ]
    )
    accept_observations(state, task, observations, config, NOW)
    accept_observations(state, task, observations, config, NOW + 1000)
    assert len(state["actions"]) == 1
    assert next(iter(state["actions"].values()))["payload"]["start"] == "2026-11-09"


def test_revised_event_supersedes_pending_write():
    state, config = empty_state(), CharterConfig()
    task = action("calendar_discovery", "today", NOW)
    accept_observations(state, task, output(calendarEvents=[event()]), config, NOW)
    accept_observations(
        state, task, output(calendarEvents=[event(start="2026-11-10")]), config, NOW
    )
    assert sorted(item["status"] for item in state["actions"].values()) == [
        "cancelled",
        "pending",
    ]


def test_model_cannot_schedule_another_responsibility():
    with pytest.raises(ValueError, match="Only calendar discovery"):
        accept_observations(
            empty_state(),
            action("evolution", "today", NOW),
            output(calendarEvents=[event()]),
            CharterConfig(),
            NOW,
        )


def test_game_postponement_preserves_identity_and_completed_activation_is_not_replayed():
    state, config = empty_state(), CharterConfig()
    task = action("sports_discovery", "today", NOW)
    accept_observations(state, task, output(games=[game()]), config, NOW)
    identity = next(iter(state["actions"]))
    accept_observations(
        state,
        task,
        output(games=[game(start="2026-11-07T14:00:00-05:00")]),
        config,
        NOW,
    )
    assert list(state["actions"]) == [identity]
    assert state["actions"][identity]["dueAt"] == ms("2026-11-07T14:00:00-05:00")
    state["actions"][identity]["status"] = "completed"
    accept_observations(
        state,
        task,
        output(games=[game(start="2026-11-07T15:00:00-05:00")]),
        config,
        NOW,
    )
    assert state["actions"][identity]["status"] == "completed"
    assert len(state["actions"]) == 1  # No end-of-game task is created.


def test_cancelled_game_does_not_activate_and_can_be_rescheduled_before_execution():
    state, config = empty_state(), CharterConfig()
    task = action("sports_discovery", "today", NOW)
    for status in ("scheduled", "postponed", "scheduled", "cancelled"):
        accept_observations(
            state, task, output(games=[game(status=status)]), config, NOW
        )
        entry = next(iter(state["actions"].values()))
        assert entry["status"] == ("pending" if status == "scheduled" else "cancelled")
    assert select_due(state, config, ms("2026-11-07T13:00:00-05:00")) is None


def test_missed_game_window_expires_instead_of_lighting_a_completed_game():
    state, config = empty_state(), CharterConfig()
    task = action("sports_discovery", "today", NOW)
    accept_observations(state, task, output(games=[game()]), config, NOW)
    assert select_due(state, config, ms("2026-11-07T13:16:00-05:00")) is None
    assert next(iter(state["actions"].values()))["status"] == "expired"


def test_scheduler_prioritizes_due_game_and_pauses_individual_responsibilities():
    state, config = empty_state(), CharterConfig()
    schedule(state, config, NOW)
    task = action("sports_discovery", "today", NOW)
    accept_observations(state, task, output(games=[game()]), config, NOW)
    assert (
        select_due(state, config, ms("2026-11-07T13:00:00-05:00"))["kind"]
        == "game_lighting"
    )
    config.responsibilities.lighting.enabled = False
    assert (
        select_due(state, config, ms("2026-11-07T13:00:00-05:00"))["responsibility"]
        != "lighting"
    )
    config.enabled = False
    assert select_due(state, config, NOW) is None


def test_unavailable_work_does_not_prevent_other_responsibilities_from_being_scheduled():
    state, config = empty_state(), CharterConfig()
    schedule(state, config, NOW)
    for item in state["actions"].values():
        if item["kind"] == "calendar_discovery":
            item["status"] = "uncertain"
    schedule(state, config, NOW + 1000)
    assert {
        item["kind"]
        for item in state["actions"].values()
        if item["status"] == "pending"
    } == {
        "sports_discovery",
        "cluster_maintenance",
        "evolution",
    }


def test_restart_never_replays_dispatched_game_or_cluster_work():
    state, config = empty_state(), CharterConfig()
    task = action("sports_discovery", "today", NOW)
    accept_observations(state, task, output(games=[game()]), config, NOW)
    entry = next(iter(state["actions"].values()))
    entry.update(status="running", runId="run-interrupted")
    state["runs"] = [{"id": "run-interrupted", "status": "running"}]
    recover(state, NOW)
    assert entry["status"] == "uncertain"
    assert state["runs"][0]["status"] == "uncertain"
    accept_observations(state, task, output(games=[game()]), config, NOW)
    assert entry["status"] == "uncertain"
    assert select_due(state, config, ms("2026-11-07T13:00:00-05:00")) is None


def test_completion_requires_evidence_but_failure_does_not_invent_it():
    with pytest.raises(ValidationError, match="evidence"):
        CharterOutput.model_validate(
            {"outcome": {"status": "completed", "summary": "done"}}
        )
    assert output().outcome.evidence
    assert (
        CharterOutput.model_validate(
            {"outcome": {"status": "uncertain", "summary": "Lost stream"}}
        ).outcome.status
        == "uncertain"
    )


def test_calendar_dismissal_survives_a_completion_racing_cancellation():
    state, config = empty_state(), CharterConfig()
    task = action("calendar_event", "one", NOW, payload=event())
    state["actions"][task["id"]] = task
    state["records"][event()["sourceKey"]] = {"dismissed": True}
    finish(
        state,
        task["id"],
        output(
            outcome={
                "status": "completed",
                "summary": "Verified event",
                "externalId": "remote-id",
                "observedState": {"title": "Leaf pickup"},
                "evidence": [{"description": "Read back event"}],
            }
        ),
        config,
        NOW,
    )
    assert state["records"][event()["sourceKey"]]["dismissed"] is True
    assert state["records"][event()["sourceKey"]]["externalId"] == "remote-id"
    before = deepcopy(state)
    accept_observations(
        state,
        action("calendar_discovery", "later", NOW),
        output(calendarEvents=[event(start="2026-11-10")]),
        config,
        NOW,
    )
    assert state == before


def test_last_minute_game_change_reschedules_the_same_activation_before_any_write():
    state, config = empty_state(), CharterConfig()
    accept_observations(
        state,
        action("sports_discovery", "today", NOW),
        output(games=[game()]),
        config,
        NOW,
    )
    task = next(iter(state["actions"].values()))
    task.update(status="running", attempts=1)
    correction = output(
        outcome={"status": "deferred", "summary": "Official tipoff moved."},
        games=[game(start="2026-11-07T14:00:00-05:00")],
    )
    finish(state, task["id"], correction, config, ms("2026-11-07T13:00:00-05:00"))
    assert task["status"] == "pending"
    assert task["dueAt"] == ms("2026-11-07T14:00:00-05:00")
    assert len(state["actions"]) == 1
    assert select_due(state, config, ms("2026-11-07T13:15:00-05:00")) is None
    assert (
        select_due(state, config, ms("2026-11-07T14:00:00-05:00"))["id"] == task["id"]
    )
    correction.outcome.mutationAttempted = True
    with pytest.raises(ValueError, match="unattempted"):
        finish(state, task["id"], correction, config, NOW)


def test_observation_batch_rejects_conflicting_identities():
    with pytest.raises(ValidationError, match="once per result"):
        output(calendarEvents=[event(), event(start="2026-11-10")])


@pytest.mark.parametrize(
    "kind,observations,overrides,expected",
    [
        (
            "calendar_discovery",
            {"calendarEvents": [event(cancelled=True)]},
            {},
            "The calendar check found 1 event (1 cancelled).",
        ),
        (
            "sports_discovery",
            {"games": [game(), game(sourceKey="other", status="postponed")]},
            {},
            "The schedule check found 2 games (1 scheduled).",
        ),
        ("calendar_discovery", {"games": [game()]}, {}, None),
        ("sports_discovery", {"games": [game(), game()]}, {}, None),
        ("sports_discovery", {"games": [game()]}, {"evidence": []}, None),
        ("sports_discovery", {"games": [game()]}, {"status": "partial"}, None),
        ("sports_discovery", {"games": [game()]}, {"mutationAttempted": True}, None),
        ("sports_discovery", {"games": [game()]}, {"skipped": ["one"]}, None),
        ("sports_discovery", {"games": [game()]}, {"recommendations": ["one"]}, None),
        ("sports_discovery", {"games": [game()]}, {"summary": ""}, None),
        (None, {"games": [game()]}, {}, None),
    ],
)
def test_discovery_note_requires_a_complete_task_and_only_a_format_error(
    kind, observations, overrides, expected
):
    body = {
        "outcome": {
            "status": "completed",
            "evidence": [{"description": "Checked"}],
            "summary": "One. Two. Three. Four.",
            **overrides,
        },
        **observations,
    }
    original = deepcopy(body)
    with pytest.raises(ValidationError) as exc:
        CharterOutput.model_validate(body)
    candidate = validated_findings(body, kind, exc.value)
    assert (
        fallback_summary(candidate, kind, exc.value) if candidate else None
    ) == expected
    assert body == original


@pytest.mark.parametrize(
    "fields",
    [{}, {"summary": ""}, {"summary": "   "}, {"summary": None}, {"summary": 7}],
)
def test_missing_note_preserves_findings_but_requires_a_real_correction(fields):
    body = {
        "outcome": {
            "status": "completed",
            "evidence": [{"description": "Checked the schedule."}],
            **fields,
        },
        "games": [game()],
    }
    with pytest.raises(ValidationError) as exc:
        CharterOutput.model_validate(body)
    findings = validated_findings(body, "sports_discovery", exc.value)
    assert findings is not None
    assert findings.games[0].sourceKey == body["games"][0]["sourceKey"]
    assert fallback_summary(findings, "sports_discovery", exc.value) is None
    assert validated_findings(body, "calendar_discovery", exc.value) is None


def test_calendar_completion_needs_both_fields_before_publication():
    result = output()
    result.outcome.externalId = "id"
    with pytest.raises(ValueError, match="observedState"):
        result.check_task("calendar_event")
    result.outcome.observedState = {"id": "id"}
    result.check_task("calendar_event")


def test_cancelled_uncertain_calendar_intent_is_not_requeued():
    state, config = empty_state(), CharterConfig()
    discovery = action("calendar_discovery", "today", NOW)
    accept_observations(state, discovery, output(calendarEvents=[event()]), config, NOW)
    task = next(iter(state["actions"].values()))
    task.update(status="uncertain", cancelledByUser=True, attempts=1)
    accept_observations(state, discovery, output(calendarEvents=[event()]), config, NOW)
    assert task["status"] == "uncertain"


def test_calendar_source_failure_retries_only_after_discovery_cooldown():
    state, config = empty_state(), CharterConfig()
    discovery = action("calendar_discovery", "today", NOW)
    observation = output(calendarEvents=[event()])
    accept_observations(state, discovery, observation, config, NOW)
    task = next(iter(state["actions"].values()))
    task.update(status="running", attempts=config.maxAttempts)
    finish(
        state,
        task["id"],
        output(outcome={"status": "deferred", "summary": "Google access unavailable."}),
        config,
        NOW,
    )
    assert task["status"] == "failed"
    accept_observations(state, discovery, observation, config, NOW + 1)
    assert task["status"] == "failed"
    retry_at = NOW + config.responsibilities.calendar.intervalSeconds * 1000
    accept_observations(state, discovery, observation, config, retry_at)
    assert task["status"] == "pending"
    assert task["attempts"] == 0
    assert task["dueAt"] == retry_at


def test_calendar_schedule_reverting_to_an_older_revision_is_reconciled_again():
    state, config = empty_state(), CharterConfig()
    discovery = action("calendar_discovery", "today", NOW)
    for day in ("2026-11-09", "2026-11-10", "2026-11-09"):
        accept_observations(
            state, discovery, output(calendarEvents=[event(start=day)]), config, NOW
        )
        pending = [
            item for item in state["actions"].values() if item["status"] == "pending"
        ]
        assert len(pending) == 1
        task = pending[0]
        assert task["payload"]["start"] == day
        finish(
            state,
            task["id"],
            output(
                outcome={
                    "status": "completed",
                    "summary": "Updated date",
                    "externalId": "same-google-event",
                    "observedState": {"start": day},
                    "evidence": [{"description": "Read event back"}],
                }
            ),
            config,
            NOW,
        )
    assert len(state["actions"]) == 2


def test_source_reverting_before_dispatch_cancels_the_superseded_pending_revision():
    state, config = empty_state(), CharterConfig()
    discovery = action("calendar_discovery", "today", NOW)
    for day in ("2026-11-09", "2026-11-10", "2026-11-09"):
        accept_observations(
            state, discovery, output(calendarEvents=[event(start=day)]), config, NOW
        )
    pending = [
        item for item in state["actions"].values() if item["status"] == "pending"
    ]
    assert len(pending) == 1
    assert pending[0]["payload"]["start"] == "2026-11-09"


def test_frequent_health_history_is_bounded_without_losing_active_work_or_game_identity():
    state, config = empty_state(), CharterConfig(maxRunsStored=10)
    for index in range(30):
        task = action("cluster_maintenance", str(index), NOW + index)
        task["status"] = "completed"
        state["actions"][task["id"]] = task
    active = action("cluster_maintenance", "active", NOW)
    state["actions"][active["id"]] = active
    accept_observations(
        state,
        action("sports_discovery", "today", NOW),
        output(games=[game()]),
        config,
        NOW,
    )
    lighting = next(
        item for item in state["actions"].values() if item["kind"] == "game_lighting"
    )
    lighting["status"] = "uncertain"
    prune(state, config, NOW + 100)
    assert len(state["actions"]) == 12
    assert state["actions"][active["id"]]["status"] == "pending"
    assert state["actions"][lighting["id"]]["status"] == "uncertain"


def test_periodic_scheduling_respects_pending_capacity_and_retries_when_space_opens():
    state, config = empty_state(), CharterConfig(maxPendingActions=10)
    for index in range(10):
        task = action("calendar_event", str(index), NOW, payload=event())
        state["actions"][task["id"]] = task
    schedule(state, config, NOW)
    assert len(state["actions"]) == 10
    assert state["schedules"] == {}
    next(iter(state["actions"].values()))["status"] = "completed"
    schedule(state, config, NOW)
    assert sum(item["status"] == "pending" for item in state["actions"].values()) == 10
    assert "calendar_discovery" in state["schedules"]


def steelers_config():
    return CharterConfig.model_validate(
        {
            "responsibilities": {
                "lighting": {
                    "rules": [
                        {
                            "id": "steelers",
                            "title": "Steelers kickoff",
                            "team": "Pittsburgh Steelers",
                            "sports": ["football"],
                            "scene": "Go Steelers!",
                            "weekdays": [6, 0, 3],
                            "months": [9, 10, 11, 12, 1, 2],
                            "intervalSeconds": 3600,
                        }
                    ]
                }
            }
        }
    )


@pytest.mark.parametrize(
    ("when", "allowed"),
    [
        ("2026-11-08T13:00:00-05:00", True),  # Sunday
        ("2026-11-09T20:00:00-05:00", True),  # Monday
        ("2026-11-12T20:00:00-05:00", True),  # Thursday
        ("2026-11-07T13:00:00-05:00", False),  # Saturday
        ("2027-02-28T23:59:59-05:00", True),
        ("2027-03-01T00:00:00-05:00", False),
        ("2026-09-03T20:00:00-04:00", True),
        ("2026-08-31T20:00:00-04:00", False),
        ("2026-11-10T02:00:00Z", True),  # still Monday locally
    ],
)
def test_rule_windows_gate_discovery_and_claims(when, allowed):
    from autonomous_agent.charter import task_enabled

    state, config, now = empty_state(), steelers_config(), ms(when)
    schedule(state, config, now)
    checks = [
        item
        for item in state["actions"].values()
        if item["payload"].get("ruleId") == "steelers"
    ]
    assert bool(checks) == allowed
    assert (
        task_enabled(config, "sports_discovery", {"ruleId": "steelers"}, now) == allowed
    )
    # A previously queued check also cannot bypass the window.
    task = action("sports_discovery", "queued", now, payload={"ruleId": "steelers"})
    state["actions"] = {task["id"]: task}
    assert bool(select_due(state, config, now)) == allowed


def test_lighting_rules_keep_separate_schedules_notes_and_game_identity():
    state, config = empty_state(), steelers_config()
    now = ms("2026-11-08T12:00:00-05:00")
    schedule(state, config, now)
    checks = [
        item for item in state["actions"].values() if item["kind"] == "sports_discovery"
    ]
    assert len(checks) == 2
    observed = output(
        games=[game(start="2026-11-08T13:00:00-05:00")],
        notes="Keep this rule's schedule.",
    )
    for check in checks:
        accept_observations(state, check, observed, config, now)
    games = [
        item for item in state["actions"].values() if item["kind"] == "game_lighting"
    ]
    assert len(games) == 2
    assert {item["payload"].get("ruleId") for item in games} == {None, "steelers"}
    assert state["notes"]["lighting:steelers"] == observed.notes
    assert state["notes"]["lighting"] == observed.notes
    config.responsibilities.lighting.rules.clear()
    schedule(state, config, now)
    assert "lighting:steelers" not in state["notes"]
    assert "sports_discovery:steelers" not in state["schedules"]
    assert all(
        item["status"] == "cancelled"
        for item in state["actions"].values()
        if item["payload"].get("ruleId")
    )
    assert any(
        item["status"] == "pending"
        for item in games
        if not item["payload"].get("ruleId")
    )


@pytest.mark.parametrize(
    "override",
    [
        {"start": "2026-11-10T13:00:00-05:00"},
        {"start": "2027-03-01T13:00:00-05:00"},
        {"sport": "mens_basketball", "start": "2026-11-08T13:00:00-05:00"},
    ],
)
def test_discovered_games_cannot_bypass_rule_filters(override):
    state, config = empty_state(), steelers_config()
    task = action("sports_discovery", "steelers", NOW, payload={"ruleId": "steelers"})
    accept_observations(state, task, output(games=[game(**override)]), config, NOW)
    assert all(item["status"] == "cancelled" for item in state["actions"].values())


def test_legacy_settings_gain_defaults_and_duplicate_windows_are_rejected():
    config = CharterConfig.model_validate(
        {"responsibilities": {"lighting": {"scene": "Old scene"}}}
    )
    assert config.responsibilities.lighting.team == "Michigan State"
    assert config.responsibilities.lighting.rules == []
    with pytest.raises(ValidationError):
        CharterConfig.model_validate(
            {"responsibilities": {"lighting": {"weekdays": [0, 0]}}}
        )


def test_pending_game_respects_changed_sport_filter_before_dispatch():
    state, config = empty_state(), steelers_config()
    now = ms("2026-11-08T13:00:00-05:00")
    task = action("sports_discovery", "steelers", now, payload={"ruleId": "steelers"})
    accept_observations(
        state,
        task,
        output(games=[game(start="2026-11-08T13:00:00-05:00")]),
        config,
        now,
    )
    config.responsibilities.lighting.rules[0].sports = ["mens_basketball"]
    assert select_due(state, config, now) is None
    assert all(item["status"] == "cancelled" for item in state["actions"].values())


@pytest.mark.parametrize(
    "when", ["2026-07-01T18:00:00-04:00", "2026-11-09T23:00:00-05:00"]
)
def test_briefings_are_retired_even_with_old_settings_and_pending_work(when):
    now = ms(when)
    config = CharterConfig.model_validate(
        {"summary": {"time": "18:00"}, "maxSummariesStored": 90}
    )
    assert "summary" not in config.model_dump()
    assert "maxSummariesStored" not in config.model_dump()
    state = empty_state()
    old = action("daily_summary", "retired", now)
    state["actions"][old["id"]] = old
    state["summaries"] = [{"id": "historical", "items": [{"summary": "old evidence"}]}]
    schedule(state, config, now)
    assert old["status"] == "cancelled"
    assert "daily_summary" not in state["schedules"]
    assert not any(
        item["kind"] == "daily_summary" and item["status"] == "pending"
        for item in state["actions"].values()
    )
    assert select_due(state, config, now)["kind"] != "daily_summary"
    assert state["summaries"] == [
        {"id": "historical", "items": [{"summary": "old evidence"}]}
    ]


@pytest.mark.parametrize(
    ("note", "limits"),
    [
        ("word " * 81, {"80 words"}),
        ("x" * 601, {"600 characters"}),
        ("Blocked.\nLogs follow.", {"one line"}),
        ("First. Second. Third. Fourth.", {"three sentences"}),
        (
            "First.\r\nSecond. Third. Fourth. " + "word " * 81,
            {"one line", "80 words", "three sentences"},
        ),
    ],
)
def test_public_notes_report_only_violated_limits(note, limits):
    with pytest.raises(ValueError) as error:
        parse_structured_output(
            json.dumps({"outcome": {"status": "deferred", "summary": note}})
        )
    assert {
        rule
        for rule in ("one line", "80 words", "three sentences", "600 characters")
        if rule in str(error.value)
    } == limits
    assert note not in str(error.value)


@pytest.mark.parametrize("status", ["completed", "partial"])
def test_invalid_summary_and_omitted_evidence_both_reach_the_first_correction(status):
    report = {"outcome": {"status": status, "summary": "One. Two. Three. Four."}}
    with pytest.raises(ValueError) as error:
        parse_structured_output(json.dumps(report))
    assert "/outcome/summary" in str(error.value)
    assert "/outcome/evidence" in str(error.value)
    assert "observedState" not in str(error.value)


def test_handoff_keeps_owner_guidance_separate_from_operational_evidence():
    note = (
        "Document search is blocked because its collection cannot load into memory. "
        "Raise the querynode memory limit to 32Gi in your deployment chart; I cannot deploy that chart from here. "
        "After deployment, rerun ingestion and check that a document search answers."
    )
    result = output(
        outcome={
            "status": "deferred",
            "summary": note,
            "evidence": [
                {
                    "description": "Observed memory guard rejected the load.",
                    "reference": "synthetic service logs",
                }
            ],
            "recommendations": ["Keep the existing wrapper post-render step."],
        }
    )
    assert result.outcome.summary == note
    assert result.outcome.reportVersion == 1
    assert result.outcome.evidence[0].reference == "synthetic service logs"


def test_partial_lighting_handoff_keeps_unavailable_devices_explicit():
    note = "The game scene is on in the living room. The office lamp is offline; check its power and connection before trying it again."
    result = output(
        outcome={
            "status": "partial",
            "summary": note,
            "skipped": ["office-lamp"],
            "evidence": [{"description": "Read back living-room light state."}],
        }
    )
    assert result.outcome.status == "partial"
    assert "offline" in result.outcome.summary


def test_time_abbreviations_do_not_split_a_sentence():
    text = (
        "The check ran at 9 a.m. Eastern. The service answered. Check again tomorrow."
    )
    assert output(outcome={"status": "failed", "summary": text}).outcome.summary == text
    with pytest.raises(ValidationError, match="three sentences"):
        output(
            outcome={
                "status": "failed",
                "summary": "Check at 9 p.m. Try again. Wait. Check status.",
            }
        )


def test_new_discovery_rechecks_only_proven_unattempted_calendar_work():
    state, config = empty_state(), CharterConfig(maxAttempts=2)
    task = action("calendar_discovery", "check", NOW)

    def discover(at):
        accept_observations(state, task, output(calendarEvents=[event()]), config, at)
        return next(iter(state["actions"].values()))

    prior = discover(NOW)
    prior.update(
        status="failed",
        attempts=1,
        recheckCalendar=True,
        outcome={"mutationAttempted": False},
    )
    later = NOW + config.responsibilities.calendar.intervalSeconds * 1000
    assert discover(later - 1)["status"] == "failed"
    prior["outcome"]["mutationAttempted"] = True
    assert discover(later)["status"] == "failed"
    prior["outcome"]["mutationAttempted"] = False
    assert discover(later)["status"] == "pending"
    assert prior["attempts"] == 1
    prior.update(status="failed", attempts=2)
    assert discover(later + 1000)["status"] == "failed"


def test_owner_confirmation_only_releases_exact_hold_without_catching_up():
    config = CharterConfig.model_validate(
        {
            "responsibilities": {
                "automations": {
                    "rules": [
                        {
                            "id": "custom",
                            "title": "Example",
                            "instructions": "Check",
                            "allowedTools": ["clock"],
                            "dailyTimes": ["12:00"],
                        }
                    ]
                }
            }
        }
    )
    state = empty_state()

    def scheduled(now):
        schedule(state, config, now)
        return [v for v in state["actions"].values() if v["kind"] == "automation"]

    (first,) = scheduled(NOW)
    first.update(status="uncertain", runId="attempt", verifiedRunId="older")
    tomorrow = ms("2026-11-08T12:00:00-05:00")
    assert len(scheduled(tomorrow)) == 1
    first["verifiedRunId"] = "attempt"
    state["schedules"]["automation:custom"] = tomorrow
    assert len(scheduled(tomorrow + 1000)) == 1
    assert len(scheduled(tomorrow + 86400000)) == 2
