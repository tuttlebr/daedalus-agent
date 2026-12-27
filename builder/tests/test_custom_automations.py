"""Custom tasks use service tools and deterministic schedules, independent of Hue."""

import json
from datetime import datetime

import pytest
from autonomous_agent.charter import (
    AutomationRule,
    CharterConfig,
    revision,
    task_enabled,
)
from autonomous_agent.prompt import build_messages
from autonomous_agent.scheduling import action, empty_state, prune, schedule, select_due
from pydantic import ValidationError


def ms(value):
    return int(datetime.fromisoformat(value).timestamp() * 1000)


def config(**settings):
    result = CharterConfig()
    for name in ("calendar", "lighting", "cluster", "evolution"):
        getattr(result.responsibilities, name).enabled = False
    result.responsibilities.automations.rules = [
        AutomationRule(
            id="weather",
            title="Morning weather",
            instructions="Check the forecast and summarize rain.",
            allowedTools=["nws_weather_tool"],
            **settings,
        )
    ]
    return result


def queue_manual(state, cfg, now):
    rule = cfg.responsibilities.automations.rules[0]
    task = action(
        "automation",
        "manual",
        now,
        payload={
            "manual": True,
            "ruleId": rule.id,
            "title": rule.title,
            "scheduledAt": now,
            "ruleRevision": revision(rule.model_dump()),
        },
    )
    state["actions"][task["id"]] = task
    return task


@pytest.mark.parametrize("daily", [False, True])
def test_run_now_outside_calendar_window_preserves_next_regular_start(daily):
    cfg = config(dailyTimes=["08:00"] if daily else [], weekdays=[0], months=[11])
    state = empty_state()
    saturday = ms("2026-10-31T13:00:00-04:00")
    monday = ms("2026-11-02T08:00:00-05:00")
    task = queue_manual(state, cfg, saturday)
    # A busy worker can pick up a manual run after the daily catch-up window.
    now = saturday + 20 * 60000
    schedule(state, cfg, now)
    assert select_due(state, cfg, now) == task
    assert task_enabled(cfg, "automation", task["payload"], now)
    guide, data = build_messages(config=cfg, task=task, state=state, timestamp=now)
    assert "owner requested this run now" in guide["content"]
    assert json.loads(data["content"])["settings"]["allowedTools"] == [
        "nws_weather_tool"
    ]
    task.update(status="completed", updatedAt=now)
    schedule(state, cfg, now + 1)
    assert not state["schedules"]
    assert select_due(state, cfg, now + 1) is None
    schedule(state, cfg, monday)
    scheduled = select_due(state, cfg, monday)
    assert scheduled["id"] != task["id"]
    assert "manual" not in scheduled["payload"]
    assert state["schedules"] == {"automation:weather": monday}


@pytest.mark.parametrize("duration", [1000, 90000])
def test_manual_check_does_not_restart_an_interval_even_when_it_overlaps(duration):
    cfg = config(intervalSeconds=300)
    state = empty_state()
    first = ms("2026-11-09T08:00:00-05:00")
    schedule(state, cfg, first)
    select_due(state, cfg, first)["status"] = "completed"
    start = first + 240000
    manual = queue_manual(state, cfg, start)
    schedule(state, cfg, start)
    assert select_due(state, cfg, start) == manual
    assert state["schedules"] == {"automation:weather": first}
    manual.update(status="completed", updatedAt=start + duration)
    now = max(start + duration, first + 300000)
    schedule(state, cfg, now)
    second = select_due(state, cfg, now)
    assert second["dueAt"] == first + 300000
    second.update(status="completed")
    schedule(state, cfg, first + 599999)
    assert select_due(state, cfg, first + 599999) is None
    schedule(state, cfg, first + 600000)
    assert select_due(state, cfg, first + 600000)["dueAt"] == first + 600000


def test_manual_task_cannot_bypass_pauses_edits_holds_or_removal():
    cfg = config(weekdays=[6])
    state = empty_state()
    now = ms("2026-11-09T08:00:00-05:00")
    task = queue_manual(state, cfg, now)
    area = cfg.responsibilities.automations
    for settings in (cfg, area, area.rules[0]):
        settings.enabled = False
        assert not task_enabled(cfg, "automation", task["payload"], now)
        assert select_due(state, cfg, now) is None
        settings.enabled = True
    state["actions"]["held"] = {**task, "id": "held", "status": "uncertain"}
    assert select_due(state, cfg, now) is None
    del state["actions"]["held"]
    area.rules[0].instructions = "Different task."
    schedule(state, cfg, now)
    assert task["status"] == "cancelled"
    task = queue_manual(state, cfg, now)
    area.rules.clear()
    schedule(state, cfg, now)
    assert task["status"] == "cancelled"


def test_independent_rules_schedule_once_and_keep_scoped_instructions():
    cfg = config(intervalSeconds=300)
    cfg.responsibilities.automations.rules.append(
        AutomationRule(
            id="network",
            title="Network check",
            instructions="Inspect current network health.",
            allowedTools=["unifi_mcp_server__get_health"],
            intervalSeconds=600,
        )
    )
    state = empty_state()
    now = ms("2026-11-09T08:00:00-05:00")
    schedule(state, cfg, now)
    schedule(state, cfg, now + 10000)
    assert len(state["actions"]) == 2
    task = select_due(state, cfg, now)
    messages = build_messages(config=cfg, task=task, state=state, timestamp=now)
    context = json.loads(messages[1]["content"])
    rule = next(
        rule
        for rule in cfg.responsibilities.automations.rules
        if rule.id == task["payload"]["ruleId"]
    )
    assert context["settings"]["allowedTools"] == rule.allowedTools
    assert context["settings"]["instructions"] == rule.instructions
    assert "selected" in messages[0]["content"]
    task.update(status="completed")
    schedule(state, cfg, now + 600000)
    assert len(state["actions"]) == 3


def test_only_kubernetes_list_tasks_receive_bounded_query_guidance():
    cfg = config()
    state = empty_state()
    now = ms("2026-11-09T08:00:00-05:00")
    schedule(state, cfg, now)
    task = select_due(state, cfg, now)
    rule = cfg.responsibilities.automations.rules[0]
    rule.instructions = "Check the selected namespace only."
    for tool in [
        "nws_weather_tool",
        "k8s_mcp_server__getResource",
        "k8s_mcp_server__listResources",
    ]:
        rule.allowedTools = [tool]
        guide, data = build_messages(config=cfg, task=task, state=state, timestamp=now)
        assert (
            json.loads(data["content"])["settings"]["instructions"] == rule.instructions
        )
        assert json.loads(data["content"])["settings"]["allowedTools"] == [tool]
        if tool.endswith("__listResources"):
            assert "omit namespace" in guide["content"]
            assert "narrower" in guide["content"]
            assert "matched" in guide["content"] and "truncated" in guide["content"]
        else:
            assert "listResources" not in guide["content"]


def test_daily_schedule_windows_expiration_and_dst():
    cfg = config(dailyTimes=["08:00"], weekdays=[0], months=[11])
    state = empty_state()
    schedule(state, cfg, ms("2026-11-09T07:59:59-05:00"))
    assert not state["actions"]
    now = ms("2026-11-09T08:00:05-05:00")
    schedule(state, cfg, now)
    task = select_due(state, cfg, now)
    assert task["dueAt"] == ms("2026-11-09T08:00:00-05:00")
    task["status"] = "completed"
    schedule(state, cfg, now + 60000)
    assert len(state["actions"]) == 1
    schedule(state, cfg, ms("2026-11-10T08:00:00-05:00"))
    assert len(state["actions"]) == 1
    # A queued fixed-time task cannot run after its missed-start allowance.
    task["status"] = "pending"
    assert select_due(state, cfg, now + 16 * 60000) is None
    assert task["status"] == "expired"
    fall = config(dailyTimes=["01:30"])
    state = empty_state()
    schedule(state, fall, ms("2026-11-01T01:30:05-04:00"))
    next(iter(state["actions"].values()))["status"] = "completed"
    schedule(state, fall, ms("2026-11-01T01:30:05-05:00"))
    assert len(state["actions"]) == 1
    spring = config(dailyTimes=["02:30"])
    state = empty_state()
    schedule(state, spring, ms("2026-03-08T03:30:05-04:00"))
    assert not state["actions"]


def test_pause_edit_and_removal_revoke_queued_work():
    cfg = config()
    state = empty_state()
    now = ms("2026-11-09T08:00:00-05:00")
    schedule(state, cfg, now)
    task = next(iter(state["actions"].values()))
    assert task_enabled(cfg, "automation", task["payload"], now)
    cfg.responsibilities.automations.rules[0].allowedTools.append(
        "perplexity_search_tool"
    )
    assert not task_enabled(cfg, "automation", task["payload"], now)
    schedule(state, cfg, now)
    assert task["status"] == "cancelled"
    cfg.responsibilities.automations.rules.clear()
    schedule(state, cfg, now)
    assert not state["schedules"]
    assert select_due(state, cfg, now) is None


def test_uncertain_effects_hold_only_the_affected_rule_and_survive_pruning():
    cfg = config(intervalSeconds=300)
    state = empty_state()
    now = ms("2026-11-09T08:00:00-05:00")
    schedule(state, cfg, now)
    task = next(iter(state["actions"].values()))
    task["status"] = "uncertain"
    cfg.responsibilities.automations.rules.append(
        AutomationRule(
            id="other",
            title="Other task",
            instructions="Check weather elsewhere.",
            allowedTools=["nws_weather_tool"],
        )
    )
    schedule(state, cfg, now + 600000)
    assert len(state["actions"]) == 2
    assert select_due(state, cfg, now + 600000)["payload"]["ruleId"] == "other"
    prune(state, cfg, now + 400 * 86400000)
    assert task["id"] in state["actions"]


@pytest.mark.parametrize(
    "patch",
    [
        {"allowedTools": []},
        {"allowedTools": ["*"]},
        {"allowedTools": ["tool", "tool"]},
        {"dailyTimes": ["24:00"]},
        {"dailyTimes": ["08:00", "08:00"]},
        {"instructions": " "},
    ],
)
def test_invalid_automation_contracts(patch):
    with pytest.raises(ValidationError):
        AutomationRule.model_validate(
            {
                "id": "one",
                "title": "Check",
                "instructions": "Check the weather.",
                "allowedTools": ["nws_weather_tool"],
                **patch,
            }
        )


def test_daily_catch_up_crosses_midnight_using_the_scheduled_day():
    cfg = config(dailyTimes=["23:59"], weekdays=[0])
    state = empty_state()
    now = ms("2026-11-10T00:05:00-05:00")
    schedule(state, cfg, now)
    task = select_due(state, cfg, now)
    assert task["dueAt"] == ms("2026-11-09T23:59:00-05:00")
    assert task_enabled(cfg, "automation", task["payload"], now)
