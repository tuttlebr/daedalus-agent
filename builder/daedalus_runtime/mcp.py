"""Official MCP SDK transport, owned session lifetimes, and local approval policy."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import time
from datetime import timedelta
from weakref import WeakValueDictionary

import httpx
import jsonschema
from daedalus_runtime import approval
from daedalus_runtime.logging import log_event
from daedalus_runtime.oauth import GoogleOAuth
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.exceptions import McpError
from mcp.types import CONNECTION_CLOSED
from nat_helpers.identity import trusted_request_header_from_context


def _response_secrets(headers, auth, *, diagnostic=False):
    """Keep ordinary headers such as X-MCP-Readonly out of result filtering."""
    secrets = set()
    if auth.get("_type") == "api_key":
        secrets.add(auth["raw_key"].strip())
    names = {
        "authorization",
        "proxy-authorization",
        "x-api-key",
        "x-auth-token",
        auth.get("custom_header_name", "").lower(),
    }
    for name, value in headers.items():
        prefix, space, token = value.partition(" ")
        bearer = space and prefix.lower() == "bearer"
        if bearer:
            secrets.add(token.strip())
        if diagnostic or bearer or name.lower() in names:
            secrets.add(value)
    return sorted(secrets - {""}, key=lambda value: (-len(value), value))


def _redact(value, secrets):
    """Redact decoded strings and omit fields named with a credential."""
    if isinstance(value, str):
        for secret in secrets:
            value = value.replace(secret, "[redacted]")
    elif isinstance(value, list):
        return [_redact(item, secrets) for item in value]
    elif isinstance(value, dict):
        return {
            name: _redact(item, secrets)
            for name, item in value.items()
            if not any(secret in name for secret in secrets)
        }
    return value


class Connection:
    """Enter and leave AnyIO transport scopes in the same owning task."""

    def __init__(self, url: str, headers: dict, timeout: float):
        self.ready = asyncio.get_running_loop().create_future()
        self.stop = asyncio.Event()
        self.last_used = time.monotonic()
        self.tools: dict = {}
        self.task = asyncio.create_task(self._own(url, headers, timeout))

    async def _own(self, url, headers, timeout):
        try:
            async with httpx.AsyncClient(
                headers=headers,
                timeout=httpx.Timeout(timeout, connect=10),
                follow_redirects=False,
            ) as http:
                async with streamable_http_client(url, http_client=http) as (
                    read,
                    write,
                    _,
                ):
                    async with ClientSession(
                        read, write, read_timeout_seconds=timedelta(seconds=timeout)
                    ) as session:
                        await session.initialize()
                        cursor = None
                        for _ in range(100):
                            page = await session.list_tools(cursor=cursor)
                            for tool in page.tools:
                                if tool.name in self.tools:
                                    raise ValueError(
                                        "MCP catalogue contains duplicate names"
                                    )
                                self.tools[tool.name] = tool
                            cursor = page.nextCursor
                            if not cursor:
                                break
                        else:
                            raise RuntimeError(
                                "MCP catalogue pagination exceeded limit"
                            )
                        self.ready.set_result(session)
                        await self.stop.wait()
        except BaseException:
            if not self.ready.done():
                self.ready.set_exception(RuntimeError("MCP connection is unavailable"))
            # Transport exceptions can embed URLs, headers, or remote content.
            # The caller receives a bounded application error instead.

    async def session(self):
        self.last_used = time.monotonic()
        if self.task.done():
            raise RuntimeError("MCP connection has closed")
        return await asyncio.wait_for(asyncio.shield(self.ready), timeout=15)

    def abort(self):
        # The SDK owns HTTP requests in its transport task, independently of
        # session.call_tool's waiter. Cancel that owner as well. It unwinds its
        # own AnyIO scopes and closes its HTTP client, without waiting in the
        # already-cancelled request scope.
        self.ready.add_done_callback(
            lambda ready: None if ready.cancelled() else ready.exception()
        )
        self.task.cancel()

    async def close(self):
        self.stop.set()
        try:
            await asyncio.wait_for(asyncio.shield(self.task), timeout=5)
        except TimeoutError:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
        if self.ready.done() and not self.ready.cancelled():
            self.ready.exception()  # Retrieve a failed initialization's exception.


class MCPManager:
    def __init__(self, config: dict, oauth: GoogleOAuth, *, enabled: bool = True):
        self.enabled = enabled
        self.config = config
        self.groups = config.get("function_groups", {})
        self.oauth = oauth
        self.connections: dict[tuple[str, str], tuple[str, Connection]] = {}
        self.locks: WeakValueDictionary = WeakValueDictionary()

    def _auth(self, name: str) -> dict:
        server = self.groups[name]["server"]
        return self.config.get("authentication", {}).get(
            server.get("auth_provider"), {}
        )

    def _key(self, name: str, user: str) -> tuple[str, str]:
        # Even static services have isolated transports, so a session can never
        # retain another user's request-local state.
        return name, user

    async def _headers(self, name, user, emit=None):
        auth = self._auth(name)
        headers = dict(self.groups[name]["server"].get("custom_headers", {}))
        if auth.get("_type") == "mcp_oauth2":
            token = await self.oauth.access_token(user, auth, emit)
            return {**headers, "Authorization": "Bearer " + token} if token else None
        if auth.get("_type") == "api_key":
            key = auth.get("raw_key", "")
            if not key:
                raise RuntimeError("MCP credential is not configured")
            header = auth.get("custom_header_name", "Authorization")
            prefix = auth.get("custom_header_prefix", "Bearer")
            return {**headers, header: f"{prefix} {key}".strip()}
        if auth:
            raise ValueError("Unsupported MCP authentication provider")
        return headers

    async def _connection(self, name, user, headers):
        key = self._key(name, user)
        digest = hashlib.sha256(
            json.dumps(headers, sort_keys=True).encode()
        ).hexdigest()
        cached = self.connections.get(key)
        if cached and (cached[0] != digest or cached[1].task.done()):
            self.connections.pop(key)
            await cached[1].close()
            cached = None
        if cached is None:
            if len(self.connections) >= 256:
                raise RuntimeError("MCP connection capacity reached")
            group = self.groups[name]
            server = group["server"]
            if server.get("transport", "streamable-http") != "streamable-http":
                raise ValueError("Only MCP Streamable HTTP is supported")
            connection = Connection(
                server["url"], headers, float(group.get("tool_call_timeout", 120))
            )
            self.connections[key] = digest, connection
        else:
            connection = cached[1]
        try:
            await connection.session()
        except asyncio.CancelledError:
            self.connections.pop(key, None)
            connection.abort()
            raise
        except BaseException:
            self.connections.pop(key, None)
            await connection.close()
            raise
        return connection

    def _schemas(self, name, connection):
        group = self.groups[name]
        # Match exposure as the approval policy does (trimmed and casefolded),
        # so an excluded operation cannot stay exposed through a case variant.
        include = {name.strip().casefold() for name in group.get("include") or []}
        exclude = {name.strip().casefold() for name in group.get("exclude") or []}
        schemas = []
        for tool in connection.tools.values():
            normalized = tool.name.strip().casefold()
            if (include and normalized not in include) or (
                not include and normalized in exclude
            ):
                continue
            override = group.get("tool_overrides", {}).get(tool.name, {})
            description = (override.get("description") or "").strip() or (
                tool.description or ""
            ).strip()
            if not description:
                raise ValueError(
                    "MCP tool requires a description or configured override"
                )
            schemas.append(
                {
                    "name": f"{name}__{tool.name}",
                    "description": description,
                    "parameters": tool.inputSchema,
                }
            )
        return schemas

    def _connect_schema(self, name, deferred_names=None):
        names = ", ".join(
            deferred_names
            if deferred_names is not None
            else self.groups[name].get("include", [])
        )
        capability = self.groups[name].get("discovery_description", "")
        return {
            "name": f"{name}__connect",
            "description": (f"{capability} " if capability else "")
            + f"Connect to {name} and discover its tools before using them. "
            "The discovered tools remain available for this request; use their "
            "returned names and schemas for subsequent calls. Complete browser "
            "authorization if requested. "
            "Use tools already exposed directly. Discover the appropriate "
            "operation before substituting other tools for unavailable functionality. "
            f"Operations available after connecting include: {names or 'the configured service operations'}.",
            "parameters": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
        }

    async def catalogue(
        self, names: list[str], user: str, *, initial: bool = False
    ) -> list[dict]:
        if not self.enabled:
            raise RuntimeError("MCP authorization is owned by Rust")

        async def discover(name):
            # Defer only the run's model-facing catalogue. Startup/readiness
            # still verifies the real transport and complete tool catalogue.
            deferred = initial and self.groups[name].get("defer_discovery", False)
            initial_tools = self.groups[name].get("initial_tools", [])
            if deferred and not initial_tools:
                return [self._connect_schema(name)]
            started = time.monotonic()
            log_event("mcp_discovery_started", level=logging.DEBUG, group=name)
            try:
                async with self.locks.setdefault(self._key(name, user), asyncio.Lock()):
                    headers = await self._headers(name, user)
                    if headers is not None:
                        connection = await self._connection(name, user, headers)
                        schemas = self._schemas(name, connection)
                        if deferred:
                            initial_names = {
                                f"{name}__{tool}" for tool in initial_tools
                            }
                            deferred_names = [
                                s["name"]
                                for s in schemas
                                if s["name"] not in initial_names
                            ]
                            schemas = [s for s in schemas if s["name"] in initial_names]
                            schemas.append(self._connect_schema(name, deferred_names))
                        log_event(
                            "mcp_discovery_finished",
                            level=logging.DEBUG,
                            group=name,
                            tool_count=len(schemas),
                            elapsed_ms=round((time.monotonic() - started) * 1000, 1),
                        )
                        return schemas
            except Exception as exc:
                log_event(
                    "mcp_catalogue_unavailable",
                    level=logging.WARNING,
                    group=name,
                    error_class=type(exc).__name__,
                )
            return [self._connect_schema(name)]

        return [
            schema
            for group in await asyncio.gather(*(discover(name) for name in names))
            for schema in group
        ]

    async def call(self, full_name: str, arguments: dict, user: str, emit):
        if not self.enabled:
            raise RuntimeError("MCP authorization is owned by Rust")
        name, separator, tool_name = full_name.partition("__")
        if not separator or name not in self.groups:
            raise ValueError("Unknown MCP tool")
        async with self.locks.setdefault(self._key(name, user), asyncio.Lock()):
            background = (
                trusted_request_header_from_context("x-daedalus-execution-scope") or ""
            ).lower() == "autonomy"
            headers = await self._headers(name, user, None if background else emit)
            if headers is None:
                raise RuntimeError("Existing user authorization is unavailable")
            connection = await self._connection(name, user, headers)
            schemas = self._schemas(name, connection)
            if tool_name == "connect":
                if arguments:
                    raise ValueError("Connect does not accept arguments")
                return {
                    "content": "Connected. The discovered tools are now available.",
                    "tools": schemas,
                }
            if full_name not in {schema["name"] for schema in schemas}:
                raise ValueError("MCP tool is not exposed by local configuration")
            tool = connection.tools[tool_name]
            jsonschema.validate(arguments, tool.inputSchema)
            token = (
                trusted_request_header_from_context("x-daedalus-approval-token") or ""
            )
            allowed, reason = await asyncio.to_thread(
                approval._validate_mcp_approval,
                tool_name,
                arguments,
                annotations=tool.annotations,
                server_name=name,
                approval_token=token,
            )
            if not allowed:
                from nat_helpers.approval_context import is_trusted_approval_marker

                # Only a pending approval ends the run at that boundary; a
                # refused call is an ordinary tool error (same as Rust).
                terminal = is_trusted_approval_marker(reason)
                return {
                    "content": reason,
                    "is_error": True,
                    "terminal": terminal,
                    "terminal_reason": "mcp_approval_required" if terminal else "",
                }
            session = await connection.session()
            try:
                # No retry of tools/call: a transport failure does not prove
                # that a remote mutation failed to execute.
                async with asyncio.timeout(
                    float(self.groups[name].get("tool_call_timeout", 120))
                ):
                    result = await session.call_tool(tool_name, arguments)
            except asyncio.CancelledError:
                # The per-(server, user) lock guarantees this connection has
                # only this call in flight. Other users/groups are unaffected.
                self.connections.pop(self._key(name, user), None)
                connection.abort()
                log_event("mcp_call_cancelled", group=name, tool=full_name)
                raise
            except Exception as exc:
                # The Python SDK also wraps local timeout/closed-connection
                # failures in McpError. Those still have an unknown outcome.
                if isinstance(exc, McpError) and exc.error.code not in (
                    httpx.codes.REQUEST_TIMEOUT,
                    CONNECTION_CLOSED,
                ):
                    message = _redact(
                        exc.error.message,
                        _response_secrets(headers, self._auth(name), diagnostic=True),
                    )
                    message = "".join(
                        char for char in message if char.isprintable() or char in "\n\t"
                    )[:2048]
                    log_event(
                        "mcp_rpc_error",
                        level=logging.WARNING,
                        group=name,
                        tool=full_name,
                        code=exc.error.code,
                    )
                    return {
                        "content": json.dumps(
                            {
                                "isError": True,
                                "error": {
                                    "type": "mcp_rpc_error",
                                    "code": exc.error.code,
                                    "message": message,
                                },
                                "outcome": "error_reported",
                                "guidance": "The server returned an error. A failed operation may have partial effects; verify state before repeating a change.",
                            }
                        ),
                        "is_error": True,
                    }
                log_event(
                    "mcp_call_unconfirmed",
                    level=logging.WARNING,
                    group=name,
                    tool=full_name,
                    error_class=type(exc).__name__,
                )
                self.connections.pop(self._key(name, user), None)
                await connection.close()
                # Force a refresh on the next operation without deleting the
                # offline grant. Never retry this operation automatically.
                auth = self._auth(name)
                if auth.get("_type") == "mcp_oauth2":
                    with contextlib.suppress(Exception):
                        await self.oauth.invalidate_access(
                            user, auth, headers["Authorization"][7:]
                        )
                return {
                    "content": "MCP call did not return a confirmed result. Its remote outcome may be unknown; check the current state before repeating a change.",
                    "is_error": True,
                }
            content = result.model_dump_json(exclude_none=True)
            secrets = _response_secrets(headers, self._auth(name))
            # Preserve the SDK's exact serialization for ordinary responses.
            if any(json.dumps(s, ensure_ascii=False)[1:-1] in content for s in secrets):
                content = json.dumps(
                    _redact(json.loads(content), secrets),
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
            return {
                "content": content,
                "is_error": approval._mcp_result_is_error(result),
            }

    async def reset(self, service, user):
        if not self.enabled:
            raise RuntimeError("MCP authorization is owned by Rust")
        names = [
            name
            for name in self.groups
            if self._auth(name).get("_type") == "mcp_oauth2"
            and self.oauth.service(self._auth(name)) == service
        ]
        async with contextlib.AsyncExitStack() as stack:
            for name in names:
                lock = self.locks.setdefault(self._key(name, user), asyncio.Lock())
                if lock.locked():
                    from fastapi import HTTPException

                    raise HTTPException(
                        409,
                        "Authorization is in use; wait for the current operation to finish",
                    )
                await stack.enter_async_context(lock)
            deleted = await self.oauth.reset(service, user)
            removed = 0
            for name in names:
                cached = self.connections.pop(self._key(name, user), None)
                if cached:
                    await cached[1].close()
                    removed += 1
        return {
            "service": service,
            "authorizationCleared": True,
            "savedTokenDeleted": deleted,
            "cachedWorkflowsInvalidated": removed,
        }

    def capability_status(self):
        if not self.enabled:
            return {
                "available": [],
                "missing_required": [],
                "unavailable_optional": [],
                "owner": "rust",
            }
        required = {
            name.strip()
            for name in os.getenv("DAEDALUS_REQUIRED_MCP_GROUPS", "").split(",")
            if name.strip()
        }
        available = {
            name
            for (name, _), (_, connection) in self.connections.items()
            if connection.ready.done() and not connection.task.done()
        }
        missing = set(self.groups) - available
        return {
            "available": sorted(available),
            "missing_required": sorted(required - available),
            "unavailable_optional": sorted(missing - required),
        }

    async def reap(self):
        while True:
            await asyncio.sleep(60)
            for key, (_, connection) in list(self.connections.items()):
                lock = self.locks.setdefault(key, asyncio.Lock())
                if not lock.locked() and time.monotonic() - connection.last_used > 600:
                    async with lock:
                        if self.connections.get(key, (None, None))[1] is connection:
                            self.connections.pop(key)
                            await connection.close()
            static = [
                name
                for name in self.groups
                if self._auth(name).get("_type") != "mcp_oauth2"
            ]
            await self.catalogue(static, "runtime-readiness")

    async def close(self):
        await asyncio.gather(
            *(connection.close() for _, connection in self.connections.values())
        )
        self.connections.clear()
