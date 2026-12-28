"""Interactive browser identity, screenshot and download contracts."""

import asyncio
import base64
import hmac
import json
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from llm_sandbox import browser
from nat_helpers.agent_loop_guard import agent_run_scope
from nat_helpers.identity import authenticated_request_headers_scope


def test_chat_recognizes_the_website_review_handoff():
    chat = Path(__file__).resolve().parents[2] / "frontend/utils/app/websiteReview.ts"
    for notice in (browser.REVIEW_NOTICE, browser.CHECK_NOTICE):
        assert f"'{notice}'" in chat.read_text(encoding="utf-8")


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


def test_automation_browsing_shares_only_its_owners_revision(monkeypatch):
    async def run():
        manager, post, registry = fixture(monkeypatch)

        def scope(mode="autonomy", user="alice", revision="a" * 32):
            return authenticated_request_headers_scope(
                {
                    "x-user-id": user,
                    "x-daedalus-internal-token": "test-only",
                    "x-daedalus-execution-scope": mode,
                    "x-daedalus-browser-rule": revision,
                }
            )

        def signed():
            return json.loads(post.call_args.kwargs["content"])

        async with manager as tool:
            with scope(revision=""):
                assert "authenticated" in await tool.ainvoke({"operation": "read"})
            with scope():
                for action in (
                    {"operation": "click", "x": 1, "y": 1},
                    {"operation": "submit", "ref": "abcd1234-1"},
                    {"operation": "type", "ref": "abcd1234-1", "text": "secret"},
                ):
                    assert "Error:" in await tool.ainvoke(action)
                with pytest.raises(ValueError):
                    await browser.browser_sign_in(
                        registry, {"operation": "prepareSignIn"}
                    )
                post.assert_not_called()
                post.return_value = Mock(
                    status_code=200,
                    json=lambda: {
                        "controls": [],
                        "signIn": "key icon in Chat",
                        "url": "https://example.org/",
                    },
                )
                page = await tool.ainvoke(
                    {"operation": "navigate", "url": "https://example.org/"}
                )
                assert "Website sign-in" in page and "Chat" not in page
                tab = signed()["scope"]
            with scope("automation-owner"):
                post.return_value = Mock(
                    status_code=200,
                    json=lambda: {
                        "origin": "https://example.org",
                        "publicKey": "public",
                    },
                )
                await browser.browser_sign_in(
                    registry, {"operation": "preparePrivateSignIn"}
                )
                assert signed()["scope"] == tab
                with pytest.raises(ValueError):
                    await browser.browser_review(
                        registry, {"operation": "reviewAction"}
                    )
            post.return_value = Mock(
                status_code=200, json=lambda: {"controls": [], "text": "Miles 123"}
            )
            with scope():
                result = await tool.ainvoke({"operation": "click", "ref": "abcd1234-1"})
                assert "Miles 123" in result and signed()["scope"] == tab
                assert signed()["action"]["operation"] == "follow"
            for other in (
                scope(user="bob"),
                scope(revision="b" * 32),
                headers("automation:" + "a" * 32, "alice"),
            ):
                with other:
                    await tool.ainvoke({"operation": "read"})
                    assert signed()["scope"] != tab

    asyncio.run(run())


def test_browser_contract_and_uncertain_outcome(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        with headers():
            async with manager as tool:
                for args in [
                    {"operation": "reviewAction"},
                    {"operation": "approveAction", "reviewId": "a" * 32},
                    {"operation": "cancelAction", "reviewId": "a" * 32},
                    {"operation": "submit", "ref": "aaaabbbb-1", "approved": True},
                    {"operation": "submit", "x": 20, "y": 10},
                    {"operation": "submit", "ref": "aaaabbbb-1", "question": "show"},
                    {"operation": "select", "ref": "aaaabbbb-1"},
                    {"operation": "select", "ref": "aaaabbbb-1", "text": " "},
                    {"operation": "options", "ref": "aaaabbbb-1"},
                    {"operation": "check", "ref": "aaaabbbb-1"},
                    {"operation": "check", "ref": "aaaabbbb-1", "checked": "false"},
                    {"operation": "check", "ref": "aaaabbbb-1", "checked": None},
                    {"operation": "hover", "x": 1, "y": 2},
                    {"operation": "read", "question": "show"},
                    {"operation": "handoff", "question": "show"},
                    {"operation": "handoff", "url": "https://example.org"},
                    {"operation": "handoff", "ref": "abcdefab-1"},
                    {"operation": "back", "url": "https://example.org"},
                    {"operation": "prepareSignIn"},
                    {"operation": "preparePrivateSignIn"},
                    {"operation": "openPrivateSignIn", "url": "https://example.org"},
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


def test_website_checks_allow_continuation_until_explicit_handoff(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        analyze = AsyncMock()
        monkeypatch.setattr(browser, "_describe", analyze)
        with headers(), agent_run_scope() as state:
            async with manager as tool:
                for check in ("pending", "human"):
                    post.return_value = Mock(
                        status_code=200,
                        json=lambda: {
                            "websiteCheck": check,
                            "controls": [],
                            "jpeg": "private",
                        },
                    )
                    page = json.loads(
                        await tool.ainvoke(
                            {
                                "operation": "navigate",
                                "url": "https://example.org",
                                "question": "layout",
                            }
                        )
                    )
                    assert "handoff" in page["nextStep"]
                    assert ("Read once" in page["nextStep"]) == (check == "pending")
                    assert "jpeg" not in page and "visualError" not in page
                    for op in ("read", "observe"):
                        recheck = json.loads(await tool.ainvoke({"operation": op}))
                        assert "Read once" not in recheck["nextStep"]
                        assert "handoff" in recheck["nextStep"]
                    assert state.terminal_content is None
                analyze.assert_not_awaited()
                post.return_value = Mock(
                    status_code=200, json=lambda: {"controls": [], "text": "ready"}
                )
                result = await tool.ainvoke({"operation": "handoff"})
                assert json.loads(result)["text"] == "ready"
                assert state.terminal_content is None
                post.return_value = Mock(
                    status_code=200, json=lambda: {"needsUser": True, "text": "private"}
                )
                result = await tool.ainvoke({"operation": "handoff"})
                assert json.loads(post.await_args.kwargs["content"])["action"] == {
                    "operation": "handoff"
                }
                assert result == state.terminal_content == browser.CHECK_NOTICE
                assert state.terminal_reason == "website_check"
                assert "private" not in result

    asyncio.run(run())


def test_hidden_website_check_restores_the_visible_button(monkeypatch):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        post.return_value = Mock(
            status_code=422, json=lambda: {"reason": "check-active"}
        )
        with headers(), agent_run_scope() as state:
            async with manager as tool:
                result = await tool.ainvoke({"operation": "read"})
                assert result == state.terminal_content == browser.CHECK_NOTICE
                assert state.terminal_reason == "website_check"

    asyncio.run(run())


def test_form_actions_use_the_latest_ref_and_pause_without_exposing_preview(
    monkeypatch,
):
    async def run():
        manager, post, _ = fixture(monkeypatch)
        ref = "abcdefab-1"
        with headers(), agent_run_scope() as state:
            async with manager as tool:
                post.return_value = Mock(status_code=200, json=lambda: {"controls": []})
                for args in [
                    {"operation": "read"},
                    {"operation": "back"},
                    {"operation": "hover", "ref": ref},
                    {"operation": "type", "ref": ref, "text": ""},
                    {"operation": "options", "ref": ref, "text": "tick"},
                    {"operation": "select", "ref": ref, "text": "Tickets"},
                    {"operation": "check", "ref": ref, "checked": False},
                ]:
                    assert json.loads(await tool.ainvoke(args)) == {"controls": []}
                    sent = json.loads(post.await_args.kwargs["content"])
                    assert sent["action"] == {**args, "screenshot": False}
                    assert state.terminal_content is None
                post.return_value = Mock(
                    status_code=200,
                    json=lambda: {"pendingReview": True, "reviewId": "private"},
                )
                result = await tool.ainvoke({"operation": "submit", "ref": ref})
                assert result == state.terminal_content == browser.REVIEW_NOTICE
                assert state.terminal_reason == "website_review"
                assert "private" not in result
                assert (
                    json.loads(post.await_args.kwargs["content"])["action"]["operation"]
                    == "submit"
                )

    asyncio.run(run())


def test_website_review_requires_the_interactive_owner_and_only_forwards_one_decision(
    monkeypatch,
):
    async def run():
        _, post, registry = fixture(monkeypatch)
        review = {"operation": "reviewAction"}
        approve = {"operation": "approveAction", "reviewId": "b" * 32}
        cancel = {**approve, "operation": "cancelAction"}
        with pytest.raises(ValueError):
            await browser.browser_review(registry, review)
        with headers():
            for body in (
                None,
                {"operation": "close"},
                {**review, "url": "forged"},
                {"operation": "approveAction"},
                {**approve, "ref": "abcdefab-1"},
                {**cancel, "reviewId": "bad"},
            ):
                with pytest.raises(ValueError):
                    await browser.browser_review(registry, body)
            registry.config["workflow"]["tools"] = []
            with pytest.raises(ValueError):
                await browser.browser_review(registry, review)
            registry.config["workflow"]["tools"] = ["browser_tool"]
            post.assert_not_called()
            preview = {
                "site": "https://example.org",
                "origin": "https://forms.example.org",
                "destination": None,
                "label": "Reserve",
                "fields": [{"label": "Count", "value": "2"}],
                "reviewId": approve["reviewId"],
            }
            for invalid in (
                {**preview, "site": "http://example.org/path"},
                {**preview, "fields": [{"value": "private"}]},
                {**preview, "extra": "private"},
            ):
                post.return_value = Mock(
                    status_code=200, json=Mock(return_value=invalid)
                )
                with pytest.raises(ValueError):
                    await browser.browser_review(registry, review)
            post.return_value = Mock(status_code=200, json=lambda: preview)
            assert await browser.browser_review(registry, review) == preview
            for action, field in [(approve, "clicked"), (cancel, "cancelled")]:
                post.return_value = Mock(
                    status_code=200,
                    json=Mock(return_value={field: True, "private": "secret"}),
                )
                assert await browser.browser_review(registry, action) == {field: True}
                assert json.loads(post.await_args.kwargs["content"])["action"] == action
            post.return_value = Mock(
                status_code=422, json=lambda: {"reason": "changed", "error": "private"}
            )
            assert await browser.browser_review(registry, approve) == {
                "reason": "changed"
            }
            post.reset_mock()
            post.side_effect = httpx.ReadTimeout("private")
            with pytest.raises(httpx.ReadTimeout):
                await browser.browser_review(registry, approve)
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
            (
                {"operation": "openPrivateSignIn", "url": origin + "/login"},
                200,
                {"origin": origin, "publicKey": "sample"},
            ),
            (
                {"operation": "openPrivateSignIn", "url": origin + "/login"},
                422,
                {"origin": None, "reason": "open-failed"},
            ),
            (control, 200, {"sealed": "A" * 1024}),
            (control, 200, {"discarded": True}),
            (control, 200, {"submitted": True}),
        ]
        with headers():
            for body in [
                {"operation": "openPrivateSignIn", "url": "http://example.org/"},
                {"operation": "openPrivateSignIn", "url": origin + "/?key=untrusted"},
                {
                    "operation": "openPrivateSignIn",
                    "url": "https://user:pw@example.org/",
                },
                {"operation": "openPrivateSignIn", "url": origin, "scope": "other"},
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
