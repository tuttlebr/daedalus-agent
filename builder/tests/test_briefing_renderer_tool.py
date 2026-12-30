"""Exercise actual canonical briefing gates through a local sandbox adapter."""

import asyncio
import base64
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from nat_helpers.agent_loop_guard import MAX_HTML_ATTEMPTS, agent_run_scope
from nat_helpers.briefing_renderer import (
    BriefingRendererConfig,
    BriefingRendererInput,
    _build_briefing_runner,
    _execution_result,
)
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / "skills/daily-summary"
FIXTURE = Path(__file__).parent / "fixtures/daily_summary_dense_edition.json"


def edition():
    return json.loads(FIXTURE.read_text())


class Sandbox:
    """Actual LLM sandbox adapter against a deterministic capability-aware peer."""

    def __init__(self, path, *, python=True, workspace=True, service_max_timeout=60):
        self.path = path
        self.calls = []
        self.http_calls = []
        self.executions = []
        self.limits = {}
        self.scope = ("synthetic-user", "synthetic-conversation")
        self.command_timeouts = []
        self.truncate_html = False
        self.python = python
        self.workspace = workspace
        self.service_max_timeout = service_max_timeout
        self.generator = None
        self.adapter = None

    def handle(self, request):
        self.http_calls.append((request.method, request.url.path))
        if request.url.path == "/readyz":
            return httpx.Response(200, json={"status": "ready"})
        if request.url.path == "/v1/commands":
            return httpx.Response(
                200,
                json={
                    "isolation": "openshell",
                    "networkMode": "isolated",
                    "shellEnabled": False,
                    "stateless": True,
                    "path": "/usr/bin:/bin",
                    "commands": ["true", *(["python3"] if self.python else [])],
                    "limits": {
                        "defaultTimeoutSeconds": 30,
                        "maxTimeoutSeconds": self.service_max_timeout,
                        "inputBytes": 1_000_000,
                        **self.limits,
                    },
                    "workspacePersistence": {
                        "supported": self.workspace,
                        "mode": "opt-in",
                        "storage": "pod-local",
                        "ttlSeconds": 3600,
                    },
                },
            )
        assert request.url.path == "/v1/execute"
        assert request.headers["Authorization"] == "Bearer synthetic"
        assert request.headers["Content-Type"] == "application/json"
        payload = json.loads(request.content)
        self.executions.append(payload)
        assert payload["workspaceId"]
        stdout, code, files = "", 0, []
        for staged in payload.get("files", []):
            path = self.path / staged["path"]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(staged["content"], encoding="utf-8")
        argv = payload["argv"]
        if argv != ["true"]:
            self.command_timeouts.append(payload["timeoutSeconds"])
            assert self.python
            assert argv[:2] in (
                ["python3", "render_daybook.py"],
                ["python3", "validate_daybook.py"],
            )
            process = subprocess.run(
                [sys.executable, *argv[1:]],
                cwd=self.path / payload["workingDirectory"],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            stdout, code = process.stdout, process.returncode
        for name in payload.get("collect", []):
            content = (self.path / name).read_bytes()
            files.append(
                {
                    "path": name,
                    "size": len(content),
                    "mode": "644",
                    "contentBase64": base64.b64encode(content).decode(),
                    "truncated": self.truncate_html,
                }
            )
        return httpx.Response(
            200,
            json={
                "requestId": "synthetic-renderer",
                "exitCode": code,
                "stdout": stdout,
                "stderr": "",
                "durationMs": 1,
                "timedOut": False,
                "truncated": False,
                "workspacePersisted": self.workspace,
                "files": files,
            },
        )

    async def __call__(self, **args):
        import llm_sandbox.llm_sandbox_function as sandbox_module

        self.calls.append(args)
        if self.adapter is None:
            self.generator = sandbox_module.llm_sandbox_function(
                sandbox_module.LlmSandboxConfig(
                    api_key="synthetic", base_url="https://sandbox.test"
                ),
                object(),
            )
            self.adapter = await self.generator.__anext__()
        real_client = httpx.AsyncClient

        def client(*args, **kwargs):
            return real_client(
                *args, **kwargs, transport=httpx.MockTransport(self.handle)
            )

        with (
            patch.object(sandbox_module.httpx, "AsyncClient", client),
            patch.object(
                sandbox_module,
                "_trusted_scope_from_context",
                return_value=self.scope,
            ),
        ):
            return await sandbox_module.invoke_workspace_tool(self.adapter, **args)


def runner(sandbox):
    return _build_briefing_runner(
        BriefingRendererConfig(skill_directory=str(SKILL)), sandbox
    )


@pytest.mark.parametrize(
    ("timing", "accepted"),
    [
        ("Within time limit: True", True),
        ("Timed out: False", True),
        ("", False),
        ("Timed out: True", False),
        ("Within time limit: False", False),
        ("Within time limit: True\nTimed out: True", False),
    ],
)
def test_sandbox_receipt_requires_explicit_completion_in_time(timing, accepted):
    receipt = (
        "## Sandbox Execution Result\nExit code: 0\n"
        f"{timing}\nTruncated: False\nConversation workspace persisted: True\n"
        'stdout (JSON string): "ok"'
    )
    if accepted:
        assert _execution_result(receipt)["stdout"] == "ok"
    else:
        with pytest.raises(ValueError, match="timed out or was truncated"):
            _execution_result(receipt)


def test_structured_input_rejects_double_encoded_or_malformed_json_strings():
    for text in (
        '{"departments":[{"stories":[]}',
        '{"coverage":[{"desk" "sports"}]}',
        json.dumps(edition()),
    ):
        with pytest.raises(ValidationError):
            BriefingRendererInput(edition=text)


def test_canonical_transfer_both_gates_and_exact_html_delivery(tmp_path):
    sandbox = Sandbox(tmp_path)

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["passed"] is True
            assert run.terminal_reason == "validated_artifact"
            html = next(tmp_path.glob("briefing-*/daily-daedalus.html")).read_text()
            assert run.terminal_content == f"```html\n{html}\n```"
            assert 'id="sources"' not in html
            assert 'id="coverage"' not in html
            for name in ("render_daybook.py", "validate_daybook.py"):
                assert (
                    next(tmp_path.glob(f"briefing-*/{name}")).read_bytes()
                    == (SKILL / "scripts" / name).read_bytes()
                )
            assert len(sandbox.calls) == 3
            assert sandbox.calls[0]["operation"] == "list_commands"
            render, validate = sandbox.executions
            assert render["argv"][1] == "render_daybook.py"
            assert len(render["files"]) == 7
            assert "collect" not in render
            assert validate["argv"][1] == "validate_daybook.py"
            assert validate["workspaceId"] == render["workspaceId"]
            assert validate["collect"] == [
                render["workingDirectory"] + "/daily-daedalus.html"
            ]
            assert "files" not in validate
            assert result["execution_path"] == "sandbox"
            assert result["recovery_reason"] is None

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "limits", [{"files": 2}, {"inputBytes": 70_000}, {"requestBytes": 100_000}]
)
def test_small_service_limits_split_inputs_before_sending_a_command(tmp_path, limits):
    sandbox = Sandbox(tmp_path)
    sandbox.limits = limits

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["execution_path"] == "sandbox"
            assert result["passed"] and run.terminal_content
            assert len(sandbox.executions) == 9
            assert all(
                len(r["files"]) == 1 and r["argv"] == ["true"]
                for r in sandbox.executions[:7]
            )
            assert "files" not in sandbox.executions[-2]

    asyncio.run(scenario())


def test_workspace_batch_respects_exact_escaped_wire_limit(tmp_path):
    from llm_sandbox.llm_sandbox_function import WorkspaceBatchTooLarge

    async def scenario():
        sandbox = Sandbox(tmp_path)
        handle = sandbox.handle
        sizes = []

        def measure(request):
            if request.method == "POST":
                sizes.append(len(request.content))
            return handle(request)

        sandbox.handle = measure
        args = dict(operation="execute", argv=["true"])
        files = {"fixture.txt": 'é"\n' * 100}
        await sandbox(**args, files=files)
        for offset in (0, -1):
            bounded = Sandbox(tmp_path)
            bounded.limits["requestBytes"] = sizes[0] + offset
            if offset == 0:
                await bounded(**args, files=files)
                assert len(bounded.executions) == 1
            else:
                with pytest.raises(WorkspaceBatchTooLarge):
                    await bounded(**args, files=files)
                assert not bounded.executions

    asyncio.run(scenario())


def test_lost_render_response_does_not_replay_workspace_commands(tmp_path):
    sandbox = Sandbox(tmp_path)
    handle = sandbox.handle

    def lose_response(request):
        response = handle(request)
        if request.method == "POST":
            raise httpx.ReadError("response lost")
        return response

    sandbox.handle = lose_response

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["execution_path"] == "local_recovery"
            assert result["passed"] and run.terminal_content
            assert len(sandbox.executions) == 1
            assert sandbox.executions[0]["argv"][1] == "render_daybook.py"

    asyncio.run(scenario())


def test_application_files_do_not_extend_the_model_contract_or_cross_requests(tmp_path):
    sandbox = Sandbox(tmp_path)

    async def scenario():
        args = {"operation": "execute", "argv": ["true"]}
        files = {"fixture.txt": "private"}
        await sandbox(operation="list_commands")
        for key, value in (
            ("files", files),
            ("_files", files),
            ("collect", "fixture.txt"),
            ("_collect", "fixture.txt"),
        ):
            with pytest.raises(ValidationError):
                await sandbox.adapter.ainvoke({**args, key: value})
        sandbox.scope = None
        assert "trusted" in await sandbox(**args, files=files)
        sandbox.scope = ("alice", "one")
        assert "Invalid" in await sandbox(**args, files={"../x": ""})
        assert "Invalid" in await sandbox(**args, collect="../x")
        assert not sandbox.executions
        await sandbox(**args, files=files)
        sandbox.scope = ("bob", "two")
        await sandbox(**args)
        first, second = sandbox.executions
        assert first["workspaceId"] != second["workspaceId"]
        assert first["files"] == [{"path": "fixture.txt", "content": "private"}]
        assert "files" not in second

    asyncio.run(scenario())


def test_wrong_collection_path_never_reaches_delivery(tmp_path):
    sandbox = Sandbox(tmp_path)
    handle = sandbox.handle

    def wrong_path(request):
        response = handle(request)
        data = response.json()
        if data.get("files"):
            data["files"][0].update(
                path="wrong.html",
                contentBase64=base64.b64encode(b"wrong page").decode(),
                size=10,
            )
            return httpx.Response(200, json=data)
        return response

    sandbox.handle = wrong_path

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["execution_path"] == "local_recovery"
            assert result["passed"] and "wrong page" not in run.terminal_content
            assert edition()["lead"]["headline"] in run.terminal_content

    asyncio.run(scenario())


@pytest.mark.parametrize("sandbox_python", [True, False])
def test_feed_headlines_survive_correction_without_becoming_stories(
    tmp_path, sandbox_python
):
    value = edition()
    value["lead"]["source"]["url"] = "https://aldf.org/covered/?utm_source=rss"
    sandbox = Sandbox(tmp_path, python=sandbox_python)
    render = runner(sandbox)

    def candidate(title, url, scope="aldf", rank=0):
        return dict(
            title=title,
            url=url,
            feed_scope=scope,
            rank=rank,
            published="2026-10-01T18:00:00+00:00",
        )

    async def scenario():
        with agent_run_scope() as run:
            run.feed_headlines = [
                candidate("Already linked", "https://aldf.org/covered#section"),
                candidate(value["lead"]["headline"], "https://aldf.org/reprint"),
                candidate("Untrusted host", "https://aldf.org@other.example/a"),
                candidate("Insecure", "http://aldf.org/http"),
                candidate("Broken", "https://[oops/a"),
                candidate("Template @@FOOTER@@", "https://aldf.org/template"),
                candidate("<script>alert(1)</script>", "https://aldf.org/tag"),
                candidate("Unranked", "https://aldf.org/bad", rank=None),
                candidate("Second choice", "https://aldf.org/another", rank=1),
                candidate("Birds & wetlands", "https://aldf.org/new?a=1&b=2"),
                candidate("Birds & wetlands", "https://www.npr.org/copy", "npr_news"),
                candidate("Energy hearing", "https://nysfocus.com/grid", "nyfocus"),
            ]
            invalid = edition()
            invalid["coverage"][0]["status"] = "quiet"
            assert not json.loads(await render(BriefingRendererInput(edition=invalid)))[
                "passed"
            ]
            result = json.loads(await render(BriefingRendererInput(edition=value)))
            assert result["passed"], result
            assert result["execution_path"] == (
                "sandbox" if sandbox_python else "local_recovery"
            )
            html = run.terminal_content
            assert html.count("data-feed-headline") == 2
            assert 'href="#from-feeds">From your feeds' in html
            section = html.split('id="from-feeds"')[1].split("</section>")[0]
            assert "Birds &amp; wetlands" in section and "Energy hearing" in section
            assert 'href="https://aldf.org/new?a=1&amp;b=2"' in section
            assert 'datetime="2026-10-01">Oct 1' in section
            assert "data-story" not in section and "data-desk-key" not in section

    asyncio.run(scenario())


def test_renderer_deadline_does_not_override_adapter_command_timeout(tmp_path):
    sandbox = Sandbox(tmp_path, service_max_timeout=120)
    render = _build_briefing_runner(
        BriefingRendererConfig(skill_directory=str(SKILL), timeout_seconds=90),
        sandbox,
    )

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(await render(BriefingRendererInput(edition=edition())))
            assert result["passed"] is True
            assert result["execution_path"] == "sandbox"
            assert result["recovery_reason"] is None
            assert sandbox.command_timeouts == [30, 30]
            assert run.terminal_reason == "validated_artifact"

    asyncio.run(scenario())


@pytest.mark.parametrize("sandbox_python", [True, False])
@pytest.mark.parametrize("paragraph_words", [220, 260])
def test_longer_lead_delivers_on_first_attempt_without_llm_correction(
    tmp_path, sandbox_python, paragraph_words
):
    sandbox = Sandbox(tmp_path, python=sandbox_python)
    value = edition()
    paragraph = " ".join(f"evidence{index}" for index in range(paragraph_words))
    value["lead"]["paragraphs"] = [paragraph]
    value["lead"]["snapshot"] = {
        "columns": ["Condition", "Result"],
        "rows": [
            [f"Workload {index}", "Measured under synthetic conditions " * 6]
            for index in range(5)
        ],
    }

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=value))
            )

            assert result["passed"], result
            assert result["terminal"] is True
            assert result["execution_path"] == (
                "sandbox" if sandbox_python else "local_recovery"
            )
            assert run.attempts["briefing"] == 1
            assert run.terminal_reason == "validated_artifact"
            assert run.terminal_content.startswith("```html\n<!DOCTYPE html>")
            assert paragraph in run.terminal_content
            assert "Workload 4" in run.terminal_content
            assert f'href="{value["lead"]["source"]["url"]}"' in run.terminal_content
            assert result["metrics"]["lead_words"] > 340

    asyncio.run(scenario())


def test_one_correction_then_success(tmp_path):
    sandbox = Sandbox(tmp_path)
    invalid = edition()
    invalid["description"] = []

    async def scenario():
        with agent_run_scope() as run:
            render = runner(sandbox)
            first = json.loads(await render(BriefingRendererInput(edition=invalid)))
            assert first["attempts_remaining"] == MAX_HTML_ATTEMPTS - 1
            assert "description" in first["errors"][0]
            assert first["edition"] == invalid
            assert first["terminal"] is False
            assert run.terminal_content is None
            second = json.loads(await render(BriefingRendererInput(edition=edition())))
            assert second["passed"]
            assert run.attempts["briefing"] == 2

    asyncio.run(scenario())


@pytest.mark.parametrize("sandbox_python", [True, False])
def test_unavailable_personal_sources_cannot_publish_leftover_rows(
    tmp_path, sandbox_python
):
    value = edition()
    personal = value["day_ahead"]["email_calendar"]
    personal["status"] = "unavailable"
    personal.pop("source")
    next(row for row in value["coverage"] if row["desk_key"] == "email-calendar")[
        "status"
    ] = "unavailable"
    stale = [
        personal["agenda"][-1]["event"],
        personal["actions"][-1]["title"],
        personal["lookahead"][-1],
    ]

    async def scenario():
        with agent_run_scope() as run:
            render = runner(Sandbox(tmp_path, python=sandbox_python))
            first = json.loads(await render(BriefingRendererInput(edition=value)))
            assert run.terminal_content is None
            assert first["attempts_remaining"] == MAX_HTML_ATTEMPTS - 1
            for field in ("agenda", "actions", "lookahead"):
                path = f"edition.day_ahead.email_calendar.{field}"
                assert any(path in message for message in first["errors"])
                personal[field] = []
            second = json.loads(await render(BriefingRendererInput(edition=value)))
            assert second["passed"] and second["terminal"]
            assert all(text not in run.terminal_content for text in stale)
            assert 'id="day-ahead-continuation"' not in run.terminal_content
            assert value["lead"]["headline"] in run.terminal_content

    asyncio.run(scenario())


@pytest.mark.parametrize("sandbox_python", [True, False])
def test_repeated_lead_never_reaches_terminal_html(tmp_path, sandbox_python):
    sandbox = Sandbox(tmp_path, python=sandbox_python)
    invalid = edition()
    lead = invalid["lead"]
    invalid["departments"][0]["stories"].insert(
        0,
        {
            "headline": lead["headline"],
            "dek": lead["dek"],
            "source": lead["source"],
            "blocks": [{"type": "paragraph", "text": "A differently worded recap."}],
        },
    )

    async def scenario(correct):
        with agent_run_scope() as run:
            render = runner(sandbox)
            first = json.loads(await render(BriefingRendererInput(edition=invalid)))
            assert first["attempts_remaining"] == MAX_HTML_ATTEMPTS - 1
            assert "duplicates edition.lead" in first["errors"][0]
            assert first["edition"] == invalid
            assert run.terminal_content is None
            second = json.loads(
                await render(
                    BriefingRendererInput(edition=edition() if correct else invalid)
                )
            )
            assert run.attempts["briefing"] == 2
            assert second["terminal"] is second["passed"] is correct
            if correct:
                assert run.terminal_content.count(lead["headline"]) == 1
                assert "A differently worded recap." not in run.terminal_content
            else:
                assert second["attempts_remaining"] == MAX_HTML_ATTEMPTS - 2
                assert run.terminal_content is None

    asyncio.run(scenario(False))
    asyncio.run(scenario(True))


def test_parallel_failures_preserve_edition_and_only_stop_further_rendering(tmp_path):
    sandbox = Sandbox(tmp_path)
    invalid = edition()
    invalid["description"] = []

    async def scenario():
        with agent_run_scope() as run:
            render = runner(sandbox)
            results = await asyncio.gather(
                *(render(BriefingRendererInput(edition=invalid)) for _ in range(7))
            )
            results = [json.loads(result) for result in results]
            assert run.attempts["briefing"] == 6
            assert run.terminal_reason is None
            assert run.terminal_content is None
            assert all(not result["passed"] for result in results)
            assert all(not result["terminal"] for result in results)
            assert all(result["edition"] == invalid for result in results)
            assert [result["attempts_remaining"] for result in results] == [
                5,
                4,
                3,
                2,
                1,
                0,
                0,
            ]
            calls = len(sandbox.calls)
            final = json.loads(await render(BriefingRendererInput(edition=edition())))
            assert len(sandbox.calls) == calls
            assert final["edition"] == edition()
            assert "Do not retry" in final["next_step"]

    asyncio.run(scenario())


def test_truncated_collected_file_recovers_complete_canonical_html(tmp_path):
    sandbox = Sandbox(tmp_path)
    sandbox.truncate_html = True

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["passed"]
            assert result["rendering"] == "local_recovery"
            complete = next(tmp_path.glob("briefing-*/daily-daedalus.html")).read_text()
            assert run.terminal_content == f"```html\n{complete}\n```"

    asyncio.run(scenario())


def test_malformed_sandbox_envelope_recovers_content_without_weakening_schema():
    async def malformed(**_args):
        return "The sandbox response was unavailable."

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(malformed)(BriefingRendererInput(edition=edition()))
            )
            assert result["passed"]
            assert edition()["lead"]["headline"] in run.terminal_content
        with agent_run_scope() as run:
            invalid = edition()
            invalid["lead"]["source"]["kind"] = "invented"
            result = json.loads(
                await runner(malformed)(BriefingRendererInput(edition=invalid))
            )
            assert not result["passed"]
            assert run.terminal_content is None
            assert any("source" in error for error in result["errors"])

    asyncio.run(scenario())


def test_missing_resources_preserve_research_and_next_run_has_fresh_budget(tmp_path):
    sandbox = Sandbox(tmp_path)

    async def scenario():
        render = _build_briefing_runner(
            BriefingRendererConfig(skill_directory=str(tmp_path / "missing")), sandbox
        )
        for _ in range(2):
            with agent_run_scope() as run:
                result = json.loads(
                    await render(BriefingRendererInput(edition=edition()))
                )
                assert not result["passed"]
                assert result["terminal"] is False
                assert result["edition"] == edition()
                assert result["attempts_remaining"] == MAX_HTML_ATTEMPTS - 1
                assert run.attempts["briefing"] == 1
                assert run.terminal_content is None
                assert run.terminal_reason is None
        assert not sandbox.calls

    asyncio.run(scenario())


def test_unexpected_transport_errors_preserve_edition_and_bound_recovery(monkeypatch):
    calls = []

    async def unavailable(**_args):
        calls.append("sandbox")
        raise RuntimeError("transport unavailable")

    async def unavailable_locally(*_args):
        calls.append("local")
        raise RuntimeError("renderer unavailable")

    monkeypatch.setattr(
        "nat_helpers.briefing_renderer._render_locally", unavailable_locally
    )

    async def scenario():
        with agent_run_scope() as run:
            render = runner(unavailable)
            for _ in range(MAX_HTML_ATTEMPTS):
                result = json.loads(
                    await render(BriefingRendererInput(edition=edition()))
                )
                assert not result["passed"]
                assert result["terminal"] is False
                assert result["edition"] == edition()
                assert run.terminal_content is None
            assert run.attempts["briefing"] == MAX_HTML_ATTEMPTS
            assert calls == ["sandbox", "local"] * MAX_HTML_ATTEMPTS

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "invalid", [{"unsupported": float("nan")}, {"large": "x" * 200_000}]
)
def test_unrenderable_inputs_return_bounded_errors_without_execution(tmp_path, invalid):
    sandbox = Sandbox(tmp_path)

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=invalid))
            )
            assert not result["passed"]
            assert result["edition"] is None
            assert result["terminal"] is False
            assert len(json.dumps(result)) < 1000
            assert run.terminal_content is None
            assert not run.attempts["briefing"]
            assert not sandbox.calls

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "python,workspace,reason",
    [
        (False, True, "sandbox_python3_unavailable"),
        (True, False, "sandbox_workspace_unavailable"),
    ],
)
def test_missing_advertised_capability_recovers_before_any_staging(
    tmp_path, python, workspace, reason
):
    sandbox = Sandbox(tmp_path, python=python, workspace=workspace)

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=edition()))
            )
            assert result["passed"] is True
            assert result["execution_path"] == "local_recovery"
            assert result["recovery_reason"] == reason
            assert result["failure_type"] is None
            assert [call["operation"] for call in sandbox.calls] == ["list_commands"]
            assert not any(method == "POST" for method, _ in sandbox.http_calls)
            assert not list(tmp_path.iterdir())
            assert run.terminal_reason == "validated_artifact"

    asyncio.run(scenario())


def test_schema_failure_reports_all_errors_without_transport_recovery(
    tmp_path, monkeypatch
):
    from unittest.mock import AsyncMock

    sandbox = Sandbox(tmp_path)
    invalid = edition()
    invalid["description"] = []
    invalid["lead"]["unexpected"] = "not allowed"
    local = AsyncMock(
        side_effect=AssertionError("Schema errors must not rerun locally")
    )
    monkeypatch.setattr("nat_helpers.briefing_renderer._render_locally", local)

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=invalid))
            )
            assert result["passed"] is False
            assert result["execution_path"] == "sandbox"
            assert result["failure_type"] == "validation"
            assert result["recovery_reason"] is None
            assert result["stage"] == "render_daybook.py"
            assert result["error_count"] >= 2
            assert result["errors_truncated"] is False
            assert any("description" in error for error in result["errors"])
            assert any("unexpected" in error for error in result["errors"])
            assert run.briefing_execution["failure_type"] == "validation"
            assert run.terminal_reason is None
            local.assert_not_awaited()

    asyncio.run(scenario())


def test_local_validation_failure_retains_capability_recovery_reason(tmp_path):
    sandbox = Sandbox(tmp_path, python=False)
    invalid = edition()
    invalid["description"] = []

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=invalid))
            )
            assert result["passed"] is False
            assert result["failure_type"] == "validation"
            assert result["execution_path"] == "local_recovery"
            assert result["recovery_reason"] == "sandbox_python3_unavailable"
            assert result["sandbox_failure_stage"] == "sandbox_capability_check"
            assert run.terminal_content is None

    asyncio.run(scenario())


@pytest.mark.parametrize("python", [True, False])
def test_large_error_report_retains_count_and_truncation_without_recovery_failure(
    tmp_path, python
):
    sandbox = Sandbox(tmp_path, python=python)
    invalid = edition()
    invalid["operations_details"] = [{}] * 1000

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=invalid))
            )
            assert result["passed"] is False
            assert result["failure_type"] == "validation"
            assert result["execution_path"] == (
                "sandbox" if python else "local_recovery"
            )
            assert result["errors_truncated"] is True
            assert result["error_count"] == 3001
            assert len(result["errors"]) == 100
            assert result["attempts_remaining"] == MAX_HTML_ATTEMPTS - 1
            assert run.terminal_content is None

    asyncio.run(scenario())


def test_registered_tool_exposes_configured_canonical_nested_schema(tmp_path):
    import inspect
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from nat_helpers.briefing_renderer import briefing_renderer
    from pydantic import WithJsonSchema

    async def scenario():
        builder = SimpleNamespace(
            get_function=AsyncMock(
                return_value=SimpleNamespace(acall_invoke=AsyncMock())
            )
        )
        config = BriefingRendererConfig(skill_directory=str(SKILL))
        generator = briefing_renderer(config, builder)
        info = await generator.__anext__()
        try:
            parameters = inspect.signature(info.fn).parameters
            assert len(parameters) == 1
            assert parameters["input_data"].annotation is info.input_schema
            schema = info.input_schema.model_json_schema()
            catalog = ROOT / "builder/runtime/tests/fixtures/native-catalog.json"
            assert (
                schema
                == json.loads(catalog.read_text())["briefing_renderer_tool"]["schema"]
            )
            edition_schema = schema["properties"]["edition"]
            assert any(
                isinstance(metadata, WithJsonSchema)
                for metadata in info.input_schema.model_fields["edition"].metadata
            )
            assert edition_schema["additionalProperties"] is False
            operations = edition_schema["properties"]["operations_details"]["items"]
            variants = operations["properties"]["blocks"]["items"]["anyOf"]
            assert {
                variant["properties"]["type"]["enum"][0] for variant in variants
            } == {
                "paragraph",
                "subhead",
                "list",
                "table",
                "briefs",
                "figure",
            }
            assert '"$ref"' not in json.dumps(schema)
            # Detailed validation stays with the canonical renderer so failures
            # can return all correction paths together and preserve research.
            assert info.input_schema(edition={"unexpected": "field"}).edition == {
                "unexpected": "field"
            }
        finally:
            await generator.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("python", [True, False])
def test_linked_lead_photo_is_embedded_and_source_caption_survives(
    tmp_path, monkeypatch, python
):
    import io
    from unittest.mock import AsyncMock

    from nat_helpers import briefing_images
    from PIL import Image

    data = io.BytesIO()
    Image.new("RGB", (32, 24), color="navy").save(data, format="PNG")
    embedded = briefing_images._raster_data_url(data.getvalue())
    fetcher = AsyncMock(return_value=embedded)
    monkeypatch.setattr(briefing_images, "_fetch_photo", fetcher)
    value = edition()
    value["lead"]["figure"] = {
        "type": "figure",
        "url": "https://photos.example/article.png",
        "source_page": value["lead"]["source"]["url"],
        "credit": "Source Photographer",
        "caption": "Exact source description & attribution.",
    }
    sandbox = Sandbox(tmp_path, python=python)

    async def scenario():
        with agent_run_scope() as run:
            result = json.loads(
                await runner(sandbox)(BriefingRendererInput(edition=value))
            )
            assert result["passed"] is True, result
            assert 'id="editors-note"' not in run.terminal_content
            assert f'src="{embedded}"' in run.terminal_content
            assert (
                'alt="Exact source description &amp; attribution."'
                in run.terminal_content
            )
            assert (
                "<figcaption>Exact source description &amp; attribution."
                in run.terminal_content
            )
            assert 'src="https://' not in run.terminal_content
            assert "data_url" not in value["lead"]["figure"]
            fetcher.assert_awaited_once()

    asyncio.run(scenario())


def test_malformed_edition_does_not_fetch_photos_before_correction(
    tmp_path, monkeypatch
):
    from unittest.mock import AsyncMock

    from nat_helpers import briefing_images

    fetcher = AsyncMock()
    monkeypatch.setattr(briefing_images, "_fetch_photo", fetcher)
    value = edition()
    value["description"] = []
    value["lead"]["figure"] = {
        "type": "figure",
        "url": "https://photos.example/photo.png",
        "source_page": "https://news.example/article",
        "credit": "Publisher",
    }

    async def scenario():
        with agent_run_scope():
            result = json.loads(
                await runner(Sandbox(tmp_path))(BriefingRendererInput(edition=value))
            )
            assert result["passed"] is False
            assert any("description" in error for error in result["errors"])
            fetcher.assert_not_awaited()

    asyncio.run(scenario())


def test_local_render_deadline_returns_while_an_escaped_descendant_holds_stdout(
    tmp_path,
):
    """A setsid + fork descendant survives the group kill with stdout open.

    Local recovery must end at its deadline instead of waiting for that
    descendant to close the pipe, as communicate() would.
    """
    import os
    import time

    from nat_helpers.briefing_renderer import _RESOURCES, _render_locally

    marker = tmp_path / "escaped.pid"
    skill = tmp_path / "skill"
    for relative in _RESOURCES.values():
        (skill / relative).parent.mkdir(parents=True, exist_ok=True)
        (skill / relative).write_text("{}", encoding="utf-8")
    (skill / _RESOURCES["render_daybook.py"]).write_text(
        "import os, time\n"
        "if os.fork() == 0:\n"
        "    os.setsid()\n"
        f"    open({str(marker)!r}, 'w').write(str(os.getpid()))\n"
        "    time.sleep(10)\n"
        "    os._exit(0)\n"
        "time.sleep(30)\n",
        encoding="utf-8",
    )
    config = BriefingRendererConfig.model_construct(
        skill_directory=str(skill), timeout_seconds=1, max_edition_bytes=1_000_000
    )

    async def render():
        # Bound a regression here instead of hanging the suite.
        async with asyncio.timeout(5):
            await _render_locally(config, edition())

    started = time.monotonic()
    try:
        with pytest.raises(TimeoutError):
            asyncio.run(render())
        elapsed = time.monotonic() - started
    finally:
        if marker.exists():
            try:
                os.kill(int(marker.read_text()), 9)
            except (ProcessLookupError, ValueError):
                pass

    assert marker.exists()
    assert elapsed < 3, elapsed


def test_local_render_reads_a_report_written_in_several_chunks(tmp_path):
    from nat_helpers.briefing_renderer import _RESOURCES, _render_locally

    skill = tmp_path / "skill"
    for relative in _RESOURCES.values():
        (skill / relative).parent.mkdir(parents=True, exist_ok=True)
        (skill / relative).write_text("{}", encoding="utf-8")
    # A diagnostic larger than one pipe read, flushed in separate writes.
    (skill / _RESOURCES["render_daybook.py"]).write_text(
        "import json, sys, time\n"
        "text = json.dumps({'passed': False, 'errors': ['x' * 40000]})\n"
        "for start in range(0, len(text), 1000):\n"
        "    sys.stdout.write(text[start:start + 1000])\n"
        "    sys.stdout.flush()\n"
        "    time.sleep(0.001)\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    config = BriefingRendererConfig.model_construct(
        skill_directory=str(skill), timeout_seconds=10, max_edition_bytes=1_000_000
    )

    html, report = asyncio.run(_render_locally(config, edition()))

    assert html is None
    assert report["passed"] is False
    assert report["errors"] == ["x" * 40000]
    assert report["validation_stage"] == "render_daybook.py"
