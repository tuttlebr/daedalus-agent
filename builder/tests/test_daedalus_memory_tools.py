"""Tests for Daedalus memory wrappers with authenticated identity."""

import asyncio
from types import SimpleNamespace

import pytest


def run(coro):
    return asyncio.run(coro)


class FakeHindsight:
    def __init__(self):
        self.retain_calls = []
        self.recall_calls = []

    async def retain_explicit(self, **kwargs):
        self.retain_calls.append(kwargs)
        return {"status": "complete"}

    async def recall(self, **kwargs):
        self.recall_calls.append(kwargs)
        return [
            {
                "text": "The user's name is Brandon Tuttle.",
                "type": "world",
            }
        ]


def configure_hindsight(monkeypatch):
    import nat_helpers.hindsight_client as hindsight_client

    fake = FakeHindsight()
    monkeypatch.setenv("DAEDALUS_MEMORY_MODE", "hindsight")
    monkeypatch.setattr(hindsight_client, "client_from_env", lambda: fake)
    return fake


def test_authenticated_user_id_from_headers_fails_closed_without_local_token(
    monkeypatch,
):
    from nat_helpers.identity import authenticated_user_id_from_headers

    monkeypatch.delenv("DAEDALUS_INTERNAL_API_TOKEN", raising=False)
    monkeypatch.delenv("ALLOW_INSECURE_INTERNAL", raising=False)

    with pytest.raises(ValueError, match="authentication is not configured"):
        authenticated_user_id_from_headers({"x-user-id": " tuttlebr "})


def test_authenticated_user_id_from_headers_allows_explicit_local_opt_out(
    monkeypatch,
):
    from nat_helpers.identity import authenticated_user_id_from_headers

    monkeypatch.delenv("DAEDALUS_INTERNAL_API_TOKEN", raising=False)
    monkeypatch.setenv("ALLOW_INSECURE_INTERNAL", "1")

    assert authenticated_user_id_from_headers({"x-user-id": " tuttlebr "}) == "tuttlebr"


def test_authenticated_user_id_from_headers_requires_matching_internal_token(
    monkeypatch,
):
    from nat_helpers.identity import authenticated_user_id_from_headers

    monkeypatch.setenv("DAEDALUS_INTERNAL_API_TOKEN", "secret-token")

    headers = {
        "x-user-id": "tuttlebr",
        "x-daedalus-internal-token": "secret-token",
    }
    assert authenticated_user_id_from_headers(headers) == "tuttlebr"

    with pytest.raises(ValueError, match="valid x-daedalus-internal-token"):
        authenticated_user_id_from_headers(
            {
                "x-user-id": "tuttlebr",
                "x-daedalus-internal-token": "wrong-token",
            }
        )


def test_resolve_authenticated_user_requires_an_authenticated_request(monkeypatch):
    import nat_helpers.identity as identity

    monkeypatch.setenv("DAEDALUS_INTERNAL_API_TOKEN", "trusted-secret")
    with pytest.raises(ValueError, match="authenticated user identity is required"):
        identity.resolve_authenticated_user_id()
    with identity.authenticated_request_headers_scope(
        {"x-user-id": " alice ", "x-daedalus-internal-token": "trusted-secret"}
    ):
        assert identity.resolve_authenticated_user_id() == "alice"


def test_execution_id_is_available_only_in_autonomy_scope():
    import nat_helpers.identity as identity

    for scope, expected in [("interactive", None), ("autonomy", "request-1")]:
        with identity.authenticated_request_headers_scope(
            {
                "x-daedalus-execution-scope": scope,
                "x-daedalus-execution-id": "request-1",
            }
        ):
            assert identity.execution_id_from_context_or_none() == expected


def test_add_memory_uses_authenticated_user_not_llm_supplied_user_id(monkeypatch):
    async def _run():
        from nat_helpers import daedalus_memory_tools as tools

        monkeypatch.setattr(
            tools,
            "authenticated_user_id_from_context",
            lambda: "tuttlebr",
        )
        hindsight = configure_hindsight(monkeypatch)
        emitted = []
        async for item in tools.daedalus_add_memory(
            tools.DaedalusAddMemoryConfig(),
            object(),
        ):
            emitted.append(item)

        add_input = tools.AddMemoryInput.model_validate(
            {
                "memory": "The user's name is Brandon Tuttle.",
                "tags": ["user_profile"],
                "metadata": {"type": "preference"},
                "user_id": "Brandon Tuttle",
            }
        )
        result = await emitted[0].fn(add_input)
        return result, hindsight.retain_calls

    result, retain_calls = run(_run())

    assert result.startswith("Memory added successfully")
    assert len(retain_calls) == 1
    assert retain_calls[0]["user_id"] == "tuttlebr"
    assert retain_calls[0]["content"] == "The user's name is Brandon Tuttle."
    assert retain_calls[0]["tags"] == ["user_profile"]
    assert retain_calls[0]["metadata"] == {"type": "preference"}
    assert retain_calls[0]["request_id"]


def test_add_memory_replays_completed_autonomous_write_without_second_effect(
    monkeypatch,
):
    async def _run():
        from nat_helpers import daedalus_memory_tools as tools
        from nat_helpers import idempotency

        monkeypatch.setattr(
            tools,
            "authenticated_user_id_from_context",
            lambda: "tuttlebr",
        )
        monkeypatch.setattr(
            tools,
            "execution_id_from_context_or_none",
            lambda: "request-123",
        )

        reservations = [
            SimpleNamespace(
                acquired=True,
                state="in_progress",
                stored_result=None,
            ),
            SimpleNamespace(
                acquired=False,
                state="completed",
                stored_result="Memory added successfully. replayed",
            ),
        ]

        async def reserve_operation(**kwargs):
            assert kwargs["user_id"] == "tuttlebr"
            assert kwargs["execution_id"] == "request-123"
            return reservations.pop(0)

        completions = []

        async def complete_operation(reservation, result):
            completions.append((reservation, result))
            return True

        monkeypatch.setattr(idempotency, "reserve_operation", reserve_operation)
        monkeypatch.setattr(idempotency, "complete_operation", complete_operation)

        hindsight = configure_hindsight(monkeypatch)
        emitted = []
        async for item in tools.daedalus_add_memory(
            tools.DaedalusAddMemoryConfig(),
            object(),
        ):
            emitted.append(item)
        add_input = tools.AddMemoryInput(memory="Remember this")
        first = await emitted[0].fn(add_input)
        replay = await emitted[0].fn(add_input)
        return first, replay, hindsight.retain_calls, completions

    first, replay, retain_calls, completions = run(_run())

    assert first.startswith("Memory added successfully")
    assert replay == "Memory added successfully. replayed"
    assert len(retain_calls) == 1
    assert len(completions) == 1


def test_get_memory_uses_authenticated_user_not_llm_supplied_user_id(monkeypatch):
    async def _run():
        from nat_helpers import daedalus_memory_tools as tools

        monkeypatch.setattr(
            tools,
            "authenticated_user_id_from_context",
            lambda: "tuttlebr",
        )
        hindsight = configure_hindsight(monkeypatch)
        emitted = []
        async for item in tools.daedalus_get_memory(
            tools.DaedalusGetMemoryConfig(),
            object(),
        ):
            emitted.append(item)

        get_input = tools.GetMemoryInput.model_validate(
            {
                "query": "What is my name?",
                "top_k": 3,
                "user_id": "Brandon Tuttle",
            }
        )
        result = await emitted[0].fn(get_input)
        return result, hindsight.recall_calls

    result, recall_calls = run(_run())

    assert recall_calls == [
        {
            "user_id": "tuttlebr",
            "query": "What is my name?",
            "budget": "low",
            "max_tokens": 512,
        }
    ]
    assert "Brandon Tuttle" in result


def test_get_memory_expands_daily_summary_queries(monkeypatch):
    async def _run():
        from nat_helpers import daedalus_memory_tools as tools

        monkeypatch.setattr(
            tools,
            "authenticated_user_id_from_context",
            lambda: "tuttlebr",
        )
        hindsight = configure_hindsight(monkeypatch)
        emitted = []
        async for item in tools.daedalus_get_memory(
            tools.DaedalusGetMemoryConfig(),
            object(),
        ):
            emitted.append(item)

        get_input = tools.GetMemoryInput.model_validate(
            {
                "query": (
                    "daily summary briefing preferences what to include "
                    "calendar gmail news personal daily brief"
                ),
                "top_k": 5,
            }
        )
        await emitted[0].fn(get_input)
        return hindsight.recall_calls

    recall_calls = run(_run())

    assert len(recall_calls) == 1
    call = recall_calls[0]
    assert call["user_id"] == "tuttlebr"
    assert call["max_tokens"] == 3840
    assert "daily summary briefing preferences" in call["query"]
    for topic in (
        "birding",
        "photography",
        "music",
        "birthdays",
        "holidays",
        "travel",
        "conferences",
        "tickets",
        "cancellations",
    ):
        assert topic in call["query"]
    for stale in ("Kubernetes cluster status", "k8s_mcp_server", "fenced HTML"):
        assert stale not in call["query"]


def test_disabled_mode_neither_reads_nor_writes_hindsight(monkeypatch):
    async def _run():
        from nat_helpers import daedalus_memory_tools as tools

        hindsight = configure_hindsight(monkeypatch)
        monkeypatch.setenv("DAEDALUS_MEMORY_MODE", "disabled")
        monkeypatch.setattr(
            tools,
            "authenticated_user_id_from_context",
            lambda: "tuttlebr",
        )
        add_functions = []
        async for item in tools.daedalus_add_memory(
            tools.DaedalusAddMemoryConfig(),
            object(),
        ):
            add_functions.append(item)
        get_functions = []
        async for item in tools.daedalus_get_memory(
            tools.DaedalusGetMemoryConfig(),
            object(),
        ):
            get_functions.append(item)

        add_result = await add_functions[0].fn(
            tools.AddMemoryInput(memory="Do not store this")
        )
        get_result = await get_functions[0].fn(tools.GetMemoryInput(query="Anything"))
        return add_result, get_result, hindsight

    add_result, get_result, hindsight = run(_run())

    assert add_result == "Durable memory is disabled by the operator."
    assert get_result == "Memories as a JSON: \n[]"
    assert hindsight.retain_calls == []
    assert hindsight.recall_calls == []


def test_add_memory_keeps_success_when_the_post_write_receipt_fails(
    monkeypatch, caplog
):
    """A committed write is reported as added even if its receipt cannot be saved."""

    async def _run():
        from nat_helpers import daedalus_memory_tools as tools
        from nat_helpers import idempotency

        monkeypatch.setattr(tools, "authenticated_user_id_from_context", lambda: "u")
        monkeypatch.setattr(
            tools, "execution_id_from_context_or_none", lambda: "request-1"
        )

        async def reserve_operation(**_kwargs):
            return SimpleNamespace(
                acquired=True, state="in_progress", stored_result=None
            )

        async def complete_operation(_reservation, _result):
            raise ConnectionError("receipt store unavailable")

        monkeypatch.setattr(idempotency, "reserve_operation", reserve_operation)
        monkeypatch.setattr(idempotency, "complete_operation", complete_operation)
        hindsight = configure_hindsight(monkeypatch)
        tool = [
            item
            async for item in tools.daedalus_add_memory(
                tools.DaedalusAddMemoryConfig(), object()
            )
        ][0]
        return await tool.fn(tools.AddMemoryInput(memory="Remember this")), hindsight

    with caplog.at_level("WARNING"):
        result, hindsight = run(_run())

    assert result.startswith("Memory added successfully")
    assert len(hindsight.retain_calls) == 1
    assert "memory_write_receipt_unavailable" in caplog.text


def test_add_memory_reservation_failure_still_prevents_the_write(monkeypatch):
    """Errors before the write commits are never swallowed into a success."""

    async def _run():
        from nat_helpers import daedalus_memory_tools as tools
        from nat_helpers import idempotency

        monkeypatch.setattr(tools, "authenticated_user_id_from_context", lambda: "u")
        monkeypatch.setattr(
            tools, "execution_id_from_context_or_none", lambda: "request-1"
        )

        async def reserve_operation(**_kwargs):
            raise ConnectionError("reservation store unavailable")

        monkeypatch.setattr(idempotency, "reserve_operation", reserve_operation)
        hindsight = configure_hindsight(monkeypatch)
        tool = [
            item
            async for item in tools.daedalus_add_memory(
                tools.DaedalusAddMemoryConfig(), object()
            )
        ][0]
        return await tool.fn(tools.AddMemoryInput(memory="Remember this")), hindsight

    result, hindsight = run(_run())
    assert result.startswith("Error: add_memory idempotency unavailable")
    assert hindsight.retain_calls == []


def test_briefing_policy_search_keeps_requested_scope_and_matches_rust():
    import json
    from pathlib import Path

    from nat_helpers import daedalus_memory_tools as tools

    policy = json.loads(
        (Path(__file__).parents[1] / "runtime/resources/memory-policy.json").read_text()
    )
    assert tools._BRIEFING_HEALTH.pattern == policy["briefing_health_pattern"]
    assert tools._BRIEFING_POLICY.pattern == policy["briefing_policy_pattern"]
    query = "How should my morning briefing handle a quiet medical news day?"
    assert tools._expand_memory_search(query, 5) == (query, 5)
    for broad in ("daily briefing", "Include health and travel in my morning brief"):
        expanded, limit = tools._expand_memory_search(broad, 5)
        assert expanded.startswith(broad) and len(expanded) > len(broad)
        assert limit == 24
