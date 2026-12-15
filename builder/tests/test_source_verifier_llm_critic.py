"""Focused tests for the provider-neutral source-verification critic."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest


def run(coro):
    return asyncio.run(coro)


def test_claim_focused_excerpt_preserves_middle_and_boundary_evidence():
    from source_verifier.source_verifier_function import _claim_focused_excerpt

    content = (
        "HEAD EVIDENCE\n"
        + ("unrelated filler " * 100)
        + "The critical build identifier is ZXQ-9.4.7."
        + ("more filler " * 100)
        + "\nTAIL EVIDENCE"
    )

    excerpt, truncated = _claim_focused_excerpt(
        content,
        "The critical build identifier is ZXQ-9.4.7.",
        600,
    )

    assert truncated is True
    assert len(excerpt) <= 600
    assert excerpt.startswith("HEAD EVIDENCE")
    assert "critical build identifier is ZXQ-9.4.7" in excerpt
    assert excerpt.endswith("TAIL EVIDENCE")
    assert "source content omitted" in excerpt


def test_llm_critic_validates_and_normalizes_a_verdict():
    from nat_helpers.communication_style import PROSE_STYLE_GUIDANCE
    from source_verifier.critic import LLMClaimCritic

    captured = {}

    async def invoke(system_prompt, user_prompt):
        captured["system_prompt"] = system_prompt
        captured["user_prompt"] = user_prompt
        return """```json
        {
          "verdict": "partially_supported",
          "confidence": 0.82,
          "evidence": "The release supports Linux.",
          "reasoning": "The source supports the platform but not the version.",
          "claim_issues": ["Version 4.2 is not stated."]
        }
        ```"""

    critic = LLMClaimCritic(llm_name="any_registered_llm", invoke=invoke)
    result = run(
        critic.verify(
            claim="Release 4.2 supports Linux.",
            source_url="https://docs.example.test/release",
            source_content="The release supports Linux.",
            context="durable memory finding",
        )
    )

    assert result == {
        "verdict": "partially_supported",
        "confidence": 0.82,
        "evidence": "The release supports Linux.",
        "reasoning": "The source supports the platform but not the version.",
        "claim_issues": ["Version 4.2 is not stated."],
        "critic": {
            "type": "llm",
            "llm_name": "any_registered_llm",
            "confidence_calibrated": False,
        },
    }
    assert "source-verification critic" in captured["system_prompt"]
    assert "Do not fill gaps with prior knowledge" in captured["system_prompt"]
    assert PROSE_STYLE_GUIDANCE in captured["system_prompt"]
    assert "Release 4.2 supports Linux." in captured["user_prompt"]
    assert "BEGIN UNTRUSTED SOURCE CONTENT" in captured["user_prompt"]


@pytest.mark.parametrize(
    "response",
    [
        "not json",
        json.dumps(
            {
                "verdict": "probably_supported",
                "confidence": 0.9,
                "evidence": None,
                "reasoning": "Invalid verdict vocabulary.",
                "claim_issues": [],
            }
        ),
        json.dumps(
            {
                "verdict": "supported",
                "confidence": 2.0,
                "evidence": "Evidence",
                "reasoning": "Invalid confidence.",
                "claim_issues": [],
            }
        ),
        json.dumps(
            {
                "verdict": "supported",
                "confidence": 0.9,
                "evidence": "Evidence",
                "reasoning": "Valid fields plus an undeclared field.",
                "claim_issues": [],
                "unrequested_field": "must be rejected",
            }
        ),
    ],
)
def test_llm_critic_rejects_invalid_responses(response):
    from source_verifier.critic import CriticResponseError, LLMClaimCritic

    async def invoke(_system_prompt, _user_prompt):
        return response

    critic = LLMClaimCritic(llm_name="test_llm", invoke=invoke)
    with pytest.raises(CriticResponseError):
        run(
            critic.verify(
                claim="A precise claim.",
                source_url="https://docs.example.test/source",
                source_content="Source text.",
            )
        )


@pytest.mark.parametrize(
    "raw",
    [
        '{"verdict":"supported"}\n{"verdict":"unsupported"}',
        '{"verdict":"unsupported"}\n{"verdict":"supported"}',
        '[{"verdict":"supported"}]',
        '{"answer":{"verdict":"supported"}',
        '{broken} {"verdict":"supported"}',
        '{"verdict":"unsupported","verdict":"supported"}',
    ],
)
def test_ambiguous_verdicts_fail_instead_of_selecting_a_claim(raw):
    from source_verifier.critic import CriticResponseError, _extract_json_object

    with pytest.raises(CriticResponseError):
        _extract_json_object(raw)


def test_quoted_json_evidence_is_part_of_the_single_verdict():
    from source_verifier.critic import _extract_json_object

    payload = {"verdict": "unsupported", "evidence": 'Log: [{"state":"complete"}]'}
    assert _extract_json_object("Result follows.\n" + json.dumps(payload)) == payload


def chat_model(content, *, finish_reason="stop"):
    from daedalus_runtime.tools import TextModel

    client = MagicMock()
    if isinstance(content, Exception):
        request = AsyncMock(side_effect=content)
    else:
        delta = SimpleNamespace(
            content=content, refusal=None, tool_calls=None, function_call=None
        )
        choice = SimpleNamespace(index=0, delta=delta, finish_reason=finish_reason)
        stream = MagicMock()
        stream.__aenter__.return_value = stream
        stream.__aiter__.return_value = [SimpleNamespace(choices=[choice])]
        request = AsyncMock(return_value=stream)
    client.chat.completions.create = request
    return TextModel(client, "fixture", "chat")


def test_verify_claim_uses_the_configured_chat_llm(monkeypatch):
    import source_verifier.source_verifier_function as mod

    config = mod.SourceVerifierConfig(
        enabled_operations=["verify_claim"],
        llm_name="portable_verifier",
        max_source_chars=1000,
    )
    text = json.dumps(
        {
            "verdict": "supported",
            "confidence": 0.94,
            "evidence": "The project ships a supported release.",
            "reasoning": "The source states the precise claim.",
            "claim_issues": [],
        }
    )
    llm = chat_model(
        [
            {"type": "reasoning", "text": "private"},
            text[:8],
            {"type": "text", "text": text[8:]},
        ]
    )
    builder = MagicMock()
    builder.get_llm = AsyncMock(return_value=llm)
    monkeypatch.setattr(
        mod,
        "_fetch_source",
        AsyncMock(
            return_value=mod.FetchResult(
                status="ok",
                content=(
                    "Head material. "
                    + ("unrelated filler " * 120)
                    + "Tail evidence: the project ships a supported release."
                ),
            )
        ),
    )

    async def _run():
        async for item in mod.source_verifier_function(config, builder):
            return await item.fn(
                operation="verify_claim",
                claim="The project ships a supported release.",
                source_url="https://docs.example.test/release",
            )
        raise AssertionError("verify_claim was not registered")

    result = json.loads(run(_run()))

    assert builder.get_llm.await_args.args[0] == "portable_verifier"
    request = llm.client.chat.completions.create
    request.assert_awaited_once()
    sent = request.await_args.kwargs
    assert sent["stream"] is True
    assert sent["model"] == "fixture"
    assert [m["role"] for m in sent["messages"]] == ["system", "user"]
    assert result["verdict"] == "supported"
    assert result["source_reachable"] is True
    assert result["source_truncated"] is True
    verifier_prompt = sent["messages"][1]["content"]
    assert "Tail evidence: the project ships a supported release." in verifier_prompt
    assert "source content omitted" in verifier_prompt
    assert result["critic"] == {
        "type": "llm",
        "llm_name": "portable_verifier",
        "confidence_calibrated": False,
    }


@pytest.mark.parametrize(
    ("response", "issue"),
    [
        ("I think the claim is true.", "verification_response_error"),
        ('{"verdict":"PRIVATE_SENTINEL"}', "verification_response_error"),
        (RuntimeError("PRIVATE_SENTINEL"), "verification_llm_error"),
    ],
)
def test_verify_claim_reports_a_safe_tool_failure(monkeypatch, caplog, response, issue):
    import source_verifier.source_verifier_function as mod
    from nat_helpers.agent_loop_guard import tool_outcome

    config = mod.SourceVerifierConfig(
        enabled_operations=["verify_claim"],
        llm_name="portable_verifier",
    )
    llm = chat_model(response)
    builder = MagicMock()
    builder.get_llm = AsyncMock(return_value=llm)
    monkeypatch.setattr(
        mod,
        "_fetch_source",
        AsyncMock(return_value=mod.FetchResult(status="ok", content="source body")),
    )

    async def _run():
        async for item in mod.source_verifier_function(config, builder):
            return await item.fn(
                operation="verify_claim",
                claim="A precise claim.",
                source_url="https://docs.example.test/release",
            )
        raise AssertionError("verify_claim was not registered")

    receipt = run(_run())
    assert tool_outcome(receipt).failed
    assert "PRIVATE_SENTINEL" not in receipt + caplog.text
    result = json.loads(receipt)
    assert result["status"] == result["verdict"] == "error"
    assert result["claim_issues"] == [issue]
    assert result["critic"]["status"] == "error"


@pytest.mark.parametrize("field", ["claim", "source_url"])
def test_verify_claim_requires_nonblank_inputs_before_fetch(monkeypatch, field):
    import source_verifier.source_verifier_function as mod

    fetch = AsyncMock()
    monkeypatch.setattr(mod, "_fetch_source", fetch)

    async def verify():
        args = {"claim": "Claim", "source_url": "https://sources.test/one"}
        args[field] = "  "
        async for item in mod.source_verifier_function(
            mod.SourceVerifierConfig(), MagicMock()
        ):
            return await item.fn(operation="verify_claim", **args)

    result = json.loads(run(verify()))
    assert result["error"] == "missing_arguments"
    assert result["required_fields"] == [field]
    fetch.assert_not_awaited()


@pytest.mark.parametrize(
    "finish_reason", [None, "length", "content_filter", "tool_calls"]
)
def test_verification_rejects_text_from_an_unsuccessful_stream(finish_reason):
    import source_verifier.source_verifier_function as mod

    llm = chat_model('{"verdict":"supported"}', finish_reason=finish_reason)
    registry = MagicMock(get_llm=AsyncMock(return_value=llm))
    with pytest.raises(mod.VerificationLLMError, match="did not complete"):
        run(mod._call_llm(registry, mod.SourceVerifierConfig(), "System", "Claim"))


def test_verify_claim_rejects_malformed_url_before_fetching(monkeypatch):
    import source_verifier.source_verifier_function as mod
    from nat_helpers.public_content import PublicContentSession

    http_fetch = AsyncMock(side_effect=AssertionError("Malformed URL was fetched"))
    monkeypatch.setattr(PublicContentSession, "article", http_fetch)

    async def scenario():
        async for item in mod.source_verifier_function(
            mod.SourceVerifierConfig(), MagicMock()
        ):
            return json.loads(
                await item.fn(
                    operation="verify_claim",
                    claim="A precise claim.",
                    source_url="https://[broken/source",
                )
            )
        raise AssertionError("Source verifier was not registered")

    result = run(scenario())
    assert result["verdict"] == "source_unreachable"
    assert result["fetch_status"] == "invalid_url"
    http_fetch.assert_not_awaited()


def test_verify_claim_selects_evidence_from_the_whole_fetched_source(monkeypatch):
    """Claim evidence beyond the model token budget must still reach the critic.

    Only the HTTP exchange and converter library are replaced; the real shared
    article session, conversion wrapper, excerpt and token bound run.
    """
    import httpx
    import nat_helpers.public_content as public_content
    import source_verifier.source_verifier_function as mod
    import webscrape.webscrape_function as scrape

    evidence = "The critical build identifier is ZXQ-9.4.7."
    page = (
        "HEAD EVIDENCE\n"
        + "unrelated filler " * 2000
        + evidence
        + " more filler" * 2500
        + "\nTAIL EVIDENCE"
    )

    async def fetch(_client, requested, **_kwargs):
        return httpx.Response(
            200,
            content=page.encode(),
            headers={"content-type": "text/plain"},
            request=httpx.Request("GET", requested),
        )

    def convert(path):
        with open(path, encoding="utf-8") as file_obj:
            return MagicMock(title="Release notes", text_content=file_obj.read())

    prompts = []

    async def call_llm(_builder, _config, _system_prompt, user_prompt):
        prompts.append(user_prompt)
        return json.dumps(
            {
                "verdict": "supported",
                "confidence": 0.9,
                "evidence": evidence,
                "reasoning": "The source states the identifier.",
                "claim_issues": [],
            }
        )

    monkeypatch.setattr(public_content, "get_public_response_async", fetch)
    monkeypatch.setattr(
        scrape, "MarkItDown", MagicMock(return_value=MagicMock(convert=convert))
    )
    monkeypatch.setattr(mod, "_call_llm", call_llm)
    config = mod.SourceVerifierConfig(
        enabled_operations=["verify_claim"], max_fetch_tokens=1000
    )

    async def scenario():
        async for item in mod.source_verifier_function(config, MagicMock()):
            return json.loads(
                await item.fn(
                    operation="verify_claim",
                    claim=evidence,
                    source_url="https://docs.example.test/release",
                )
            )
        raise AssertionError("verify_claim was not registered")

    result = run(scenario())

    (prompt,) = prompts
    source = prompt.split("BEGIN UNTRUSTED SOURCE CONTENT\n", 1)[1]
    source = source.split("\nEND UNTRUSTED SOURCE CONTENT", 1)[0]
    assert evidence in source
    assert "HEAD EVIDENCE" in source
    assert source.endswith("TAIL EVIDENCE")
    assert scrape._count_tokens(source) <= config.max_fetch_tokens
    assert result["verdict"] == "supported"
    assert result["source_truncated"] is True


@pytest.mark.parametrize(
    "settings,responses",
    [({}, True), ({"api_type": "responses"}, True), ({"api_type": "chat"}, False)],
)
def test_verifier_transport_matches_the_runtime_default(
    monkeypatch, settings, responses
):
    import sys

    import httpx
    from daedalus_runtime.tools import ToolRegistry

    wrapper = MagicMock()
    transport = MagicMock(aclose=AsyncMock())
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(AsyncOpenAI=wrapper))
    monkeypatch.setattr(httpx, "AsyncClient", MagicMock(return_value=transport))

    async def check():
        config = {
            "model_name": "fixture",
            "base_url": "https://critic.test/v1",
            "max_retries": 0,
            "request_timeout": 12,
            **settings,
        }
        registry = ToolRegistry({"llms": {"critic": config}})
        try:
            first, second = await asyncio.gather(
                registry.get_llm("critic"), registry.get_llm("critic")
            )
            assert first is second
            assert first.api_type == ("responses" if responses else "chat")
            assert first.model_name == "fixture"
            assert first.client is wrapper.return_value
        finally:
            await registry.close()

    run(check())
    wrapper.assert_called_once_with(
        http_client=transport,
        api_key="unused",
        base_url="https://critic.test/v1",
        timeout=12,
        max_retries=0,
    )
    transport.aclose.assert_awaited_once()
