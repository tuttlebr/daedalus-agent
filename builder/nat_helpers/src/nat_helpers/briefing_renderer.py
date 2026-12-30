"""Render structured briefing data with canonical resources in llm-sandbox."""

import asyncio
import json
import logging
import os
import runpy
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Annotated, Any

from daedalus_runtime.processes import kill_process_group, reap_process
from daedalus_runtime.tools import (
    ToolConfig,
    ToolDefinition,
    ToolRegistry,
    register_tool,
)
from llm_sandbox.llm_sandbox_function import (
    WorkspaceBatchTooLarge,
    invoke_workspace_tool,
)
from nat_helpers.agent_loop_guard import MAX_HTML_ATTEMPTS, current_agent_run
from nat_helpers.briefing_images import embed_article_photos
from pydantic import BaseModel, ConfigDict, Field, WithJsonSchema, create_model

logger = logging.getLogger(__name__)

_RESOURCES = {
    "edition-policy.json": "references/edition-policy.json",
    "edition-schema.json": "references/edition-schema.json",
    "edition_contract.py": "scripts/edition_contract.py",
    "daybook-v4.html": "assets/daybook-v4.html",
    "render_daybook.py": "scripts/render_daybook.py",
    "validate_daybook.py": "scripts/validate_daybook.py",
}


class BriefingRendererConfig(ToolConfig, name="briefing_renderer"):
    sandbox_tool: str = "llm_sandbox_tool"
    skill_directory: str = "/skills/daily-summary"
    timeout_seconds: float = Field(default=60, ge=5, le=180)
    max_edition_bytes: int = Field(default=200_000, ge=10_000, le=1_000_000)
    description: str = (
        "Render and validate the Daily Daedalus from an edition object following "
        "the daily-summary skill. Use generated_at.issue_label for the edition name. "
        "Omit edition.title. Put day_ahead.follow_ups beside email_calendar, "
        "and scoreboard beside day_ahead. The backend supplies canonical resources and "
        "serializes JSON and embeds linked article photos using source captions, "
        "without AI image analysis. A validated edition is delivered directly. "
        "On validation failure, use the returned edition and field errors to correct "
        "the draft while attempts_remaining is positive. Otherwise give sourced text. "
        f"At most {MAX_HTML_ATTEMPTS} renders per request."
    )


class BriefingRendererInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # The canonical renderer owns the edition's detailed schema. Accepting an
    # object here removes JSON-inside-a-string without duplicating that schema.
    edition: dict[str, Any] = Field(
        description=(
            "A daily-daedalus/v1 edition OBJECT, not a JSON string. Follow "
            "daily-summary/references/edition-format.md for its fields."
        ),
    )


def briefing_input_schema(skill_directory: str):
    """Advertise the canonical nested schema without duplicating its validator.

    Keep runtime edition values as dictionaries so one canonical validation pass
    can return every structural correction instead of rejecting only the first.
    """
    root = Path(skill_directory)
    contract = runpy.run_path(str(root / "scripts/edition_contract.py"))
    schema = contract["expanded_schema"](
        contract["load_schema"](root / "references/edition-schema.json")
    )
    return create_model(
        "BriefingRendererInput",
        __base__=BriefingRendererInput,
        edition=(
            # LangChain subsets tool fields and preserves Annotated metadata;
            # Field.json_schema_extra is discarded at that adapter boundary.
            Annotated[dict[str, Any], WithJsonSchema(schema)],
            Field(
                description=BriefingRendererInput.model_fields["edition"].description,
            ),
        ),
    )


class SandboxUnavailable(ValueError):
    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


def _sandbox_capabilities(text: str) -> dict:
    """Read the real llm_sandbox adapter's capability envelope before writes."""
    if not text.startswith("## Sandbox Capabilities\n"):
        raise SandboxUnavailable("capability_discovery_unavailable")
    fields = dict(line.split(": ", 1) for line in text.splitlines() if ": " in line)
    try:
        if (
            json.loads(fields["Isolation"]) not in ("bubblewrap", "openshell")
            or json.loads(fields["Stateless"]) is not True
        ):
            raise SandboxUnavailable("sandbox_isolation_unavailable")
        if json.loads(fields["Conversation workspaces"]) is not True:
            raise SandboxUnavailable("sandbox_workspace_unavailable")
        commands = json.loads(fields["Commands (JSON)"])
        if not isinstance(commands, list) or not all(
            isinstance(command, str) for command in commands
        ):
            raise ValueError("invalid command list")
        if "python3" not in commands:
            raise SandboxUnavailable("sandbox_python3_unavailable")
        if "true" not in commands:
            raise SandboxUnavailable("sandbox_file_operations_unavailable")
        maximum = int(fields["Maximum timeout"].removesuffix(" seconds"))
        if maximum < 1:
            raise ValueError("invalid command timeout")
    except SandboxUnavailable:
        raise
    except (KeyError, ValueError, TypeError) as exc:
        raise SandboxUnavailable("capability_report_invalid") from exc
    return {"max_timeout_seconds": maximum}


def _result(**payload) -> str:
    return json.dumps(payload, ensure_ascii=False)


def _execution_result(text: str) -> dict:
    if not text.startswith("## Sandbox Execution Result\n"):
        raise ValueError("sandbox execution unavailable")
    fields = dict(line.split(": ", 1) for line in text.splitlines() if ": " in line)
    # Accept either adapter generation, but require one explicit confirmation.
    timing = fields.get("Within time limit"), fields.get("Timed out")
    if (
        timing not in {("True", None), (None, "False")}
        or fields.get("Truncated") != "False"
    ):
        raise ValueError("sandbox result timed out or was truncated")
    if fields.get("Conversation workspace persisted") != "True":
        raise ValueError("sandbox workspace persistence unavailable")
    return {
        "exit_code": int(fields["Exit code"]),
        "stdout": json.loads(fields["stdout (JSON string)"]),
        "fields": fields,
        "collection_incomplete": any(
            line.startswith("Collected file ") and "truncated=True" in line
            for line in text.splitlines()
        )
        or "Missing files (JSON)" in fields,
    }


async def _render_locally(config, edition, feed_file=None):
    """Recover transport failures using only the operator-owned canonical scripts.

    Model data is JSON in a temporary directory, never executable code. The same
    schema, HTML and source-policy gates run before any artifact is delivered.
    """
    root = Path(config.skill_directory)
    with tempfile.TemporaryDirectory(prefix="daedalus-briefing-") as temporary:
        directory = Path(temporary)
        for name, relative in _RESOURCES.items():
            (directory / name).write_bytes((root / relative).read_bytes())
        (directory / "edition.json").write_text(
            json.dumps(edition, ensure_ascii=False, allow_nan=False), encoding="utf-8"
        )
        if feed_file:
            (directory / "feed-headlines.json").write_text(feed_file, encoding="utf-8")
        async with asyncio.timeout(config.timeout_seconds):
            for argv in (
                [
                    "render_daybook.py",
                    "edition.json",
                    "edition-policy.json",
                    "daybook-v4.html",
                    "daily-daedalus.html",
                    "coverage.json",
                    *(["feed-headlines.json"] if feed_file else []),
                ],
                [
                    "validate_daybook.py",
                    "daily-daedalus.html",
                    "coverage.json",
                    "edition-policy.json",
                ],
            ):
                # Capture only bounded JSON diagnostics. No shell, inherited
                # provider credentials, or model-selected executable arguments.
                process = await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-I",
                    *argv,
                    cwd=directory,
                    env={"PATH": os.defpath},
                    start_new_session=True,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    # read(n) returns as soon as any bytes arrive; a report
                    # written in several pipe chunks must be read to EOF.
                    output = bytearray()
                    while chunk := await process.stdout.read(65_537 - len(output)):
                        output += chunk
                        if len(output) > 65_536:
                            raise ValueError(
                                "canonical renderer diagnostic budget exceeded"
                            )
                    await process.wait()
                finally:
                    if process.returncode is None:
                        kill_process_group(process)
                        # communicate() would also wait for a descendant that
                        # escaped the group kill and still holds stdout.
                        await asyncio.shield(reap_process(process))
                report = json.loads(output)
                if process.returncode != 0 or report.get("passed") is not True:
                    return None, {**report, "validation_stage": argv[0]}
            path = directory / "daily-daedalus.html"
            if path.stat().st_size > config.max_edition_bytes * 10:
                raise ValueError("canonical HTML exceeds output budget")
            return path.read_text(encoding="utf-8"), report


async def _render_in_workspace(sandbox, command, inputs, metadata):
    try:
        return await sandbox(**command, files=inputs)
    except WorkspaceBatchTooLarge:
        # Discovery rejected the batch before any POST. Smaller services
        # can still accept these files individually.
        metadata["stage"] = "sandbox_staging"
        for path, content in inputs.items():
            receipt = await sandbox(
                operation="write_file", file_path=path, file_content=content
            )
            if _execution_result(receipt)["exit_code"] != 0:
                raise SandboxUnavailable("sandbox_staging_failed")
        metadata["stage"] = command["argv"][1]
        return await sandbox(**command)


def _build_briefing_runner(config: BriefingRendererConfig, sandbox):
    async def render(input_data: BriefingRendererInput) -> str:
        run = current_agent_run()
        if run is None:
            return _result(
                passed=False,
                error="A request-scoped agent run is required.",
                execution_path="none",
                stage="invocation",
                failure_type="authorization",
                recovery_reason=None,
            )
        # Parallel calls share this request's lock and render budget.
        async with run.artifact_lock:
            if run.terminal_content is not None:
                return _result(
                    passed=run.terminal_reason == "validated_artifact",
                    terminal=True,
                    **run.briefing_execution,
                )
            retained_edition = None
            metadata = {
                "execution_path": "none",
                "stage": "input_validation",
                "failure_type": None,
                "recovery_reason": None,
            }

            def fail(errors, failure_type="validation", *, validation_report=None):
                remaining = max(0, MAX_HTML_ATTEMPTS - run.attempts["briefing"])
                metadata["failure_type"] = failure_type
                if failure_type != "attempt_limit":
                    run.briefing_execution = dict(metadata)
                bounded_errors = [str(error)[:500] for error in errors[:100]]
                report = validation_report or {}
                reported_count = report.get("error_count")
                error_count = max(
                    len(errors), reported_count if type(reported_count) is int else 0
                )
                return _result(
                    passed=False,
                    errors=bounded_errors,
                    error_count=error_count,
                    errors_truncated=report.get("errors_truncated") is True
                    or error_count > len(bounded_errors)
                    or any(len(str(error)) > 500 for error in errors[:100]),
                    attempts_remaining=remaining,
                    terminal=False,
                    edition=retained_edition,
                    **metadata,
                    next_step=(
                        "Correct all reported fields together and submit the complete "
                        "edition. Keep unrelated verified stories. If you cannot correct "
                        "it, give sourced text with gaps. "
                        "Do not repeat an unchanged draft or restart research."
                        if remaining and failure_type in {"validation", "input"}
                        else "Do not retry this renderer in this request. Deliver "
                        "the available sourced research as text, retain source gaps, "
                        "and explain that validated HTML rendering failed."
                    ),
                )

            def succeed(html, report):
                metadata["failure_type"] = None
                run.briefing_execution = dict(metadata)
                run.terminal_reason = "validated_artifact"
                run.terminal_content = f"```html\n{html}\n```"
                return _result(
                    passed=True,
                    terminal=True,
                    **metadata,
                    rendering=metadata["execution_path"],
                    metrics=report.get("metrics", {}),
                )

            try:
                serialized = json.dumps(
                    input_data.edition, ensure_ascii=False, allow_nan=False
                )
            except (TypeError, ValueError):
                return fail(["Edition must contain only valid JSON values."], "input")
            if len(serialized.encode()) > config.max_edition_bytes:
                return fail(
                    [
                        "Edition exceeds the size budget; submit a smaller edition. "
                        "The original edition remains in the tool-call arguments."
                    ],
                    "input",
                )
            retained_edition = input_data.edition
            if run.attempts["briefing"] >= MAX_HTML_ATTEMPTS:
                return fail(
                    ["Briefing rendering attempt limit reached."], "attempt_limit"
                )
            run.attempts["briefing"] += 1
            metadata["stage"] = "resource_loading"
            try:
                root = Path(config.skill_directory)
                files = {
                    name: (root / relative).read_text(encoding="utf-8")
                    for name, relative in _RESOURCES.items()
                }
            except (OSError, UnicodeError):
                return fail(
                    ["Canonical briefing resources are unavailable."], "resource"
                )
            metadata["stage"] = "article_photo_embedding"
            contract = runpy.run_path(str(root / "scripts/edition_contract.py"))
            # Leave malformed input intact for the canonical aggregate diagnostics;
            # do not make image requests for an edition that needs correction.
            checked, errors = contract["prepare_edition"](input_data.edition)
            prepared_edition = (
                input_data.edition if errors else await embed_article_photos(checked)
            )
            files["edition.json"] = json.dumps(
                prepared_edition, ensure_ascii=False, allow_nan=False
            )
            # Only the executor supplies these links. Keep them out of model input.
            feed_file = None
            if run.feed_headlines:
                feed_file = json.dumps(
                    {"items": run.feed_headlines}, ensure_ascii=False
                )
                files["feed-headlines.json"] = feed_file
            directory = f"briefing-{uuid.uuid4().hex}"
            try:
                async with asyncio.timeout(config.timeout_seconds):
                    metadata["stage"] = "sandbox_capability_check"
                    _sandbox_capabilities(await sandbox(operation="list_commands"))
                    metadata["execution_path"] = "sandbox"
                    # Stage inputs with the renderer and collect the page with
                    # its validator. Each extra POST launches a fresh sandbox.
                    inputs = {
                        f"{directory}/{name}": content
                        for name, content in files.items()
                    }
                    output = f"{directory}/daily-daedalus.html"
                    for argv in (
                        [
                            "python3",
                            "render_daybook.py",
                            "edition.json",
                            "edition-policy.json",
                            "daybook-v4.html",
                            "daily-daedalus.html",
                            "coverage.json",
                            *(["feed-headlines.json"] if feed_file else []),
                        ],
                        [
                            "python3",
                            "validate_daybook.py",
                            "daily-daedalus.html",
                            "coverage.json",
                            "edition-policy.json",
                        ],
                    ):
                        metadata["stage"] = argv[1]
                        command = dict(
                            operation="execute", argv=argv, working_directory=directory
                        )
                        if argv[1] == "render_daybook.py":
                            receipt = await _render_in_workspace(
                                sandbox, command, inputs, metadata
                            )
                        else:
                            receipt = await sandbox(**command, collect=output)
                        result = _execution_result(receipt)
                        report = json.loads(result["stdout"])
                        if not isinstance(report, dict):
                            raise SandboxUnavailable(
                                "sandbox_validation_report_invalid"
                            )
                        if result["exit_code"] != 0 or report.get("passed") is not True:
                            errors = report.get("errors")
                            return fail(
                                errors
                                if isinstance(errors, list) and errors
                                else ["Briefing validation failed."],
                                validation_report=report,
                            )
                    metadata["stage"] = "validated_html_collection"
                    html = json.loads(result["fields"]["content (UTF-8 JSON string)"])
                    if (
                        not isinstance(html, str)
                        or not html.strip()
                        or result["collection_incomplete"]
                    ):
                        raise SandboxUnavailable("sandbox_html_incomplete")
                return succeed(html, report)
            except Exception as exc:
                metadata["recovery_reason"] = (
                    exc.reason
                    if isinstance(exc, SandboxUnavailable)
                    else "sandbox_timeout"
                    if isinstance(exc, TimeoutError)
                    else "sandbox_transport_error"
                )
                metadata["sandbox_failure_stage"] = metadata["stage"]
                metadata["execution_path"] = "local_recovery"
                logger.warning(
                    "Briefing recovery: stage=%s reason=%s error_class=%s",
                    metadata["stage"],
                    metadata["recovery_reason"],
                    type(exc).__name__,
                )
                try:
                    metadata["stage"] = "local_canonical_validation"
                    html, report = await _render_locally(
                        config, prepared_edition, feed_file
                    )
                    if html is None:
                        metadata["stage"] = report.get(
                            "validation_stage", metadata["stage"]
                        )
                        return fail(
                            report.get("errors") or ["Canonical validation failed."],
                            validation_report=report,
                        )
                    metadata["stage"] = "validated_html_collection"
                    return succeed(html, report)
                except Exception as recovery:
                    logger.warning(
                        "Briefing recovery unavailable: error_class=%s",
                        type(recovery).__name__,
                    )
                    return fail(
                        [
                            "Canonical rendering recovery is unavailable "
                            f"({type(recovery).__name__}). Deliver sourced text with gaps preserved."
                        ],
                        "recovery",
                    )

    return render


@register_tool(config_type=BriefingRendererConfig)
async def briefing_renderer(config: BriefingRendererConfig, builder: ToolRegistry):
    sandbox = await builder.get_function(config.sandbox_tool)
    input_schema = briefing_input_schema(config.skill_directory)

    async def invoke_sandbox(**arguments):
        return await invoke_workspace_tool(sandbox, **arguments)

    render = _build_briefing_runner(config, invoke_sandbox)

    # Preserve the exact validated input model, including the edition schema.
    async def render_edition(input_data: input_schema) -> str:
        return await render(input_data)

    yield ToolDefinition.from_fn(
        render_edition,
        input_schema=input_schema,
        description=config.description,
    )
