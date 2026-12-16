"""The last result for a saved rule survives a busy user's history window."""

import json

from autonomous_agent.charter import AutomationRule, CharterConfig, CharterOutput
from autonomous_agent.prompt import build_messages
from autonomous_agent.scheduling import (
    action,
    automation_blocked,
    empty_state,
    finish,
    prune,
    schedule,
    select_due,
)

NOW = 1_800_000_000_000
WEEK = 7 * 86400000


def weekly(rule_id):
    return AutomationRule(
        id=rule_id,
        title="Weekly forecast",
        instructions="Check the weekly forecast.",
        allowedTools=["nws_weather_tool"],
        intervalSeconds=604800,
    )


def add_cluster_history(state, count):
    for index in range(1, count + 1):
        item = action("cluster_maintenance", str(index), NOW + index * 900000)
        item.update(status="completed", runId=f"check-{index}")
        state["actions"][item["id"]] = item
        state["runs"].insert(0, {"id": item["runId"], "actionId": item["id"]})


def test_weekly_result_survives_501_health_checks_and_next_dispatch():
    state, config = empty_state(), CharterConfig()
    for area in ("cluster", "calendar", "lighting", "evolution"):
        getattr(config.responsibilities, area).enabled = False
    config.responsibilities.automations.rules = [weekly("forecast")]
    schedule(state, config, NOW)
    task = select_due(state, config, NOW)
    task.update(status="running", runId="weather-run", attempts=1)
    output = CharterOutput.model_validate(
        {
            "outcome": {
                "status": "completed",
                "summary": "Rain is expected on Friday.",
                "evidence": [{"description": "Read the forecast."}],
                "observedState": {"details": "Only for the original run."},
            },
            "notes": "Last checked Friday.",
        }
    )
    finish(state, task["id"], output, config, NOW + 1000)
    state["runs"].append({"id": task["runId"], "actionId": task["id"]})
    add_cluster_history(state, 501)

    schedule(state, config, NOW + WEEK - 1)
    assert select_due(state, config, NOW + WEEK - 1) is None
    assert len(state["runs"]) == config.maxRunsStored
    assert all(run["id"] != "weather-run" for run in state["runs"])
    assert state["actions"][task["id"]]["outcome"]["summary"] == output.outcome.summary
    assert state["actions"][task["id"]]["updatedAt"] == NOW + 1000
    schedule(state, config, NOW + WEEK)
    next_task = select_due(state, config, NOW + WEEK)
    assert next_task["id"] != task["id"]
    messages = build_messages(
        config=config, task=next_task, state=state, timestamp=NOW + WEEK
    )
    context = json.loads(messages[1]["content"])
    assert context["notes"] == output.notes
    assert context["recentActions"] == [state["actions"][task["id"]]]
    assert context["recentActions"][0]["outcome"] == {
        "summary": output.outcome.summary,
        "status": "completed",
        "reportVersion": 1,
        "mutationAttempted": False,
    }


def test_only_latest_result_per_saved_rule_is_protected_even_when_paused():
    state, config = empty_state(), CharterConfig(maxRunsStored=10)
    rules = [weekly(f"forecast-{i}") for i in range(50)]
    config.responsibilities.automations.rules = rules
    expected = set()
    for rule in rules:
        rule.enabled = False
        for index, status in enumerate(("completed", "failed", "expired")):
            item = action(
                "automation",
                f"{rule.id}:{index}",
                NOW + index,
                payload={"ruleId": rule.id},
            )
            item["status"] = status
            if status != "expired":
                item["outcome"] = {"status": status, "summary": "Forecast checked."}
            if status == "failed":
                expected.add(item["id"])
            state["actions"][item["id"]] = item
    add_cluster_history(state, 12)
    prune(state, config, NOW + WEEK)
    assert {
        item["id"] for item in state["actions"].values() if item["kind"] == "automation"
    } == expected
    assert len(state["actions"]) == config.maxRunsStored + len(rules)
    rules.clear()
    prune(state, config, NOW + WEEK)
    assert len(state["actions"]) == config.maxRunsStored
    assert expected.isdisjoint(state["actions"])


def test_hold_keeps_full_evidence_until_verified_then_preserves_effect_identity():
    state, config = empty_state(), CharterConfig(maxRunsStored=10)
    config.responsibilities.automations.rules = [weekly("forecast")]
    task = action("automation", "one", NOW, payload={"ruleId": "forecast"})
    task.update(
        status="failed",
        runId="weather-run",
        outcome={
            "status": "failed",
            "summary": "Calendar update failed.",
            "mutationAttempted": True,
            "externalId": "event-1",
            "recommendations": ["Check the calendar.", "Other diagnostics."],
            "evidence": [{"description": "The service closed the connection."}],
        },
    )
    state["actions"][task["id"]] = task
    add_cluster_history(state, 12)
    prune(state, config, NOW + WEEK)
    assert automation_blocked(state, "forecast")
    assert task["outcome"]["evidence"]
    task["verifiedRunId"] = task["runId"]
    prune(state, config, NOW + WEEK)
    assert not automation_blocked(state, "forecast")
    assert state["actions"][task["id"]]["outcome"] == {
        "status": "failed",
        "summary": "Calendar update failed.",
        "mutationAttempted": True,
        "externalId": "event-1",
        "recommendations": ["Check the calendar."],
    }
    prune(state, config, NOW + 367 * 86400000)
    assert task["id"] not in state["actions"]
