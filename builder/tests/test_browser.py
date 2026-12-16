"""Interactive browser identity, screenshot and download contracts."""

import asyncio
import base64
import hmac
import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from llm_sandbox import browser
from nat_helpers.identity import authenticated_request_headers_scope


def fixture(monkeypatch):
    monkeypatch.setenv("DAEDALUS_INTERNAL_API_TOKEN", "test-only")
    sandbox = browser.LlmSandboxConfig(api_key="fixture")
    vision = browser.VisualMediaFunctionConfig()
    registry = Mock(config={"workflow": {"tools": ["browser_tool"]}})
    registry.get_function_config.side_effect = {
        "browser_tool": browser.BrowserConfig(),
        "llm_sandbox_tool": sandbox,
        "visual_media_tool": vision,
    }.__getitem__
    post = AsyncMock()

    @asynccontextmanager
    async def client(**kwargs):
        yield Mock(post=post)

    monkeypatch.setattr(browser, "_internal_http_client", client)
    return (
        asynccontextmanager(browser.browser_function)(
            browser.BrowserConfig(), registry
        ),
        post,
        registry,
    )


def headers(conversation="chat", user="user"):
    return authenticated_request_headers_scope(
        {
            "x-user-id": user,
            "x-conversation-id": conversation,
            "x-daedalus-internal-token": "test-only",
        }
    )


def test_browser_scope_and_authentication(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        post.return_value = Mock(status_code=200, json=lambda: {"closed": True})
        async with manager as tool:
            assert "authenticated" in await tool.ainvoke({"operation": "close"})
            with headers():
                monkeypatch.setattr(
                    browser, "is_authenticated_autonomy_request", lambda: True
                )
                assert "interactive" in await tool.ainvoke({"operation": "close"})
                monkeypatch.setattr(
                    browser, "is_authenticated_autonomy_request", lambda: False
                )
            post.assert_not_called()
            for conversation, user in [
                ("a", "alice"),
                ("b", "alice"),
                ("a", "bob"),
                ("a", "alice"),
            ]:
                with headers(conversation, user):
                    assert json.loads(await tool.ainvoke({"operation": "close"}))[
                        "closed"
                    ]
            scopes, nonces = [], set()
            for call in post.call_args_list:
                raw = call.kwargs["content"]
                key = hmac.digest(b"fixture", b"daedalus/browser/v1", "sha256")
                assert (
                    call.kwargs["headers"]["X-Browser-Signature"]
                    == hmac.digest(key, raw, "sha256").hex()
                )
                obj = json.loads(raw)
                scopes.append(obj["scope"])
                nonces.add(obj["nonce"])
                assert b"alice" not in raw and b"fixture" not in raw
            assert (
                len(set(scopes)) == 3 and scopes[0] == scopes[-1] and len(nonces) == 4
            )

    asyncio.run(run())


def test_browser_contract_and_uncertain_outcome(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        with headers():
            async with manager as tool:
                for args in [
                    {"operation": "prepareSignIn"},
                    {"operation": "preparePrivateSignIn"},
                    {"operation": "privateSignIn", "ciphertext": "a" * 512},
                    {"operation": "submitSignIn", "ciphertext": "a" * 512},
                    {"operation": "click", "x": 10},
                    {"operation": "observe", "scope": "other"},
                    {"operation": "type", "text": "a"},
                    {"operation": "click", "ref": "abcdefab-1", "x": 3, "y": 5},
                ]:
                    with pytest.raises(ValueError):
                        await tool.ainvoke(args)
                post.assert_not_called()
                post.side_effect = httpx.ReadTimeout("private")
                error = await tool.ainvoke({"operation": "click", "x": 10, "y": 15})
                assert "outcome unknown" in error and "private" not in error
                assert post.await_count == 1

    asyncio.run(run())


def test_visual_result_excludes_pixels_and_question(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        pixels = base64.b64encode(b"\xff\xd8\xffsynthetic\xff\xd9").decode()
        post.return_value = Mock(
            status_code=200, json=lambda: {"controls": [], "jpeg": pixels}
        )
        describe = AsyncMock(return_value="green circle")
        monkeypatch.setattr(browser, "_describe", describe)
        with headers():
            async with manager as tool:
                result = await tool.ainvoke(
                    {"operation": "observe", "question": "private question"}
                )
                assert "green circle" in result and pixels not in result
                assert b"private question" not in post.call_args.kwargs["content"]
                assert describe.await_args.args[1] == pixels
                describe.side_effect = ValueError
                assert "visualError" in await tool.ainvoke({"operation": "observe"})

    asyncio.run(run())


def test_stage_download_in_isolated_workspace(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        data = base64.b64encode(b"small sample").decode()
        post.side_effect = [
            Mock(
                status_code=200,
                json=lambda: {
                    "controls": [],
                    "download": {"name": "../../a.csv", "content": data},
                },
            ),
            Mock(
                status_code=200,
                json=lambda: {
                    "workspacePersisted": True,
                    "exitCode": 0,
                    "stdout": "",
                    "stderr": "",
                    "durationMs": 5,
                    "requestId": "sample",
                    "timedOut": False,
                    "truncated": False,
                },
            ),
        ]
        monkeypatch.setattr(
            browser,
            "_discover_commands",
            AsyncMock(
                return_value={
                    "networkMode": "isolated",
                    "commands": ["true"],
                    "workspacePersistence": {"supported": True},
                }
            ),
        )
        with headers():
            async with manager as tool:
                result = await tool.ainvoke(
                    {"operation": "download", "ref": "abbacafe-1"}
                )
                path = json.loads(result)["workspacePath"]
                assert (
                    path.startswith("downloads/")
                    and path.count("/") == 1
                    and data not in result
                )
                payload = post.await_args.kwargs["json"]
                assert payload["files"] == [{"path": path, "contentBase64": data}]
                assert payload["workspaceId"] == browser._workspace_id_from_scope(
                    ("user", "chat")
                )
                assert payload["argv"] == ["true"]
        with pytest.raises(ValueError):
            await browser._stage_download(
                browser.LlmSandboxConfig(), "chat", {"content": "!"}
            )

    asyncio.run(run())


def test_website_sign_in_requires_an_interactive_enabled_chat(monkeypatch):
    async def run():
        _, post, registry = fixture(monkeypatch)
        prepare = {"operation": "prepareSignIn"}
        with pytest.raises(ValueError):
            await browser.browser_sign_in(registry, prepare)
        with authenticated_request_headers_scope(
            {
                "x-user-id": "user",
                "x-conversation-id": "chat",
                "x-daedalus-execution-scope": "autonomy",
                "x-daedalus-internal-token": "test-only",
            }
        ):
            with pytest.raises(ValueError):
                await browser.browser_sign_in(registry, prepare)
        with headers():
            for body in (
                {"operation": "type"},
                {**prepare, "scope": "override"},
                {"operation": "submitSignIn", "password": "dummy"},
                {"operation": "submitSignIn", "ciphertext": "invalid"},
            ):
                with pytest.raises(ValueError):
                    await browser.browser_sign_in(registry, body)
            registry.config["workflow"]["tools"] = []
            with pytest.raises(ValueError):
                await browser.browser_sign_in(registry, prepare)
        post.assert_not_called()

    asyncio.run(run())


def test_website_sign_in_shares_tab_scope_but_excludes_model_and_retries(monkeypatch):
    async def run():
        manager, post, registry = fixture(monkeypatch)
        prepare = {"operation": "prepareSignIn"}
        challenge = {"origin": "https://example.org", "publicKey": "sample"}
        submit = {"operation": "submitSignIn", "ciphertext": "a" * 512}
        post.side_effect = [
            Mock(status_code=200, json=lambda: {"controls": []}),
            Mock(json=lambda: {**challenge, "text": "private"}),
            Mock(json=lambda: {"submitted": True, "jpeg": "private"}),
            httpx.ReadTimeout("uncertain"),
        ]
        with headers():
            async with manager as tool:
                await tool.ainvoke(
                    {"operation": "navigate", "url": challenge["origin"]}
                )
                assert await browser.browser_sign_in(registry, prepare) == challenge
                assert await browser.browser_sign_in(registry, submit) == {
                    "submitted": True
                }
                with pytest.raises(httpx.ReadTimeout):
                    await browser.browser_sign_in(registry, submit)
        calls = [json.loads(call.kwargs["content"]) for call in post.call_args_list]
        assert [call["action"] for call in calls[1:]] == [prepare, submit, submit]
        assert len({call["scope"] for call in calls}) == 1
        assert len({call["nonce"] for call in calls}) == 4

    asyncio.run(run())


def test_prepare_keeps_site_consent_and_filters_reasons(monkeypatch):
    async def run():
        _, post, registry = fixture(monkeypatch)
        prepare = {"operation": "prepareSignIn"}
        origin = "https://example.org"
        challenge = {"origin": origin, "publicKey": "sample", "mode": "site"}
        reason = {"origin": origin, "reason": "no-form"}
        post.side_effect = [
            Mock(status_code=422, json=lambda: {**reason, "error": "private"}),
            Mock(status_code=200, json=lambda: {**challenge, "text": "private"}),
            Mock(status_code=200, json=lambda: {**challenge, "mode": "unknown"}),
        ]
        with headers():
            assert await browser.browser_sign_in(registry, prepare) == reason
            assert await browser.browser_sign_in(registry, prepare) == challenge
            with pytest.raises(ValueError):
                await browser.browser_sign_in(registry, prepare)

    asyncio.run(run())


def test_private_browser_relays_only_challenges_encrypted_frames_and_status(
    monkeypatch,
):
    async def run():
        _, post, registry = fixture(monkeypatch)
        prepare = {"operation": "preparePrivateSignIn"}
        control = {"operation": "privateSignIn", "ciphertext": "a" * 512}
        origin = "https://example.org"
        cases = [
            (
                {**control, "operation": "submitSignIn"},
                200,
                {"origin": origin, "reason": "private-password"},
            ),
            (
                {"operation": "prepareSignIn"},
                422,
                {"origin": origin, "reason": "private-active"},
            ),
            (prepare, 200, {"origin": origin, "publicKey": "sample"}),
            (control, 200, {"sealed": "A" * 1024}),
            (control, 200, {"discarded": True}),
            (control, 200, {"submitted": True}),
        ]
        with headers():
            for body in [
                dict(control, text="clear"),
                dict(prepare, origin=origin),
                dict(control, ciphertext="bad"),
            ]:
                with pytest.raises(ValueError):
                    await browser.browser_sign_in(registry, body)
            post.assert_not_called()
            for action, status, expected in cases:
                post.return_value = Mock(
                    status_code=status,
                    json=Mock(return_value={**expected, "jpeg": "private"}),
                )
                assert await browser.browser_sign_in(registry, action) == expected
            for result in [
                {"sealed": "bad"},
                {"jpeg": "private"},
                {"sealed": "A" * 2_000_001},
            ]:
                post.return_value = Mock(
                    status_code=200, json=Mock(return_value=result)
                )
                with pytest.raises(ValueError):
                    await browser.browser_sign_in(registry, control)

    asyncio.run(run())


def test_shared_tab_owner_approval_and_release(monkeypatch):
    from llm_sandbox.shared_tab import shared_tabs

    async def run():
        manager, post, registry = fixture(monkeypatch)
        token = "a" * 64
        origin = "https://example.org"

        async def relay(operation, **fields):
            return await shared_tabs.exchange(
                registry, {"operation": operation, "token": token, **fields}
            )

        async with manager as tool:
            with headers():
                for bad in [
                    "http://example.org",
                    origin + "/account",
                    origin + "@other.org",
                ]:
                    with pytest.raises(ValueError):
                        await relay("start", origin=bad)
                assert await relay("start", origin=origin) == {"active": True}
                with pytest.raises(ValueError):
                    await relay("start", origin=origin)
                with pytest.raises(ValueError):
                    await relay("poll", token="b" * 64)
            for conversation, user in [("other", "user"), ("chat", "other")]:
                with headers(conversation, user), pytest.raises(ValueError):
                    await relay("stop")
            with headers():
                ref = "a1234567-0"
                assert "observe" in await tool.ainvoke(
                    {"operation": "click", "ref": ref}
                )
                assert "local tab" in await tool.ainvoke(
                    {"operation": "navigate", "url": origin}
                )
                task = asyncio.create_task(tool.ainvoke({"operation": "observe"}))
                command = (await relay("poll"))["command"]
                assert (
                    command["operation"] == "observe"
                    and 0 < command["remainingMs"] <= 26000
                )
                control = {"ref": ref, "label": "Details", "role": "button"}
                snapshot = {"text": "Account", "controls": [control]}
                with pytest.raises(ValueError):
                    await relay(
                        "reply",
                        id=command["id"],
                        snapshot={**snapshot, "cookies": "blocked"},
                    )
                await relay("reply", id=command["id"], snapshot=snapshot)
                assert json.loads(await task) == {
                    "sharedTab": True,
                    "origin": origin,
                    **snapshot,
                }
                with pytest.raises(ValueError):
                    await relay("reply", id=command["id"], snapshot=snapshot)
                assert "observe" in await tool.ainvoke(
                    {"operation": "type", "ref": ref, "text": "query"}
                )
                click = asyncio.create_task(
                    tool.ainvoke({"operation": "click", "ref": ref})
                )
                command = (await relay("poll"))["command"]
                assert command["label"] == "Details"
                await relay("reply", id=command["id"], denied=True)
                assert "declined" in await click
                assert "observe" in await tool.ainvoke(
                    {"operation": "click", "ref": ref}
                )
                task = asyncio.create_task(tool.ainvoke({"operation": "observe"}))
                await relay("poll")
                await relay("stop")
                assert "ended" in await task
                await relay("start", origin=origin)
                assert json.loads(await tool.ainvoke({"operation": "close"}))[
                    "sharingEnded"
                ]
                await relay("start", origin=origin)
                tab = next(iter(shared_tabs.tabs.values()))
                tab.heartbeat -= 45
                assert await relay("poll") == {"active": False}
                assert not shared_tabs.tabs
                post.assert_not_called()

    asyncio.run(run())
