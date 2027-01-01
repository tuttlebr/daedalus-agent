"""Fenced Redis state for the autonomous charter; no retired queue/feed reads."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import time
import uuid
from collections.abc import Callable
from typing import Any

import redis
from pydantic import TypeAdapter, ValidationError

from .charter import (
    AutomationTools,
    CharterConfig,
    CharterOutput,
    ObservationError,
    task_enabled,
)
from .scheduling import empty_state, finish, recover, schedule, select_due

_ACTIVATION = TypeAdapter(AutomationTools)


def _activated(raw: str | None, tools: frozenset[str]) -> bool:
    """The user must agree to exactly the current operator-selected tools."""
    if not raw:
        return False
    try:
        granted = _ACTIVATION.validate_json(raw, strict=True)
    except ValidationError:
        return False
    return len(granted) == len(tools) and set(granted) == tools


def now_ms() -> int:
    return int(time.time() * 1000)


def key(user_id: str, name: str) -> str:
    return f"autonomy:{user_id}:charter:{name}"


class WorkerLeaseLost(RuntimeError):
    """The worker no longer owns execution or persistence for this account."""


class RedisStore:
    def __init__(
        self,
        redis_url: str | None = None,
        *,
        personal_users: dict[str, frozenset[str]] | None = None,
    ) -> None:
        self.redis = redis.from_url(
            redis_url or os.getenv("REDIS_URL", "redis://redis:6379"),
            decode_responses=True,
        )
        self._lease_tokens: dict[str, str] = {}
        self._personal_users = dict(personal_users or {})

    def ping(self) -> None:
        self.redis.ping()

    def get_config(self, user_id: str) -> CharterConfig:
        return self._read_config(self.redis, user_id)

    def _read_config(self, client: redis.Redis, user_id: str) -> CharterConfig:
        """Apply the same limits at selection, claim and heartbeat, never on disk."""
        raw = client.get(key(user_id, "config"))
        config = CharterConfig.model_validate_json(raw) if raw else CharterConfig()
        tools = self._personal_users.get(user_id)
        if tools is None:
            return config
        config.enabled = (
            bool(raw)
            and config.enabled
            and _activated(client.get(key(user_id, "personal")), tools)
        )
        for area in type(config.responsibilities).model_fields:
            if area != "automations":
                getattr(config.responsibilities, area).enabled = False
        # Keep each rule in place. The scheduler drops continuity notes and
        # scheduling history when a rule disappears from the configuration.
        for rule in config.responsibilities.automations.rules:
            if not tools.issuperset(rule.allowedTools):
                rule.enabled = False
        return config

    def get_state(self, user_id: str) -> dict:
        raw = self.redis.get(key(user_id, "state"))
        return self._decode_state(raw)

    @staticmethod
    def _decode_state(raw: str | None) -> dict:
        if raw is None:
            return empty_state()
        value = json.loads(raw)
        if not isinstance(value, dict) or value.get("version") != 2:
            raise ValueError(
                "Invalid charter state; refusing to replace persisted work"
            )
        for name, default in empty_state().items():
            if type(value.get(name)) is not type(default):
                raise ValueError("Invalid charter state shape")
        return value

    def update(
        self,
        user_id: str,
        mutate: Callable[[dict, CharterConfig], Any],
        *,
        document: tuple[str, str] | None = None,
        unless_cancelled: str | None = None,
    ) -> Any:
        """Commit work and run records together, fenced by lease AND configuration.

        The frontend edits config separately. Watching it ensures a concurrent
        pause/config change causes selection to be recomputed before dispatch.
        An expired owner cannot overwrite a successor, even after a CAS retry.
        """
        token = self._lease_tokens.get(user_id)
        if not token:
            raise WorkerLeaseLost("No worker lease")
        state_key, lease_key = key(user_id, "state"), key(user_id, "lease")
        watched = [state_key, lease_key, key(user_id, "config")]
        if unless_cancelled:
            cancel_key = key(user_id, f"cancel:{unless_cancelled}")
            watched.append(cancel_key)
        if user_id in self._personal_users:
            watched.append(key(user_id, "personal"))
        for _ in range(8):
            with self.redis.pipeline() as pipe:
                try:
                    pipe.watch(*watched)
                    if pipe.get(lease_key) != token:
                        raise WorkerLeaseLost("Worker lease expired or transferred")
                    if unless_cancelled and pipe.get(cancel_key):
                        raise ObservationError("Report cancelled before publication")
                    raw_state = pipe.get(state_key)
                    state = self._decode_state(raw_state)
                    # Keep large responses out of the state read on every poll.
                    # Retain their bytes exactly as long as the owning run.
                    previous = {
                        r["id"] for r in state["runs"] if r.get("documentDigest")
                    }
                    config = self._read_config(pipe, user_id)
                    result = mutate(state, config)
                    encoded_state = json.dumps(state, separators=(",", ":"))
                    pipe.multi()
                    if encoded_state != raw_state:
                        pipe.set(state_key, encoded_state)
                        retained = {
                            r["id"] for r in state["runs"] if r.get("documentDigest")
                        }
                        for expired in previous - retained:
                            pipe.delete(key(user_id, f"document:{expired}"))
                        if document and document[0] in retained:
                            run_id, content = document
                            pipe.set(key(user_id, f"document:{run_id}"), content)
                    # Even an idle poll must EXEC to check all watches.
                    pipe.execute()
                    return result
                except redis.WatchError:
                    continue
        raise RuntimeError("Charter state remained busy; no work was dispatched")

    def publish(self, user_id: str) -> None:
        self.redis.publish(
            f"user:{user_id}:updates",
            json.dumps(
                {
                    "type": "autonomy_status",
                    "timestamp": now_ms(),
                    "data": {"charter": True},
                }
            ),
        )

    def prepare(self, user_id: str) -> dict | None:
        timestamp = now_ms()

        def mutate(state: dict, config: CharterConfig):
            recovered = recover(state, timestamp)
            schedule(state, config, timestamp)
            return select_due(state, config, timestamp), recovered

        task, recovered = self.update(user_id, mutate)
        # A new hold can be the only result of a poll after a restart.
        # Notify once after the transaction succeeds, including on CAS retries.
        if recovered:
            with contextlib.suppress(Exception):
                self.publish(user_id)
        return task

    def claim(self, user_id: str, task_id: str) -> dict | None:
        timestamp = now_ms()

        def mutate(state: dict, config: CharterConfig):
            task = state["actions"].get(task_id)
            if (
                not task
                or task["status"] != "pending"
                or not task_enabled(config, task["kind"], task["payload"], timestamp)
                or task["dueAt"] > timestamp
            ):
                return None
            # Re-evaluate expiry at dispatch, not only at scheduler selection.
            selected = select_due(state, config, timestamp)
            if selected is None or selected["id"] != task_id:
                return None
            task.pop("recheckCalendar", None)
            task.update(status="running", updatedAt=timestamp)
            task["attempts"] += 1
            run = {
                "id": f"run_{uuid.uuid4().hex}",
                "actionId": task_id,
                "kind": task["kind"],
                "responsibility": task["responsibility"],
                "status": "running",
                "startedAt": timestamp,
                "completedAt": None,
                "outcome": None,
            }
            task["runId"] = run["id"]
            state["runs"].insert(0, run)
            return {
                "task": task,
                "run": run,
                "config": config.model_dump(),
                "state": state,
            }

        return self.update(user_id, mutate)

    def finish(
        self,
        user_id: str,
        task_id: str,
        run_id: str,
        output: CharterOutput,
        *,
        report_failure: dict | None = None,
        report_correction: str | None = None,
        document: str | None = None,
        document_rule: tuple[str, str] | None = None,
    ) -> None:
        timestamp = now_ms()

        def mutate(state: dict, config: CharterConfig):
            task = state["actions"].get(task_id)
            if not task or task.get("runId") != run_id or task["status"] != "running":
                raise WorkerLeaseLost("Execution is no longer current")
            # A validated local report becomes visible only at this commit.
            # Recheck the original rule on every WATCH retry, including edits
            # and cancellations after the authority returned its receipt.
            if document_rule is not None:
                payload = task["payload"]
                if (
                    task["kind"] != "automation"
                    or task.get("cancelledByUser")
                    or (payload.get("ruleId"), payload.get("ruleRevision"))
                    != document_rule
                    or not task_enabled(config, task["kind"], payload, now_ms())
                ):
                    raise ObservationError(
                        "Report permission changed before publication"
                    )
            finish(state, task_id, output, config, timestamp)
            if (
                report_failure
                and task["kind"] == "calendar_event"
                and task["status"] == "failed"
                and report_failure["mutationAttempted"] is False
            ):
                task["recheckCalendar"] = True
            for run in state["runs"]:
                if run["id"] == run_id:
                    if (
                        document
                        and task["kind"] == "automation"
                        and output.outcome.status in ("completed", "partial")
                    ):
                        run["documentDigest"] = hashlib.sha256(
                            document.encode()
                        ).hexdigest()
                    if report_correction:
                        run["reportCorrection"] = report_correction
                    if report_failure:
                        run["reportFailure"] = report_failure
                    run.update(
                        status=output.outcome.status,
                        completedAt=timestamp,
                        outcome=output.outcome.model_dump(),
                    )
            state["runs"] = state["runs"][: config.maxRunsStored]

        self.update(
            user_id,
            mutate,
            document=(run_id, document) if document else None,
            unless_cancelled=run_id if document_rule is not None else None,
        )

    def acquire_lease(self, user_id: str, ttl_seconds: int = 60) -> bool:
        token = uuid.uuid4().hex
        if self.redis.set(key(user_id, "lease"), token, nx=True, ex=ttl_seconds):
            self._lease_tokens[user_id] = token
            return True
        return False

    def owns_lease(self, user_id: str) -> bool:
        token = self._lease_tokens.get(user_id)
        return bool(token and self.redis.get(key(user_id, "lease")) == token)

    def refresh_lease(self, user_id: str, ttl_seconds: int = 60) -> bool:
        token = self._lease_tokens.get(user_id)
        return bool(
            token
            and self.redis.eval(
                "if redis.call('GET', KEYS[1]) == ARGV[1] then "
                "return redis.call('EXPIRE', KEYS[1], ARGV[2]) end return 0",
                1,
                key(user_id, "lease"),
                token,
                ttl_seconds,
            )
        )

    def release_lease(self, user_id: str) -> None:
        token = self._lease_tokens.pop(user_id, None)
        if token:
            self.redis.eval(
                "if redis.call('GET', KEYS[1]) == ARGV[1] then "
                "return redis.call('DEL', KEYS[1]) end return 0",
                1,
                key(user_id, "lease"),
                token,
            )

    def cancel_requested(self, user_id: str, run_id: str) -> bool:
        return bool(self.redis.get(key(user_id, f"cancel:{run_id}")))
