"""The charter loop retries infrastructure failures without logging private data."""

import json
import threading
from unittest.mock import Mock

import pytest
from autonomous_agent import worker


@pytest.mark.parametrize("first", [False, ConnectionError("PRIVATE_ERROR")])
def test_loop_recovers_transient_lease_failure(monkeypatch, capsys, first):
    store = Mock()
    store.acquire_lease.side_effect = [first, True]
    stop = threading.Event()
    monkeypatch.setattr(stop, "wait", Mock(return_value=False))
    monkeypatch.setattr(worker, "SHUTDOWN", stop)
    monkeypatch.setattr(worker, "RedisStore", Mock(return_value=store))
    monkeypatch.setattr(worker.signal, "signal", Mock())
    monkeypatch.setenv("AUTONOMOUS_USER_ID", "user")
    monkeypatch.delenv("AUTONOMOUS_PERSONAL_USERS", raising=False)

    def prepare(_user):
        stop.set()
        return None

    store.prepare.side_effect = prepare
    assert worker.main() == 0
    assert store.acquire_lease.call_count == 2
    store.release_lease.assert_called_once_with("user")
    assert "PRIVATE" not in capsys.readouterr().out


def test_worker_requires_connected_identity_before_accessing_redis(monkeypatch):
    monkeypatch.delenv("AUTONOMOUS_USER_ID", raising=False)
    factory = Mock()
    monkeypatch.setattr(worker, "RedisStore", factory)
    monkeypatch.setattr(worker.signal, "signal", Mock())
    with pytest.raises(ValueError, match="connected user"):
        worker.main()
    factory.assert_not_called()


def personal(name="guest", tools=None):
    return {"userId": name, "allowedTools": ["weather"] if tools is None else tools}


@pytest.mark.parametrize(
    "raw",
    [
        "{",
        "null",
        json.dumps(personal()),
        json.dumps([personal("owner")]),
        json.dumps([personal(), personal()]),
        json.dumps([personal(f"user{i}") for i in range(9)]),
        json.dumps([personal("a" * 129)]),
        json.dumps([personal("guest:other")]),
        json.dumps([personal(" guest")]),
        json.dumps([personal(tools=[])]),
        json.dumps([personal(tools=["weather", "weather"])]),
        json.dumps([personal(tools=[" weather"])]),
        json.dumps([personal(tools=["*"])]),
        json.dumps([personal(tools=["x" * 201])]),
        json.dumps([personal(tools=[str(i) for i in range(101)])]),
        json.dumps([{**personal(), "other": "PRIVATE"}]),
    ],
)
def test_worker_rejects_invalid_personal_users_before_redis(monkeypatch, raw):
    factory = Mock()
    stop = threading.Event()
    stop.set()
    monkeypatch.setattr(worker, "SHUTDOWN", stop)
    monkeypatch.setattr(worker, "RedisStore", factory)
    monkeypatch.setattr(worker.signal, "signal", Mock())
    monkeypatch.setenv("AUTONOMOUS_USER_ID", "owner")
    monkeypatch.setenv("AUTONOMOUS_PERSONAL_USERS", raw)
    with pytest.raises(ValueError, match="AUTONOMOUS_PERSONAL_USERS") as error:
        worker.main()
    assert "PRIVATE" not in str(error.value)
    factory.assert_not_called()


def test_single_run_is_only_for_the_existing_owner(monkeypatch):
    store = Mock()
    store.prepare.return_value = {"id": "task"}
    dispatch = Mock()
    monkeypatch.setattr(worker, "SHUTDOWN", threading.Event())
    monkeypatch.setattr(worker, "RedisStore", Mock(return_value=store))
    monkeypatch.setattr(worker, "run_once", dispatch)
    monkeypatch.setattr(worker.signal, "signal", Mock())
    monkeypatch.setenv("AUTONOMOUS_USER_ID", "owner")
    monkeypatch.setenv("AUTONOMY_RUN_ONCE", "true")
    monkeypatch.setenv("AUTONOMOUS_PERSONAL_USERS", json.dumps([personal()]))
    with pytest.raises(ValueError, match="AUTONOMY_RUN_ONCE"):
        worker.main()
    store.ping.assert_not_called()
    monkeypatch.setenv("AUTONOMOUS_PERSONAL_USERS", "[]")
    assert worker.main() == 0
    dispatch.assert_called_once_with(
        store=store, user_id="owner", task_id="task", lease_ttl=60
    )
    store.release_lease.assert_called_once_with("owner")
    store.publish.assert_called_once_with("owner")


def test_worker_continues_other_accounts_during_one_accounts_backoff(
    monkeypatch, capsys
):
    store = Mock()
    stop = threading.Event()
    failed = threading.Event()
    served = []
    monkeypatch.setattr(worker, "SHUTDOWN", stop)
    monkeypatch.setattr(worker, "RedisStore", Mock(return_value=store))
    monkeypatch.setattr(worker.signal, "signal", Mock())
    monkeypatch.setenv("AUTONOMOUS_USER_ID", "owner")
    monkeypatch.setenv("AUTONOMOUS_PERSONAL_USERS", json.dumps([personal()]))

    def prepare(user):
        if user == "guest":
            failed.set()
            raise ValueError("PRIVATE")
        if failed.wait(1):
            served.append(user)
        stop.set()
        return None

    store.prepare.side_effect = prepare
    assert worker.main() == 0
    assert served == ["owner"]
    store.release_lease.assert_any_call("guest")
    store.release_lease.assert_any_call("owner")
    assert "PRIVATE" not in capsys.readouterr().out
