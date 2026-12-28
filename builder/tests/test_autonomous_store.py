"""Charter persistence and real worker behavior against disposable Redis."""

import hashlib
import json
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from functools import partial

import httpx
import pytest
from autonomous_agent import worker
from autonomous_agent.backend_client import BackendRejectedError, InvalidReportError
from autonomous_agent.charter import AutomationRule, CharterConfig, CharterOutput
from autonomous_agent.scheduling import action
from autonomous_agent.store import RedisStore, WorkerLeaseLost, key, now_ms
from autonomous_agent.worker import run_once

pytestmark = pytest.mark.integration


@pytest.fixture
def store_user():
    store = RedisStore(os.environ["REDIS_URL"])
    user = f"charter-itest-{uuid.uuid4().hex}"
    assert store.acquire_lease(user)
    try:
        yield store, user
    finally:
        for item in store.redis.scan_iter(match=f"autonomy:{user}:*"):
            store.redis.delete(item)
        store.redis.close()


def seed(store, user, kind="cluster_maintenance"):
    item = action(kind, "test", now_ms())
    store.update(
        user, lambda state, _config: state["actions"].update({item["id"]: item})
    )
    return item


def completed():
    return CharterOutput.model_validate(
        {
            "outcome": {
                "status": "completed",
                "summary": "Application recovered.",
                "evidence": [
                    {"description": "Application API and workload checks passed."}
                ],
            }
        }
    )


def test_charter_ignores_retired_configuration_and_pending_research(store_user):
    store, user = store_user
    store.redis.set(
        f"autonomy:{user}:config",
        json.dumps({"enabled": False, "mode": "research_feed"}),
    )
    store.redis.lpush(
        f"autonomy:{user}:queue", json.dumps({"prompt": "PRIVATE_RETIRED_TASK"})
    )
    assert store.get_config(user).enabled
    task = store.prepare(user)
    assert task["kind"] in {
        "calendar_discovery",
        "sports_discovery",
        "cluster_maintenance",
        "evolution",
    }
    assert "PRIVATE_RETIRED_TASK" not in json.dumps(store.get_state(user))


def test_idle_poll_preserves_state_key_and_writes_recovery_without_due_work(store_user):
    store, user = store_user
    state_key = key(user, "state")
    store.redis.set(key(user, "config"), CharterConfig(enabled=False).model_dump_json())
    assert store.prepare(user) is None
    assert store.redis.exists(state_key)
    # A frontend transaction watching the state should survive an idle poll.
    with store.redis.pipeline() as observer:
        observer.watch(state_key)
        assert store.prepare(user) is None
        observer.multi()
        observer.ping()
        assert observer.execute() == [True]

    retired = action("daily_summary", "legacy", now_ms())
    store.update(
        user, lambda state, _: state["actions"].update({retired["id"]: retired})
    )
    assert store.prepare(user) is None
    assert store.get_state(user)["actions"][retired["id"]]["status"] == "cancelled"


def test_read_only_selection_rechecks_config_and_lease_before_returning(store_user):
    store, user = store_user
    seed(store, user)
    seen = []

    def pause(state, config):
        seen.append(config.enabled)
        if config.enabled:
            store.redis.set(
                key(user, "config"), CharterConfig(enabled=False).model_dump_json()
            )
        return config.enabled

    assert store.update(user, pause) is False
    assert seen == [True, False]

    def transfer(state, config):
        store.redis.set(key(user, "lease"), "successor")

    with pytest.raises(WorkerLeaseLost):
        store.update(user, transfer)


def test_lost_lease_cannot_claim_or_persist_over_successor(store_user):
    store, user = store_user
    item = seed(store, user)
    claimed = store.claim(user, item["id"])
    store.redis.delete(key(user, "lease"))
    successor = RedisStore(os.environ["REDIS_URL"])
    try:
        assert successor.acquire_lease(user)
        successor.prepare(user)
        before = successor.get_state(user)
        with pytest.raises(WorkerLeaseLost):
            store.finish(user, item["id"], claimed["run"]["id"], completed())
        assert successor.get_state(user) == before
        assert before["actions"][item["id"]]["status"] == "uncertain"
        assert before["runs"][0]["status"] == "uncertain"
    finally:
        successor.redis.close()


def test_configuration_change_during_claim_is_rechecked_in_transaction(
    store_user, monkeypatch
):
    store, user = store_user
    item = seed(store, user)
    import autonomous_agent.store as module

    original = module.select_due
    calls = []

    def pause_during_selection(state, config, timestamp):
        selected = original(state, config, timestamp)
        if not calls:
            calls.append(True)
            paused = CharterConfig(enabled=False)
            store.redis.set(key(user, "config"), paused.model_dump_json())
        return selected

    monkeypatch.setattr(module, "select_due", pause_during_selection)
    assert store.claim(user, item["id"]) is None
    assert store.get_state(user)["actions"][item["id"]]["status"] == "pending"


def test_concurrent_claims_dispatch_exactly_once(store_user):
    store, user = store_user
    item = seed(store, user)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: store.claim(user, item["id"]), range(4)))
    assert sum(result is not None for result in results) == 1
    assert len(store.get_state(user)["runs"]) == 1


def test_worker_persists_verified_outcome_without_per_run_feed(store_user):
    store, user = store_user
    item = seed(store, user)

    class Backend:
        def call(self, messages, **kwargs):
            assert store.get_state(user)["actions"][item["id"]]["status"] == "running"
            assert kwargs["charter_task"]["kind"] == "cluster_maintenance"
            assert "Do not delete persistent data" in messages[0]["content"]
            return completed().model_dump_json()

    result = run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    assert result["outcome"]["status"] == "completed"
    state = store.get_state(user)
    assert state["actions"][item["id"]]["status"] == "completed"
    assert not state["summaries"]
    assert not store.redis.exists(f"autonomy:{user}:feed")
    assert (
        run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
        is None
    )


def test_lost_lease_never_logs_a_committed_result(store_user, capsys):
    store, user = store_user
    item = seed(store, user)

    class Backend:
        def call(self, *_args, **_kwargs):
            store.release_lease(user)
            return completed().model_dump_json()

    with pytest.raises(WorkerLeaseLost):
        run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    assert "run_committed" not in capsys.readouterr().out


def test_worker_retries_admission_refusal_without_replaying_uncertain_effects(
    store_user,
):
    store, user = store_user
    item = seed(store, user)

    class Backend:
        def call(self, *_args, **_kwargs):
            raise BackendRejectedError(400)

    run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    saved = store.get_state(user)["actions"][item["id"]]
    assert saved["status"] == "pending"
    assert saved["dueAt"] > saved["updatedAt"]
    assert saved["outcome"]["status"] == "deferred"
    assert saved["outcome"]["mutationAttempted"] is False


def test_worker_cancel_aborts_stream_and_records_uncertain_effects(store_user):
    store, user = store_user
    item = seed(store, user)
    started = threading.Event()

    class Backend:
        def call(self, _messages, *, execution_id, abort, **_kwargs):
            started.set()
            store.redis.set(key(user, f"cancel:{execution_id}"), "1")
            assert abort.wait(3), "Stop must reach the open backend request"
            return completed().model_dump_json()

    run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    assert started.is_set()
    assert store.get_state(user)["actions"][item["id"]]["status"] == "uncertain"


@pytest.mark.parametrize(
    ("attempted", "status"), [(False, "failed"), (True, "uncertain")]
)
def test_worker_saves_report_failure_and_never_replays_action(
    store_user, attempted, status
):
    store, user = store_user
    item = seed(store, user)

    class Backend:
        def call(self, *_args, **_kwargs):
            raise InvalidReportError(attempted)

    run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    state = store.get_state(user)
    saved = state["actions"][item["id"]]
    assert saved["status"] == status
    assert saved["outcome"] == state["runs"][0]["outcome"]
    assert saved["outcome"]["mutationAttempted"] is attempted
    assert "did not pass validation" in saved["outcome"]["summary"]
    assert state["runs"][0]["reportFailure"]["mutationAttempted"] is attempted
    assert "reportFailure" not in saved
    assert store.claim(user, item["id"]) is None


@pytest.mark.parametrize(
    ("attempted", "status"), [(False, "failed"), (True, "uncertain")]
)
def test_rejected_commit_closes_only_this_attempt_without_replay(
    store_user, attempted, status, capsys
):
    store, user = store_user
    item = seed(store, user)
    calls = []

    class Backend:
        def call(self, *_args, **_kwargs):
            calls.append(True)
            report = completed().model_dump()
            report["outcome"]["mutationAttempted"] = attempted
            report["games"] = [
                {
                    "sourceKey": "private",
                    "opponent": "Fixture",
                    "sport": "football",
                    "sourceUrl": "https://example.org/game",
                    "status": "scheduled",
                    "start": "2099-11-09T12:00:00-05:00",
                }
            ]
            return json.dumps(report)

    result = run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    state = store.get_state(user)
    assert calls == [True]
    assert list(state["actions"]) == [item["id"]]
    assert "private" not in json.dumps(state)
    assert (
        state["actions"][item["id"]]["status"] == state["runs"][0]["status"] == status
    )
    assert state["runs"][0]["completedAt"]
    assert result["outcome"] == state["runs"][0]["outcome"]
    logged = capsys.readouterr().out
    assert logged.count("run_committed") == 1
    assert f"run_committed kind=cluster_maintenance status={status} " in logged
    assert result["outcome"]["mutationAttempted"] is attempted
    assert store.claim(user, item["id"]) is None


def test_queue_shrink_during_discovery_preserves_pending_calendar_work(store_user):
    store, user = store_user
    discovery = seed(store, user, "calendar_discovery")
    event = {
        "sourceKey": "existing",
        "sourceUrl": "https://example.org/event",
        "title": "Meeting",
        "applicability": "Local",
        "allDay": True,
        "start": "2099-11-09",
        "end": "2099-11-10",
    }
    timestamp = now_ms()
    queued = [
        action(
            "calendar_event",
            str(i),
            timestamp,
            due_at=timestamp + 60000,
            payload={**event, "sourceKey": str(i)},
        )
        for i in range(7)
    ]
    pending = {item["id"]: item for item in queued}
    store.update(user, lambda state, _config: state["actions"].update(pending))

    class Backend:
        def call(self, *_args, **_kwargs):
            # Only six event slots remain. The new revision would supersede
            # the first pending action before the scheduler checks capacity.
            store.redis.set(
                key(user, "config"),
                CharterConfig(maxPendingActions=10).model_dump_json(),
            )
            report = completed().model_dump()
            report["calendarEvents"] = [{**event, "sourceKey": "0", "title": "Moved"}]
            report["notes"] = "Uncommitted revision"
            return json.dumps(report)

    result = run_once(
        store=store, user_id=user, task_id=discovery["id"], backend=Backend()
    )
    state = store.get_state(user)
    assert result["outcome"]["status"] == "failed"
    assert state["runs"][0]["status"] == "failed"
    assert state["actions"].pop(discovery["id"])["status"] == "failed"
    assert state["actions"] == pending
    assert not state["notes"]


def test_invalid_output_never_leaks_model_text_or_publishes_success(store_user):
    store, user = store_user
    item = seed(store, user)

    class Backend:
        def call(self, *_args, **_kwargs):
            return "PRIVATE MODEL PLANNING"

    run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    state = store.get_state(user)
    assert "PRIVATE MODEL" not in json.dumps(state)
    assert state["actions"][item["id"]]["status"] == "uncertain"


def test_corrupt_state_is_not_silently_replaced(store_user):
    store, user = store_user
    raw = '{"version": 1, "important": "retain this"}'
    store.redis.set(key(user, "state"), raw)
    with pytest.raises(ValueError):
        store.prepare(user)
    assert store.redis.get(key(user, "state")) == raw


def test_claim_rechecks_rule_window_after_selection(store_user, monkeypatch):
    from datetime import datetime

    store, user = store_user
    config = CharterConfig.model_validate(
        {
            "responsibilities": {
                "lighting": {
                    "rules": [
                        {
                            "id": "steelers",
                            "title": "Steelers kickoff",
                            "weekdays": [6],
                            "months": [11],
                        }
                    ]
                }
            }
        }
    )
    store.redis.set(key(user, "config"), config.model_dump_json())
    sunday = int(datetime.fromisoformat("2026-11-08T23:59:59-05:00").timestamp() * 1000)
    item = action(
        "sports_discovery", "steelers", sunday, payload={"ruleId": "steelers"}
    )
    store.update(user, lambda state, _: state["actions"].update({item["id"]: item}))
    monkeypatch.setattr("autonomous_agent.store.now_ms", lambda: sunday + 2000)
    assert store.claim(user, item["id"]) is None
    monkeypatch.setattr("autonomous_agent.store.now_ms", lambda: sunday)
    assert store.claim(user, item["id"]) is not None


def test_retired_briefing_cannot_dispatch_or_publish(store_user):
    store, user = store_user
    item = action("daily_summary", "old", now_ms(), payload={"date": "2026-11-09"})
    store.update(
        user, lambda state, _config: state["actions"].update({item["id"]: item})
    )
    assert run_once(store=store, user_id=user, task_id=item["id"]) is None
    store.prepare(user)
    state = store.get_state(user)
    assert state["actions"][item["id"]]["status"] == "cancelled"
    assert state["summaries"] == []


@pytest.mark.parametrize("status", ["completed", "partial"])
def test_custom_automation_claim_forwards_only_its_saved_tools(
    store_user, status, capsys
):
    store, user = store_user
    config = CharterConfig()
    for name in ("calendar", "lighting", "cluster", "evolution"):
        getattr(config.responsibilities, name).enabled = False
    config.responsibilities.automations.rules = [
        AutomationRule(
            id="weather",
            title="Weather check",
            instructions="Summarize the weather.",
            allowedTools=["nws_weather_tool"],
        )
    ]
    store.redis.set(key(user, "config"), config.model_dump_json())
    item = store.prepare(user)
    assert item["kind"] == "automation"
    calls = []

    class Backend:
        def call(self, messages, *, charter_task, **_kwargs):
            calls.append(charter_task)
            assert (
                json.loads(messages[1]["content"])["settings"]["instructions"]
                == "Summarize the weather."
            )
            report = completed()
            report.outcome.status = status
            return report.model_dump_json()

    run_once(store=store, user_id=user, task_id=item["id"], backend=Backend())
    assert calls == [
        {
            "id": item["id"],
            "kind": "automation",
            "max_tool_calls": 40,
            "allowed_tools": ["nws_weather_tool"],
        }
    ]
    state = store.get_state(user)
    assert state["actions"][item["id"]]["status"] == status
    assert capsys.readouterr().out == (
        f"[autonomy] run_committed kind=automation status={status} "
        f"mutation_attempted=False backend_run={state['runs'][0]['id']}\n"
    )
    assert store.prepare(user) is None


@pytest.mark.parametrize("accepted", [True, False])
def test_automation_document_follows_the_valid_report_and_run_retention(
    store_user, monkeypatch, accepted
):
    store, user = store_user
    config = CharterConfig()
    for name in ("calendar", "lighting", "cluster", "evolution"):
        getattr(config.responsibilities, name).enabled = False
    config.responsibilities.automations.rules = [
        AutomationRule(
            id="edition",
            title="Edition",
            instructions="Prepare an HTML briefing.",
            allowedTools=["briefing_renderer_tool", "browser_tool"],
        )
    ]
    store.redis.set(key(user, "config"), config.model_dump_json())
    task = store.prepare(user)
    page = "```html\n<html>" + "☀" * 24000 + "</html>\n```"
    received = []

    def respond(request):
        received.append(request.headers.get("x-daedalus-browser-rule"))
        report = completed().model_dump_json() if accepted else "invalid"
        events = [
            ("autonomy_document", {"content": page}),
            (
                "message",
                {
                    "choices": [
                        {"delta": {"content": report}, "daedalus_terminal": True}
                    ]
                },
            ),
        ]
        return httpx.Response(
            200,
            text="".join(
                f"event: {event}\ndata: {json.dumps(data)}\n\n"
                for event, data in events
            ),
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        partial(httpx.AsyncClient, transport=httpx.MockTransport(respond)),
    )
    run_once(store=store, user_id=user, task_id=task["id"])
    assert received == [task["payload"]["ruleRevision"]]
    state = store.get_state(user)
    run = state["runs"][0]
    document_key = key(user, "document:" + run["id"])
    assert "☀" not in json.dumps(state, ensure_ascii=False)
    if accepted:
        assert store.redis.get(document_key) == page
        assert run["documentDigest"] == hashlib.sha256(page.encode()).hexdigest()
        assert run["outcome"]["summary"] == completed().outcome.summary
        store.update(user, lambda state, _: state["runs"].clear())
    else:
        assert "documentDigest" not in run
    assert store.redis.get(document_key) is None


def personal_config():
    config = CharterConfig()
    config.responsibilities.automations.rules = [
        AutomationRule(
            id="weather",
            title="Weather check",
            instructions="Check tomorrow's forecast.",
            allowedTools=["nws_weather_tool"],
        ),
        AutomationRule(
            id="other",
            title="Out of scope",
            instructions="Check a second service.",
            allowedTools=["nws_weather_tool", "other_service__list"],
        ),
    ]
    return config


@pytest.fixture
def personal_store():
    user = f"personal-{uuid.uuid4().hex}"
    store = RedisStore(
        os.environ["REDIS_URL"],
        personal_users={user: frozenset({"nws_weather_tool", "get_memory"})},
    )
    assert store.acquire_lease(user)
    try:
        store.redis.set(key(user, "config"), personal_config().model_dump_json())
        store.redis.set(key(user, "personal"), '["get_memory","nws_weather_tool"]')
        yield store, user
    finally:
        for item in store.redis.scan_iter(match=f"autonomy:{user}:*"):
            store.redis.delete(item)
        store.redis.close()


def test_personal_user_needs_exact_activation_and_keeps_saved_data(personal_store):
    store, user = personal_store
    raw_config = store.redis.get(key(user, "config"))
    # A manually queued built-in is also subject to the operator boundary.
    builtin = seed(store, user)
    state = store.get_state(user)
    state["notes"]["automations:other"] = "Continuity"
    hold = action("automation", "prior", now_ms(), payload={"ruleId": "other"})
    hold.update(status="uncertain", runId="held")
    state["actions"][hold["id"]] = hold
    store.redis.set(key(user, "state"), json.dumps(state))
    store.redis.delete(key(user, "personal"))
    assert store.prepare(user) is None
    for raw in (
        "{",
        "null",
        "{}",
        "[{}]",
        '["get_memory"]',
        '["get_memory","nws_weather_tool","extra"]',
        '["get_memory","nws_weather_tool","get_memory"]',
    ):
        store.redis.set(key(user, "personal"), raw)
        assert store.prepare(user) is None
        assert not store.get_config(user).enabled
    store.redis.set(key(user, "personal"), '["nws_weather_tool","get_memory"]')
    store.redis.delete(key(user, "config"))
    assert store.prepare(user) is None
    store.redis.set(key(user, "config"), raw_config)
    assert store.get_config(user).enabled
    assert not store.get_config(user).responsibilities.automations.rules[1].enabled
    task = store.prepare(user)
    assert task["payload"]["ruleId"] == "weather"
    assert store.claim(user, builtin["id"]) is None
    assert store.redis.get(key(user, "config")) == raw_config
    saved = store.get_state(user)
    assert saved["notes"] == state["notes"]
    assert saved["actions"][hold["id"]] == hold
    assert len(saved["actions"]) == 3
    config = personal_config()
    config.enabled = False
    store.redis.set(key(user, "config"), config.model_dump_json())
    assert store.claim(user, task["id"]) is None


def test_personal_revocation_racing_claim_is_rechecked(personal_store, monkeypatch):
    import autonomous_agent.store as module

    store, user = personal_store
    task = store.prepare(user)
    original = module.select_due

    def revoke(*args):
        selected = original(*args)
        store.redis.delete(key(user, "personal"))
        return selected

    monkeypatch.setattr(module, "select_due", revoke)
    assert store.claim(user, task["id"]) is None
    assert not store.get_state(user)["runs"]


def test_personal_revocation_during_preparation_never_dispatches(
    personal_store, monkeypatch
):
    import autonomous_agent.worker as worker

    store, user = personal_store
    task = store.prepare(user)
    build = worker.build_messages

    def revoke(**kwargs):
        messages = build(**kwargs)
        store.redis.delete(key(user, "personal"))
        return messages

    class Backend:
        def call(self, *_args, **_kwargs):
            pytest.fail("Revoked before dispatch")

    monkeypatch.setattr(worker, "build_messages", revoke)
    result = run_once(store=store, user_id=user, task_id=task["id"], backend=Backend())
    assert result["outcome"]["status"] == "failed"
    assert result["outcome"]["mutationAttempted"] is False


def test_recovery_publishes_once_after_commit_without_new_work(
    personal_store, monkeypatch
):
    store, user = personal_store
    task = store.prepare(user)
    assert store.claim(user, task["id"])
    seen = []

    def notify(account):
        seen.append(
            (account, store.get_state(account)["actions"][task["id"]]["status"])
        )

    monkeypatch.setattr(store, "publish", notify)
    assert store.prepare(user) is None
    assert store.prepare(user) is None
    assert seen == [(user, "uncertain")]


def test_personal_revocation_stops_work_without_replay(personal_store):
    store, user = personal_store
    task = store.prepare(user)
    cancelled = []

    class Backend:
        def call(self, _messages, *, abort, **_kwargs):
            store.redis.delete(key(user, "personal"))
            cancelled.append(abort.wait(3))
            return completed().model_dump_json()

    run_once(store=store, user_id=user, task_id=task["id"], backend=Backend())
    assert cancelled == [True]
    assert store.get_state(user)["actions"][task["id"]]["status"] == "uncertain"
    store.redis.set(key(user, "personal"), '["nws_weather_tool","get_memory"]')
    assert store.prepare(user) is None


def test_daemon_runs_personal_automation_while_owner_is_busy(store_user, monkeypatch):
    store, owner = store_user
    store.release_lease(owner)
    guest = f"personal-{uuid.uuid4().hex}"
    store.redis.set(key(guest, "config"), personal_config().model_dump_json())
    allow = ["nws_weather_tool", "get_memory"]
    store.redis.set(key(guest, "personal"), json.dumps(allow))
    monkeypatch.setenv("AUTONOMOUS_USER_ID", owner)
    monkeypatch.setenv(
        "AUTONOMOUS_PERSONAL_USERS",
        json.dumps([{"userId": guest, "allowedTools": allow}]),
    )
    monkeypatch.setenv("DAEDALUS_INTERNAL_API_TOKEN", "fixture")
    monkeypatch.setenv("BACKEND_BASE_URL", "https://backend.invalid")
    monkeypatch.setenv("AUTONOMY_RUN_ONCE", "false")
    stop = threading.Event()
    busy = threading.Event()
    guest_done = threading.Event()
    calls = {}
    monkeypatch.setattr(worker, "SHUTDOWN", stop)
    monkeypatch.setattr(worker.signal, "signal", lambda *_: None)

    def respond(request):
        user = request.headers["x-user-id"]
        assert request.headers["x-daedalus-execution-scope"] == "autonomy"
        assert request.headers["x-daedalus-internal-token"] == "fixture"
        charter_task = json.loads(request.content)["autonomy_task"]
        if user == owner:
            calls[user] = charter_task
            busy.set()
            guest_done.wait(2)
            busy.clear()
            stop.set()
        elif busy.wait(2):
            calls[user] = charter_task
            guest_done.set()
        report = completed()
        report.outcome.summary = f"Result for {user}."
        choice = {
            "delta": {"content": report.model_dump_json()},
            "daedalus_terminal": True,
        }
        return httpx.Response(
            200, text="data: " + json.dumps({"choices": [choice]}) + "\n\n"
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        partial(httpx.AsyncClient, transport=httpx.MockTransport(respond)),
    )
    deadline = threading.Timer(5, stop.set)
    deadline.start()
    try:
        assert worker.main() == 0
        assert calls.keys() == {owner, guest}
        assert calls[owner]["kind"] == "sports_discovery"
        assert calls[guest]["kind"] == "automation"
        assert calls[guest]["allowed_tools"] == ["nws_weather_tool"]
        for user in (owner, guest):
            state = store.get_state(user)
            assert len(state["runs"]) == 1
            assert state["runs"][0]["actionId"] == calls[user]["id"]
            assert state["runs"][0]["status"] == "completed"
            assert state["runs"][0]["outcome"]["summary"] == f"Result for {user}."
            assert not store.redis.exists(key(user, "lease"))
        assert len(store.get_state(guest)["actions"]) == 1
    finally:
        deadline.cancel()
        for item in store.redis.scan_iter(match=f"autonomy:{guest}:*"):
            store.redis.delete(item)


def test_scheduler_learns_only_from_current_account_even_with_identical_ids(store_user):
    store, first = store_user
    second = f"charter-other-{uuid.uuid4().hex}"
    assert store.acquire_lease(second)
    previous = action("cluster_maintenance", "same-action", now_ms() - 1)
    previous.update(
        status="completed", runId="same-run", outcome=completed().outcome.model_dump()
    )

    def record(state, _config, *, comment):
        state["actions"][previous["id"]] = previous
        state["runs"].append(
            {
                "id": "same-run",
                "actionId": previous["id"],
                "kind": previous["kind"],
                "responsibility": "cluster",
                "status": "completed",
                "completedAt": previous["updatedAt"],
                "outcome": previous["outcome"],
                "feedback": {"rating": "needs_work", "comment": comment},
            }
        )

    class Backend:
        def __init__(self):
            self.received = []

        def call(self, messages, **_kwargs):
            self.received.append(
                json.loads(messages[1]["content"])["runHistory"]["feedback"]
            )
            return completed().model_dump_json()

    try:
        backend = Backend()
        for user, note in [(first, "Check the API."), (second, "Check the dashboard.")]:
            store.update(user, partial(record, comment=note))
            item = seed(store, user)
            run_once(store=store, user_id=user, task_id=item["id"], backend=backend)
            assert [entry["comment"] for entry in backend.received[-1]] == [note]
        assert len(backend.received) == 2
    finally:
        store.release_lease(second)
        for item in store.redis.scan_iter(match=f"autonomy:{second}:*"):
            store.redis.delete(item)
