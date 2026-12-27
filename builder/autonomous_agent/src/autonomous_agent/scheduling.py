"""Deterministic scheduling and recovery for the autonomous charter.

State mutations run under the store's fenced compare-and-set transaction. The
model supplies observations, never queue identities, enabled flags, or clocks.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from .charter import (
    EASTERN,
    TASK_RESPONSIBILITY,
    CalendarEvent,
    CharterConfig,
    CharterOutput,
    ObservationError,
    in_window,
    instant,
    revision,
    stable_id,
    task_enabled,
    task_note_key,
    task_settings,
)
from .learning import remember_proposals

PERIODIC = {
    "calendar_discovery": "calendar",
    "sports_discovery": "lighting",
    "cluster_maintenance": "cluster",
    "evolution": "evolution",
}
EVENT_KINDS = {"calendar_event", "game_lighting"}


def available_action_slots(state: dict, config: CharterConfig) -> int:
    # Keep one slot per periodic responsibility so a busy
    # calendar cannot prevent health checks or discovery of an upcoming game.
    capacity = (
        config.maxPendingActions
        - len(PERIODIC)
        - len(config.responsibilities.lighting.rules)
        - len(config.responsibilities.automations.rules)
    )
    pending = sum(
        item["kind"] in EVENT_KINDS and item["status"] in {"pending", "running"}
        for item in state["actions"].values()
    )
    return max(0, capacity - pending)


def empty_state() -> dict[str, Any]:
    return {
        "version": 2,
        "actions": {},
        "schedules": {},
        "records": {},
        "proposals": {},
        "notes": {},
        "runs": [],
        "summaries": [],
        "reported": {},
    }


def action(
    kind: str,
    identity: str,
    timestamp: int,
    *,
    due_at: int | None = None,
    payload: dict | None = None,
) -> dict[str, Any]:
    return {
        "id": stable_id(kind, identity),
        "kind": kind,
        "responsibility": TASK_RESPONSIBILITY.get(kind, "summary"),
        "status": "pending",
        "dueAt": timestamp if due_at is None else due_at,
        "createdAt": timestamp,
        "updatedAt": timestamp,
        "attempts": 0,
        "payload": payload or {},
        "outcome": None,
    }


def schedule(state: dict, config: CharterConfig, timestamp: int) -> None:
    """Add independently due work; an unavailable source cannot starve another."""
    actions = state["actions"]
    for item in actions.values():
        if item["kind"] == "daily_summary" and item["status"] in {"pending", "running"}:
            item.update(status="cancelled", updatedAt=timestamp)
    state["schedules"].pop("daily_summary", None)
    if not config.enabled:
        return
    rule_ids = {rule.id for rule in config.responsibilities.lighting.rules}
    automation_ids = {rule.id for rule in config.responsibilities.automations.rules}
    for mapping, prefix in [
        (state["schedules"], "automation:"),
        (state["notes"], "automations:"),
        (state.get("noteRevisions", {}), "automations:"),
    ]:
        for name in list(mapping):
            if name.startswith(prefix) and name[len(prefix) :] not in automation_ids:
                del mapping[name]
    for mapping, prefix in [
        (state["schedules"], "sports_discovery:"),
        (state["notes"], "lighting:"),
    ]:
        for name in list(mapping):
            if name.startswith(prefix) and name[len(prefix) :] not in rule_ids:
                del mapping[name]
    for item in actions.values():
        if (
            item["status"] == "pending"
            and item["payload"].get("ruleId")
            and (
                task_settings(config, item["kind"], item["payload"]) is None
                or (
                    item["kind"] == "automation"
                    and not task_enabled(config, item["kind"], item["payload"])
                )
            )
        ):
            item.update(status="cancelled", updatedAt=timestamp)
    pending = sum(item["status"] in {"pending", "running"} for item in actions.values())
    checks = [(kind, {}) for kind in PERIODIC]
    checks.extend(
        ("sports_discovery", {"ruleId": rule.id})
        for rule in config.responsibilities.lighting.rules
    )
    checks.extend(
        (
            "automation",
            {
                "ruleId": rule.id,
                "ruleRevision": revision(rule.model_dump()),
                "title": rule.title,
            },
        )
        for rule in config.responsibilities.automations.rules
    )
    for kind, payload in checks:
        settings = task_settings(config, kind, payload)
        window_time = (
            None
            if kind == "automation" and settings and settings.dailyTimes
            else timestamp
        )
        if not task_enabled(config, kind, payload, window_time):
            continue
        schedule_key = f"{kind}:{payload['ruleId']}" if payload else kind
        if any(
            item["kind"] == kind
            and item["payload"].get("ruleId") == payload.get("ruleId")
            and item["status"] in {"pending", "running"}
            for item in actions.values()
        ):
            continue
        last = state["schedules"].get(schedule_key)
        due_at = timestamp
        if kind == "automation":
            # An unknown effect needs owner reconciliation before this rule runs again.
            if automation_blocked(state, payload["ruleId"]):
                continue
            if settings.dailyTimes:
                local = datetime.fromtimestamp(timestamp / 1000, EASTERN)
                candidates = []
                for date in [local, local - timedelta(days=1)]:
                    for clock in settings.dailyTimes:
                        hour, minute = map(int, clock.split(":"))
                        instant = date.replace(
                            hour=hour, minute=minute, second=0, microsecond=0, fold=0
                        )
                        due = int(instant.timestamp() * 1000)
                        # Skip nonexistent spring-forward times; fall-back runs once.
                        if (
                            datetime.fromtimestamp(due / 1000, EASTERN).strftime(
                                "%H:%M"
                            )
                            != clock
                        ):
                            continue
                        if (
                            in_window(settings, due)
                            and 0 <= timestamp - due <= settings.catchUpMinutes * 60000
                        ):
                            candidates.append(due)
                if not candidates:
                    continue
                due_at = max(candidates)
                if last is not None and due_at <= last:
                    continue
            elif last is not None:
                interval = settings.intervalSeconds * 1000
                if timestamp - last < interval:
                    continue
                # One worker runs the account serially. If a manual check
                # spanned a regular start, keep the interval anchored to that
                # slot instead of measuring it from the end of the check.
                slot = last + ((timestamp - last) // interval) * interval
                if in_window(settings, slot) and any(
                    item["kind"] == kind
                    and item["payload"].get("ruleId") == payload["ruleId"]
                    and item["payload"].get("ruleRevision") == payload["ruleRevision"]
                    and item["payload"].get("manual") is True
                    and item["createdAt"] <= slot <= item["updatedAt"]
                    for item in actions.values()
                ):
                    due_at = slot
        elif last is not None and timestamp - last < settings.intervalSeconds * 1000:
            continue
        if pending >= config.maxPendingActions:
            continue
        identity = f"{payload['ruleId']}:{timestamp}" if payload else str(timestamp)
        if kind == "automation":
            payload["scheduledAt"] = due_at
        item = action(kind, identity, timestamp, due_at=due_at, payload=payload)
        actions[item["id"]] = item
        pending += 1
        state["schedules"][schedule_key] = due_at

    prune(state, config, timestamp)


def needs_reconciliation(item: dict) -> bool:
    if item.get("runId") and item.get("verifiedRunId") == item["runId"]:
        return False
    return item["kind"] == "automation" and (
        item["status"] == "uncertain"
        or (
            item["status"] == "failed"
            and (item.get("outcome") or {}).get("mutationAttempted")
        )
    )


def automation_blocked(state: dict, rule_id: str) -> bool:
    return any(
        item["kind"] == "automation"
        and item["payload"].get("ruleId") == rule_id
        and needs_reconciliation(item)
        for item in state["actions"].values()
    )


def select_due(state: dict, config: CharterConfig, timestamp: int) -> dict | None:
    eligible = []
    for item in state["actions"].values():
        if item["status"] != "pending" or not task_enabled(
            config, item["kind"], item["payload"]
        ):
            continue
        if item["kind"] == "automation" and automation_blocked(
            state, item["payload"]["ruleId"]
        ):
            continue
        if item["dueAt"] > timestamp:
            continue
        if item["kind"] == "automation":
            settings = task_settings(config, item["kind"], item["payload"])
            if (
                settings.dailyTimes
                and item["payload"].get("manual") is not True
                and timestamp
                > item["payload"]["scheduledAt"] + settings.catchUpMinutes * 60000
            ):
                item.update(status="expired", updatedAt=timestamp)
                continue
        if item["kind"] == "game_lighting":
            settings = task_settings(config, item["kind"], item["payload"])
            if item["payload"]["sport"] not in settings.sports or not in_window(
                settings, item["payload"]["startsAt"]
            ):
                item.update(status="cancelled", updatedAt=timestamp)
                continue
            deadline = item["payload"]["startsAt"] + (settings.catchUpMinutes * 60000)
            if timestamp > deadline:
                item.update(status="expired", updatedAt=timestamp)
                item["outcome"] = {
                    "status": "deferred",
                    "summary": "Game lighting was not applied: the start window elapsed.",
                }
                continue
        if task_enabled(config, item["kind"], item["payload"], timestamp):
            eligible.append(item)
    # Time-critical lighting comes first. Otherwise oldest work wins.
    return min(
        eligible,
        key=lambda item: (
            item["kind"] != "game_lighting",
            item["kind"] != "sports_discovery",
            item["dueAt"],
            item["id"],
        ),
        default=None,
    )


def recover(state: dict, timestamp: int) -> bool:
    """Dispatched work has unknown effects; never replay it as a new action."""
    recovered = False
    for item in state["actions"].values():
        if item["status"] != "running":
            continue
        recovered = True
        item.update(status="uncertain", updatedAt=timestamp)
        item["outcome"] = {
            "status": "uncertain",
            "summary": "Execution was interrupted. External effects need reconciliation.",
        }
        for run in state["runs"]:
            if run["id"] == item.get("runId") and run["status"] == "running":
                run.update(
                    status="uncertain", completedAt=timestamp, outcome=item["outcome"]
                )
        if item["kind"] == "daily_summary":
            item.update(status="cancelled", updatedAt=timestamp)
        # Calendar discovery sees this intent and reads remote state before
        # proposing another write. Lighting remains terminal for this game.
        # Cluster maintenance inspects fresh state before deciding on a repair.
    return recovered


def accept_observations(
    state: dict,
    task: dict,
    output: CharterOutput,
    config: CharterConfig,
    timestamp: int,
) -> None:
    """Validate ownership, then commit observations and their durable intents."""
    output.check_task(task["kind"])
    # finish() reconciles a moved start against the existing game. Only
    # discovery may create a new activation here.
    if output.games and task["kind"] != "sports_discovery":
        raise ObservationError("Only sports discovery may schedule game lighting")
    pending = sum(
        item["kind"] in EVENT_KINDS and item["status"] in {"pending", "running"}
        for item in state["actions"].values()
    )
    candidates: list[dict] = []
    for event in output.calendarEvents:
        if state["records"].get(event.sourceKey, {}).get("dismissed"):
            continue
        if event.is_past(timestamp) and not event.cancelled:
            continue
        payload = event.model_dump()
        identity = f"{event.sourceKey}:{revision(payload)}"
        item = action("calendar_event", identity, timestamp, payload=payload)
        for previous in state["actions"].values():
            if (
                previous["kind"] == "calendar_event"
                and previous["payload"].get("sourceKey") == event.sourceKey
                and previous["id"] != item["id"]
                and previous["status"] == "pending"
            ):
                previous.update(status="cancelled", updatedAt=timestamp)
                pending -= 1
        prior = state["actions"].get(item["id"])
        if prior:
            record = state["records"].get(event.sourceKey, {})
            changed_back = (
                prior["status"] == "completed"
                and record.get("event")
                and revision(record["event"]) != revision(payload)
            )
            reconcile_unknown = (
                prior["status"] == "uncertain"
                and prior["attempts"] < config.maxAttempts
            )
            # Only a fresh discovery can reconsider a failed report. A matching
            # remote marker or a user dismissal still takes precedence.
            report_recheck = (
                prior["status"] == "failed"
                and prior.get("recheckCalendar") is True
                and (prior.get("outcome") or {}).get("mutationAttempted") is False
                and prior["attempts"] < config.maxAttempts
                and timestamp - prior["updatedAt"]
                >= config.responsibilities.calendar.intervalSeconds * 1000
            )
            waiting_on_source = (
                prior["status"] == "failed"
                and (prior.get("outcome") or {}).get("status") == "deferred"
                and not (prior.get("outcome") or {}).get("mutationAttempted")
                and timestamp - prior["updatedAt"]
                >= config.responsibilities.calendar.intervalSeconds * 1000
            )
            if not prior.get("cancelledByUser") and (
                changed_back
                or reconcile_unknown
                or waiting_on_source
                or report_recheck
                or prior["status"] == "cancelled"
            ):
                # Preserve uncertain attempt counts; a source revision returning
                # after another revision is a new reconciliation, not a retry.
                if not (reconcile_unknown or report_recheck):
                    prior["attempts"] = 0
                prior.update(status="pending", dueAt=timestamp, updatedAt=timestamp)
                pending += 1
            continue
        candidates.append(item)

    for game in output.games:
        settings = task_settings(config, "sports_discovery", task["payload"])
        if settings is None:
            continue
        # Identity excludes start time: a postponed game is the same game.
        identity = f"{game.sport}:{game.sourceKey}"
        rule_id = task["payload"].get("ruleId")
        if rule_id:
            identity = f"{rule_id}:{identity}"
        item_id = stable_id("game_lighting", identity)
        prior = state["actions"].get(item_id)
        if prior and prior.get("cancelledByUser"):
            continue
        if prior and prior["status"] not in {"pending", "cancelled", "expired"}:
            continue
        starts_at = int(instant(game.start).timestamp() * 1000)
        payload = {**game.model_dump(), "startsAt": starts_at}
        if rule_id:
            payload["ruleId"] = rule_id
        item = action(
            "game_lighting", identity, timestamp, due_at=starts_at, payload=payload
        )
        if (
            game.status != "scheduled"
            or game.sport not in settings.sports
            or not in_window(settings, starts_at)
        ):
            item["status"] = "cancelled"
        elif timestamp > starts_at + settings.catchUpMinutes * 60000:
            item["status"] = "expired"
        if prior and prior["status"] == "pending":
            pending -= 1
        candidates.append(item)
    if (output.games or output.calendarEvents) and pending + sum(
        item["status"] == "pending" for item in candidates
    ) > config.maxPendingActions - len(PERIODIC) - len(
        config.responsibilities.lighting.rules
    ) - len(config.responsibilities.automations.rules):
        raise ObservationError(
            "Pending action capacity exceeded; observations were not committed"
        )
    for item in candidates:
        state["actions"][item["id"]] = item
    remember_proposals(state["proposals"], output.proposals, timestamp)
    if output.notes:
        key = task_note_key(task)
        state["notes"][key] = output.notes
        if task["kind"] == "automation":
            state.setdefault("noteRevisions", {})[key] = task["payload"]["ruleRevision"]


def finish(
    state: dict,
    task_id: str,
    output: CharterOutput,
    config: CharterConfig,
    timestamp: int,
) -> None:
    task = state["actions"][task_id]
    rescheduled_game = None
    if task["kind"] == "game_lighting" and output.games:
        # A last-minute official schedule check may move this same game. Never
        # admit unrelated games or turn an attempted activation into a retry.
        output.check_task(task["kind"])
        game = output.games[0]
        if (game.sourceKey, game.sport) != (
            task["payload"]["sourceKey"],
            task["payload"]["sport"],
        ):
            raise ObservationError("An activation may only reconcile its own game")
        rescheduled_game = game
        output = output.model_copy(update={"games": []})
    if output.outcome.status == "deferred" and output.outcome.mutationAttempted:
        raise ObservationError(
            "Attempted mutations cannot be deferred for automatic retry"
        )
    accept_observations(state, task, output, config, timestamp)
    task["outcome"] = output.outcome.model_dump()
    task["status"] = output.outcome.status
    task["updatedAt"] = timestamp
    if (
        output.outcome.status == "deferred"
        and task["attempts"] < config.maxAttempts
        and not task.get("cancelledByUser")
    ):
        # A deferred result means no effect was attempted. Runtime enforcement
        # must reject this classification if a mutation was actually dispatched.
        task["status"] = "pending"
        task["dueAt"] = timestamp + min(3600, 60 * 2 ** task["attempts"]) * 1000
    elif output.outcome.status == "deferred":
        task["status"] = "cancelled" if task.get("cancelledByUser") else "failed"
    if rescheduled_game is not None:
        start = int(instant(rescheduled_game.start).timestamp() * 1000)
        rule_id = task["payload"].get("ruleId")
        settings = task_settings(config, "game_lighting", task["payload"])
        task["payload"] = {**rescheduled_game.model_dump(), "startsAt": start}
        if rule_id:
            task["payload"]["ruleId"] = rule_id
        if (
            settings is None
            or rescheduled_game.status != "scheduled"
            or not in_window(settings, start)
        ):
            task["status"] = "cancelled"
        elif timestamp > start + settings.catchUpMinutes * 60000:
            task["status"] = "expired"
        elif task["status"] == "pending":
            task["dueAt"] = max(start, task["dueAt"])
    if task["kind"] == "calendar_event" and output.outcome.status == "completed":
        state["records"][task["payload"]["sourceKey"]] = {
            **state["records"].get(task["payload"]["sourceKey"], {}),
            "externalId": output.outcome.externalId,
            "observedState": output.outcome.observedState,
            "event": task["payload"],
            "updatedAt": timestamp,
        }


def _last_result(outcome: dict) -> dict:
    """Keep the public note and effect identity after detailed history expires."""
    result = {
        key: outcome[key]
        for key in ("status", "summary", "reportVersion", "mutationAttempted")
        if key in outcome
    }
    if outcome.get("externalId"):
        result["externalId"] = outcome["externalId"]
    # Older dashboards build a handoff from the first recommended step.
    if not outcome.get("reportVersion") and outcome.get("recommendations"):
        result["recommendations"] = outcome["recommendations"][:1]
    return result


def prune(state: dict, config: CharterConfig, timestamp: int) -> None:
    # Keep a year's evidence/tombstones, plus future calendar intents and active
    # work. Past uncertain work cannot be replayed: calendar discovery rejects
    # elapsed events and lighting expires by the verified start time.
    cutoff = timestamp - 366 * 86400000
    state["actions"] = {
        key: item
        for key, item in state["actions"].items()
        if item["status"] in {"pending", "running"}
        or needs_reconciliation(item)
        or (
            item["kind"] == "calendar_event"
            and not CalendarEvent.model_validate(item["payload"]).is_past(timestamp)
        )
        or item["updatedAt"] >= cutoff
    }
    # A week's health checks can outnumber the entire history before a weekly
    # rule runs again. Keep its latest result even after its run record expires.
    # A missed window without an outcome must not displace a real result.
    awaiting_result = {rule.id for rule in config.responsibilities.automations.rules}
    history = sorted(
        (item for item in state["actions"].values() if item["kind"] not in EVENT_KINDS),
        key=lambda item: item["updatedAt"],
        reverse=True,
    )
    archived = 0
    for item in history:
        latest = False
        if item["kind"] == "automation" and item.get("outcome"):
            rule_id = item["payload"].get("ruleId")
            if rule_id in awaiting_result:
                awaiting_result.remove(rule_id)
                latest = True
        if item["status"] in {"pending", "running"} or needs_reconciliation(item):
            continue
        archived += 1
        if archived <= config.maxRunsStored:
            continue
        if latest:
            item["outcome"] = _last_result(item["outcome"])
        else:
            del state["actions"][item["id"]]
    for key, record in list(state["records"].items()):
        if record.get("updatedAt", timestamp) >= cutoff or not record.get("event"):
            continue
        if CalendarEvent.model_validate(record["event"]).is_past(timestamp):
            if record.get("dismissed"):
                # User feedback outlives operational history; discard bulky
                # expired remote fields while retaining the dismissal identity.
                state["records"][key] = {
                    "dismissed": True,
                    "updatedAt": record["updatedAt"],
                }
            else:
                del state["records"][key]
    state["runs"] = state["runs"][: config.maxRunsStored]
