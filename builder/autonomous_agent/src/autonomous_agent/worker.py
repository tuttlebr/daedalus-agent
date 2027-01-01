"""Execute the user's charter with durable intent, bounded runs and concise handoffs."""

from __future__ import annotations

import contextlib
import os
import signal
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Annotated, Any

from pydantic import BaseModel, Field, TypeAdapter

from .backend_client import (
    BackendClient,
    BackendRejectedError,
    InvalidReportError,
    RunAbortedError,
    RunDiagnostics,
)
from .charter import (
    ActionOutcome,
    AutomationTools,
    CharterConfig,
    CharterOutput,
    ObservationError,
    task_enabled,
    task_settings,
)
from .connector_jobs import run_plan
from .prompt import StructuredOutputError, build_messages, parse_structured_output
from .store import RedisStore, WorkerLeaseLost, now_ms

SHUTDOWN = threading.Event()
CANCEL_POLL_SECONDS = 1.0


class PersonalUser(BaseModel, extra="forbid", strict=True):
    userId: str = Field(pattern=r"^[a-zA-Z0-9_.@-]{1,128}$")
    allowedTools: AutomationTools


def personal_users(owner: str) -> dict[str, frozenset[str]]:
    """Only operator-selected accounts get a worker. Never discover users in Redis."""
    roster = TypeAdapter(Annotated[list[PersonalUser], Field(max_length=8)])
    try:
        entries = roster.validate_json(os.getenv("AUTONOMOUS_PERSONAL_USERS", "[]"))
        result = {}
        for entry in entries:
            tools = frozenset(entry.allowedTools)
            if (
                entry.userId == owner
                or entry.userId in result
                or len(tools) != len(entry.allowedTools)
            ):
                raise ValueError
            result[entry.userId] = tools
        return result
    except ValueError:
        # Validation errors can contain the full operator configuration.
        raise ValueError("Invalid AUTONOMOUS_PERSONAL_USERS configuration") from None


def log(message: str) -> None:
    print(f"[autonomy] {message}", flush=True)


def _handle_signal(_signum: int, _frame: Any) -> None:
    SHUTDOWN.set()


def make_backend(user_id: str, config: CharterConfig) -> BackendClient:
    return BackendClient(
        base_url=os.getenv("BACKEND_BASE_URL", "http://daedalus-backend-default:8000"),
        api_path=os.getenv("BACKEND_API_PATH", "/v1/chat/completions"),
        user_id=user_id,
        request_timeout=config.maxRunSeconds,
    )


def report_failure_note(kind: str, error: InvalidReportError) -> str:
    label = {
        "cluster_maintenance": "system health check",
        "calendar_discovery": "calendar check",
        "calendar_event": "calendar update",
        "sports_discovery": "schedule check",
        "game_lighting": "lighting change",
        "evolution": "review",
    }.get(kind, "automation")
    detail = (
        "The summary did not meet the format requirements"
        if error.reason == "summary_format"
        else "The result did not pass validation"
    )
    if error.mutation_attempted:
        return (
            f"{detail} after the {label} attempted a change. "
            "Check the affected service to see what changed before running it again."
        )
    step = {
        "calendar_event": "Check the calendar for the event before adding it yourself.",
        "game_lighting": "Check the lights and apply the scene manually if needed.",
        "automation": "Check the next scheduled result.",
    }.get(kind, "Use Check now to get a fresh result.")
    return f"{detail} for the {label}. No changes were attempted. {step}"


class DispatchCancelled(Exception):
    """The worker stopped before sending any request."""


def run_once(
    *,
    store: RedisStore,
    user_id: str,
    task_id: str,
    lease_ttl: int = 60,
    backend: BackendClient | None = None,
) -> dict | None:
    claim = store.claim(user_id, task_id)
    if claim is None:
        return None
    task, run = claim["task"], claim["run"]
    config = CharterConfig.model_validate(claim["config"])
    abort = threading.Event()
    stopped = threading.Event()

    def heartbeat() -> None:
        refresh_at = time.monotonic()
        while not stopped.wait(CANCEL_POLL_SECONDS):
            try:
                if (
                    SHUTDOWN.is_set()
                    or store.cancel_requested(user_id, run["id"])
                    or not task_enabled(
                        store.get_config(user_id),
                        task["kind"],
                        task["payload"],
                        now_ms(),
                    )
                ):
                    abort.set()
                    return
                if time.monotonic() >= refresh_at:
                    if not store.refresh_lease(user_id, ttl_seconds=lease_ttl):
                        abort.set()
                        return
                    refresh_at = time.monotonic() + max(1, lease_ttl // 3)
            except Exception:
                abort.set()
                return

    thread = threading.Thread(target=heartbeat, name="charter-heartbeat", daemon=True)
    thread.start()
    failure = None
    diagnostics = RunDiagnostics()
    try:
        directory = os.getenv("DAEDALUS_JOB_AUTHORITY_DIR")
        if directory is not None:
            output = run_plan(
                directory,
                user_id,
                task_id,
                claim,
                store,
                lambda: abort.is_set() or SHUTDOWN.is_set(),
                diagnostics,
            )
        else:
            messages = build_messages(
                config=config, task=task, state=claim["state"], timestamp=now_ms()
            )
            client = backend or make_backend(user_id, config)
            # A user can pause, revoke or edit the rule while we prepare its prompt.
            if (
                abort.is_set()
                or SHUTDOWN.is_set()
                or not store.owns_lease(user_id)
                or store.cancel_requested(user_id, run["id"])
                or not task_enabled(
                    store.get_config(user_id), task["kind"], task["payload"], now_ms()
                )
            ):
                raise DispatchCancelled
            custom = task["kind"] == "automation"
            tools = (
                task_settings(config, task["kind"], task["payload"]).allowedTools
                if custom
                else []
            )
            response = client.call(
                messages,
                execution_id=run["id"],
                abort=abort,
                diagnostics=diagnostics,
                charter_task={
                    "id": task_id,
                    "kind": task["kind"],
                    "max_tool_calls": config.maxToolCalls,
                    **({"allowed_tools": tools} if custom else {}),
                },
                **(
                    {"browser_revision": task["payload"]["ruleRevision"]}
                    if "browser_tool" in tools
                    else {}
                ),
            )
            if abort.is_set() or store.cancel_requested(user_id, run["id"]):
                raise RunAbortedError("Execution stopped before result commit")
            output = parse_structured_output(response)
    except DispatchCancelled:
        output = CharterOutput(
            outcome=ActionOutcome(
                status="failed",
                mutationAttempted=False,
                summary="This check stopped before it started. Review the schedule before running it again.",
            )
        )
    except InvalidReportError as exc:
        failure = {
            "reason": exc.reason,
            "submissions": exc.submissions,
            "backendRunId": run["id"],
            "mutationAttempted": exc.mutation_attempted,
        }
        log(
            f"final report rejected: kind={task['kind']} mutation_attempted={exc.mutation_attempted} "
            f"reason={exc.reason} submissions={exc.submissions} backend_run={run['id']}"
        )
        output = CharterOutput(
            outcome=ActionOutcome(
                status="uncertain" if exc.mutation_attempted else "failed",
                mutationAttempted=exc.mutation_attempted,
                summary=report_failure_note(task["kind"], exc),
            )
        )
    except BackendRejectedError as exc:
        # The internal API returned a pre-stream admission refusal, so no tool
        # was dispatched. This can happen while the prior backend drains during
        # a rolling deployment. Retry with the normal bounded deferred backoff.
        log(f"run deferred: kind={task['kind']} http_status={exc.status_code}")
        output = CharterOutput(
            outcome=ActionOutcome(
                status="deferred",
                mutationAttempted=False,
                summary=f"Backend did not accept the request (HTTP {exc.status_code}); retry after the configured backoff.",
            )
        )
    except Exception as exc:
        # The model/transport may have changed remote state before failure.
        # Never use arbitrary exception text (which can contain credentials or
        # model text) or automatically retry an unverified mutation.
        log(f"run interrupted: kind={task['kind']} error_class={type(exc).__name__}")
        if isinstance(exc, StructuredOutputError):
            log(f"validation failed: {exc}")
        output = CharterOutput(
            outcome=ActionOutcome(
                status="uncertain",
                mutationAttempted=True,
                summary="Execution stopped without a verified result. Reconcile remote state before another action.",
            )
        )
    finally:
        stopped.set()
        thread.join(timeout=2)
    try:
        publication = {}
        if diagnostics.document:
            publication["document"] = diagnostics.document
            if directory is not None:
                payload = task["payload"]
                publication["document_rule"] = (
                    payload["ruleId"],
                    payload["ruleRevision"],
                )
        store.finish(
            user_id,
            task_id,
            run["id"],
            output,
            report_failure=failure,
            **publication,
            report_correction=diagnostics.report_correction,
        )
    except ObservationError as exc:
        # The rejected transaction may have staged changes. Start from the
        # watched state again and close only this attempt, without redispatch.
        attempted = output.outcome.mutationAttempted
        uncertain = attempted or output.outcome.status == "uncertain"
        log(f"observations rejected: kind={task['kind']} reason={exc}")
        output = CharterOutput(
            outcome=ActionOutcome(
                status="uncertain" if uncertain else "failed",
                mutationAttempted=attempted,
                summary=(
                    "The run could not save its findings. Check the affected service for changes before running it again."
                    if uncertain
                    else "The run could not save its findings. No new actions were scheduled."
                ),
            )
        )
        store.finish(
            user_id,
            task_id,
            run["id"],
            output,
            report_correction=diagnostics.report_correction,
        )
    # The backend can finish successfully even when the saved work is partial.
    # Emit only the durable status, after any rejected transaction is resolved.
    log(
        f"run_committed kind={task['kind']} status={output.outcome.status} "
        f"mutation_attempted={output.outcome.mutationAttempted} backend_run={run['id']}"
    )
    return output.model_dump()


def _serve(
    store: RedisStore, user_id: str, poll: int, lease_ttl: int, once: bool = False
) -> None:
    """One serial queue and independent failure backoff per account."""
    errors = 0
    while not SHUTDOWN.is_set():
        acquired = False
        had_work = False
        try:
            acquired = store.acquire_lease(user_id, ttl_seconds=lease_ttl)
            if acquired:
                task = store.prepare(user_id)
                if task:
                    had_work = True
                    run_once(
                        store=store,
                        user_id=user_id,
                        task_id=task["id"],
                        lease_ttl=lease_ttl,
                    )
                    # Notification failure must not roll back or replay a result.
                    with contextlib.suppress(Exception):
                        store.publish(user_id)
                    if once:
                        return
                errors = 0
        except WorkerLeaseLost:
            log("worker lease lost; successor will reconcile unfinished work")
        except Exception as exc:
            errors += 1
            log(f"worker error: {type(exc).__name__}")
        finally:
            if acquired:
                with contextlib.suppress(Exception):
                    store.release_lease(user_id)
        if errors or not had_work:
            SHUTDOWN.wait(min(60, poll * 2 ** min(errors, 6)))


def main() -> int:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    owner = os.getenv("AUTONOMOUS_USER_ID", "").strip()
    if not owner:
        raise ValueError("AUTONOMOUS_USER_ID must identify the connected user")
    poll = int(os.getenv("AUTONOMY_WORKER_POLL_INTERVAL", "10"))
    lease_ttl = int(os.getenv("AUTONOMY_WORKER_LEASE_TTL", "60"))
    if poll < 1 or lease_ttl < 6:
        raise ValueError(
            "Worker poll must be positive and lease must be at least six seconds"
        )
    users = personal_users(owner)
    once = os.getenv("AUTONOMY_RUN_ONCE", "false").lower() == "true"
    if users and once:
        raise ValueError("AUTONOMY_RUN_ONCE requires a single account")
    store = RedisStore(personal_users=users)
    store.ping()
    if not users:
        _serve(store, owner, poll, lease_ttl, once)
        return 0
    # An in-flight model call must not make another account miss its window.
    with ThreadPoolExecutor(max_workers=len(users) + 1) as pool:
        try:
            loops = [
                pool.submit(_serve, store, user_id, poll, lease_ttl)
                for user_id in (owner, *users)
            ]
            for loop in as_completed(loops):
                loop.result()
        finally:
            SHUTDOWN.set()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
