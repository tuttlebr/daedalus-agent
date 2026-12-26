"""Session ownership, uncertain mutations, discovery, and header isolation."""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from daedalus_runtime import mcp
from mcp.shared.exceptions import McpError
from mcp.types import CONNECTION_CLOSED, CallToolResult, ErrorData


@pytest.mark.parametrize("abort", [False, True])
@pytest.mark.parametrize("duplicate", [False, True])
def test_mcp_transport_is_closed_in_its_owning_task(monkeypatch, abort, duplicate):
    events = []
    tools = [
        SimpleNamespace(name="read", description="Read", inputSchema={"type": "object"})
    ]

    @asynccontextmanager
    async def transport(*args, **kwargs):
        owner = asyncio.current_task()
        events.append("transport-open")
        try:
            yield None, None, None
        finally:
            assert asyncio.current_task() is owner
            events.append("transport-close")

    class Session:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            self.owner = asyncio.current_task()
            events.append("session-open")
            return self

        async def __aexit__(self, *args):
            assert asyncio.current_task() is self.owner
            events.append("session-close")

        async def initialize(self):
            pass

        async def list_tools(self, **kwargs):
            return SimpleNamespace(
                tools=tools * (2 if duplicate else 1), nextCursor=None
            )

    monkeypatch.setattr(mcp, "streamable_http_client", transport)
    monkeypatch.setattr(mcp, "ClientSession", Session)

    async def scenario():
        connection = mcp.Connection("https://fixture.invalid/mcp", {}, 1)
        if duplicate:
            with pytest.raises(RuntimeError, match="unavailable"):
                await connection.session()
            await connection.close()
            return
        await connection.session()
        assert list(connection.tools) == ["read"]
        if abort:
            connection.abort()
            await connection.task
        else:
            await connection.close()
        assert connection.task.done()

    asyncio.run(scenario())
    assert events == [
        "transport-open",
        "session-open",
        "session-close",
        "transport-close",
    ]


def test_failed_mutation_is_never_replayed(monkeypatch):
    config = {
        "function_groups": {
            "fixture": {"server": {"url": "https://fixture.invalid/mcp"}}
        }
    }
    session = SimpleNamespace(
        call_tool=AsyncMock(side_effect=RuntimeError("connection lost after write"))
    )
    connection = SimpleNamespace(
        session=AsyncMock(return_value=session),
        close=AsyncMock(),
        tools={
            "write": SimpleNamespace(
                name="write",
                description="Write",
                inputSchema={"type": "object"},
                annotations=None,
            )
        },
    )

    def allowed(*args, **kwargs):
        return True, ""

    monkeypatch.setattr(
        mcp, "trusted_request_header_from_context", lambda _: "fixture-token"
    )
    monkeypatch.setattr(mcp.approval, "_validate_mcp_approval", allowed)

    async def scenario():
        manager = mcp.MCPManager(config, SimpleNamespace())
        manager._connection = AsyncMock(return_value=connection)
        result = await manager.call("fixture__write", {}, "alice", AsyncMock())
        assert result["is_error"] and "unknown" in result["content"]
        assert session.call_tool.await_count == 1
        assert connection.close.await_count == 1
        session.call_tool.side_effect = None
        session.call_tool.return_value = SimpleNamespace(
            isError=True, model_dump_json=lambda **_: '{"isError":true}'
        )
        assert (await manager.call("fixture__write", {}, "alice", AsyncMock()))[
            "is_error"
        ]
        session.call_tool.return_value = SimpleNamespace(
            isError=False, model_dump_json=lambda **_: '{"isError":false}'
        )
        assert not (await manager.call("fixture__write", {}, "alice", AsyncMock()))[
            "is_error"
        ]
        assert session.call_tool.await_count == 3

    asyncio.run(scenario())


def test_static_headers_and_oauth_credentials_remain_scoped():
    config = {
        "authentication": {"google": {"_type": "mcp_oauth2"}},
        "function_groups": {
            "github": {"server": {"custom_headers": {"X-MCP-Readonly": "true"}}},
            "docs": {"server": {"auth_provider": "google"}},
        },
    }

    async def token(user, config, emit):
        return "token-" + user

    async def scenario():
        manager = mcp.MCPManager(config, SimpleNamespace(access_token=token))
        assert await manager._headers("github", "alice") == {"X-MCP-Readonly": "true"}
        alice, bob = await asyncio.gather(
            manager._headers("docs", "alice"), manager._headers("docs", "bob")
        )
        assert alice == {"Authorization": "Bearer token-alice"}
        assert bob == {"Authorization": "Bearer token-bob"}
        manager._connection = AsyncMock(side_effect=RuntimeError("unavailable"))
        schemas = await manager.catalogue(["github"], "alice")
        assert schemas[0]["name"] == "github__connect"
        assert not manager.capability_status()["available"]

    asyncio.run(scenario())


def test_deferred_catalogue_keeps_readiness_and_exposes_exact_allowed_schemas(
    monkeypatch,
):
    monkeypatch.setattr(mcp, "trusted_request_header_from_context", lambda name: "")
    config = {
        "function_groups": {
            "lighting": {
                "server": {"url": "https://fixture.invalid/mcp"},
                "defer_discovery": True,
                "discovery_description": "Read and control Philips Hue lights.",
                "include": ["read", "advanced_read"],
            }
        }
    }
    connection = SimpleNamespace(
        tools={
            name: SimpleNamespace(
                name=name,
                description=name,
                inputSchema={
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                },
            )
            for name in ("read", "advanced_read", "hidden_write")
        }
    )

    async def scenario():
        manager = mcp.MCPManager(config, SimpleNamespace())
        manager._headers = AsyncMock(return_value={})
        manager._connection = AsyncMock(return_value=connection)
        initial = await manager.catalogue(["lighting"], "alice", initial=True)
        assert [s["name"] for s in initial] == ["lighting__connect"]
        assert "Philips Hue" in initial[0]["description"]
        manager._headers.assert_not_awaited()
        manager._connection.assert_not_awaited()

        ready = await manager.catalogue(["lighting"], "runtime-readiness")
        assert [s["name"] for s in ready] == [
            "lighting__read",
            "lighting__advanced_read",
        ]
        for user in ("alice", "bob"):
            connected = await manager.call("lighting__connect", {}, user, AsyncMock())
            assert connected["tools"] == ready
            manager._connection.assert_awaited_with("lighting", user, {})
        assert (await manager.catalogue(["lighting"], "alice", initial=True)) == initial
        config["function_groups"]["lighting"]["initial_tools"] = [
            "read",
            "hidden_write",
        ]
        small = await manager.catalogue(["lighting"], "alice", initial=True)
        assert [s["name"] for s in small] == ["lighting__read", "lighting__connect"]
        assert small[0] == ready[0]
        assert "lighting__advanced_read" in small[1]["description"]
        assert "lighting__hidden_write" not in small[1]["description"]
        assert "lighting__read" not in small[1]["description"]
        # Even an unvalidated caller cannot bypass the include filter using
        # initial_tools. Runtime startup rejects that conflicting declaration.
        assert "lighting__hidden_write" not in {s["name"] for s in small}
        with pytest.raises(ValueError, match="not exposed"):
            await manager.call("lighting__hidden_write", {}, "alice", AsyncMock())
        with pytest.raises(ValueError, match="does not accept arguments"):
            await manager.call("lighting__connect", {"id": "bad"}, "alice", AsyncMock())

    asyncio.run(scenario())


def test_mcp_requires_guidance_or_explicit_override():
    config = {"function_groups": {"fixture": {"tool_overrides": {}}}}
    manager = mcp.MCPManager(config, SimpleNamespace())
    connection = SimpleNamespace(
        tools={
            "read": SimpleNamespace(
                name="read", description=None, inputSchema={"type": "object"}
            )
        }
    )
    with pytest.raises(ValueError, match="description"):
        manager._schemas("fixture", connection)
    config["function_groups"]["fixture"]["tool_overrides"]["read"] = {
        "description": "Read the requested record."
    }
    assert (
        manager._schemas("fixture", connection)[0]["description"]
        == "Read the requested record."
    )


def test_exposure_filters_match_names_like_the_approval_policy():
    """Exposure trims and casefolds include/exclude as approval policy does."""

    def tool(name):
        return SimpleNamespace(
            name=name, description=f"Fixture {name}", inputSchema={"type": "object"}
        )

    connection = SimpleNamespace(
        tools={name: tool(name) for name in ("read", "Delete", "STRASSE")}
    )
    config = {"function_groups": {"fixture": {"exclude": [" delete "]}}}
    manager = mcp.MCPManager(config, SimpleNamespace())
    assert [s["name"] for s in manager._schemas("fixture", connection)] == [
        "fixture__read",
        "fixture__STRASSE",
    ]
    config["function_groups"]["fixture"] = {"include": ["READ", "straße"]}
    assert [s["name"] for s in manager._schemas("fixture", connection)] == [
        "fixture__read",
        "fixture__STRASSE",
    ]


@pytest.mark.parametrize("background", [True, False])
def test_background_calendar_reuses_grant_without_emitting_consent(
    monkeypatch, background
):
    config = {
        "authentication": {"google": {"_type": "mcp_oauth2"}},
        "function_groups": {"calendar": {"server": {"auth_provider": "google"}}},
    }
    emit = AsyncMock()
    token = AsyncMock(return_value=None)
    monkeypatch.setattr(
        mcp,
        "trusted_request_header_from_context",
        lambda name: "autonomy" if background else "",
    )

    async def scenario():
        manager = mcp.MCPManager(config, SimpleNamespace(access_token=token))
        manager._connection = AsyncMock()
        with pytest.raises(RuntimeError, match="authorization is unavailable"):
            await manager.call("calendar__connect", {}, "alice", emit)
        token.assert_awaited_once_with(
            "alice", config["authentication"]["google"], None if background else emit
        )
        manager._connection.assert_not_awaited()

    asyncio.run(scenario())


@pytest.mark.parametrize("failed", [False, True])
def test_mcp_results_redact_only_credentials_before_delivery(monkeypatch, failed):
    key = 'synthetic-"quoted"'
    config = {
        "authentication": {
            "fixture": {
                "_type": "api_key",
                "raw_key": key,
                "custom_header_name": "X-Fixture",
                "custom_header_prefix": "Key",
            }
        },
        "function_groups": {
            "fixture": {
                "server": {
                    "auth_provider": "fixture",
                    "custom_headers": {
                        "Authorization": "Bearer synthetic-credential",
                        "X-MCP-Readonly": "true",
                    },
                }
            }
        },
    }
    result = CallToolResult.model_validate(
        {
            "content": [
                {"type": "text", "text": f"雪 Bearer synthetic-credential, {key}, true"}
            ],
            "structuredContent": {
                "nested": [
                    "synthetic-credential",
                    True,
                    None,
                    7,
                    "synthetic-near-match",
                ]
            },
            "extension": {"detail": key, "synthetic-credential": "private member"},
            "_meta": {"debug": "Bearer synthetic-credential"},
            "isError": failed,
        }
    )
    call = AsyncMock(return_value=result)
    connection = SimpleNamespace(
        session=AsyncMock(return_value=SimpleNamespace(call_tool=call)),
        tools={
            "read": SimpleNamespace(
                name="read",
                description="Read",
                inputSchema={"type": "object"},
                annotations=None,
            )
        },
    )
    monkeypatch.setattr(mcp, "trusted_request_header_from_context", lambda _: "")
    monkeypatch.setattr(
        mcp.approval, "_validate_mcp_approval", lambda *a, **k: (True, "")
    )
    manager = mcp.MCPManager(config, SimpleNamespace())
    manager._connection = AsyncMock(return_value=connection)
    outcome = asyncio.run(manager.call("fixture__read", {}, "alice", AsyncMock()))
    assert outcome["is_error"] is failed
    assert "synthetic-credential" not in outcome["content"]
    assert "quoted" not in outcome["content"]
    value = json.loads(outcome["content"])
    assert value["isError"] is failed
    assert value["content"][0]["text"] == "雪 [redacted], [redacted], true"
    assert value["structuredContent"]["nested"] == [
        "[redacted]",
        True,
        None,
        7,
        "synthetic-near-match",
    ]
    assert value["extension"] == {"detail": "[redacted]"}
    assert value["meta"]["debug"] == "[redacted]"
    call.assert_awaited_once()


@pytest.mark.parametrize("code", [-32603, 408, CONNECTION_CLOSED])
def test_rpc_diagnostics_do_not_confuse_sdk_transport_errors(monkeypatch, code):
    session = SimpleNamespace(
        call_tool=AsyncMock(
            side_effect=McpError(
                ErrorData(
                    code=code,
                    message="method not allowed; Bearer private-credential; "
                    + "雪" * 3000,
                    data={"private": "must-not-forward-rpc-data"},
                )
            )
        )
    )
    connection = SimpleNamespace(
        session=AsyncMock(return_value=session),
        close=AsyncMock(),
        tools={
            "write": SimpleNamespace(
                name="write",
                description="Write",
                inputSchema={"type": "object"},
                annotations=None,
            )
        },
    )
    monkeypatch.setattr(mcp, "trusted_request_header_from_context", lambda _: "")
    monkeypatch.setattr(
        mcp.approval, "_validate_mcp_approval", lambda *a, **k: (True, "")
    )

    async def scenario():
        config = {
            "function_groups": {
                "fixture": {"server": {"url": "https://fixture.invalid/mcp"}}
            }
        }
        manager = mcp.MCPManager(config, SimpleNamespace())
        manager._headers = AsyncMock(
            return_value={"Authorization": "Bearer private-credential"}
        )
        manager._connection = AsyncMock(return_value=connection)
        key = manager._key("fixture", "alice")
        manager.connections[key] = ("digest", connection)
        outcome = await manager.call("fixture__write", {}, "alice", AsyncMock())
        assert outcome["is_error"]
        assert session.call_tool.await_count == 1
        assert "private-credential" not in outcome["content"]
        assert "must-not-forward-rpc-data" not in outcome["content"]
        if code == -32603:
            diagnostic = json.loads(outcome["content"])
            assert diagnostic["outcome"] == "error_reported"
            assert diagnostic["error"]["code"] == code
            assert "method not allowed" in diagnostic["error"]["message"]
            assert len(diagnostic["error"]["message"]) <= 2048
            assert "partial effects" in diagnostic["guidance"]
            assert key in manager.connections
            connection.close.assert_not_awaited()
        else:
            assert "unknown" in outcome["content"]
            assert key not in manager.connections
            connection.close.assert_awaited_once()

    asyncio.run(scenario())
