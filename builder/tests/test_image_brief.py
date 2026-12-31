import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from nat_helpers import image_brief as mod
from nat_helpers.communication_style import PROSE_STYLE_GUIDANCE
from nat_helpers.image_brief import ImageBrief, ImageContext, ImageOptions
from nat_helpers.image_utils import fetch_image_context


def prepare(**kwargs):
    return asyncio.run(
        mod.prepare_image_request(
            model="gpt-image-2.6-sunburst",
            mode=kwargs.pop("mode", "generate"),
            prompt=kwargs.pop("prompt", "A watercolor bird"),
            options=kwargs.pop("options", {}),
            **kwargs,
        )
    )


@pytest.mark.parametrize("mode", ["generate", "edit"])
def test_exact_prompt_bypasses_skill_and_model_and_preserves_bytes(monkeypatch, mode):
    planner = AsyncMock(side_effect=AssertionError("must not plan"))
    monkeypatch.setattr(mod, "_plan_brief", planner)
    monkeypatch.setattr(
        mod, "photography_guidance", lambda: pytest.fail("must not load")
    )
    prompt = '  Paint "HELLO"\nwith blue ink.  '
    result = prepare(
        mode=mode, prompt=prompt, guidance="exact", preserve="face", use_model=True
    )
    assert result.prompt == result.originalPrompt == prompt
    assert result.guidance == "exact"
    planner.assert_not_called()


def _planner_stream(monkeypatch, *events):
    monkeypatch.setenv("IMAGE_PROMPT_MODEL", "fixture-model")
    monkeypatch.setenv("IMAGE_PROMPT_API_KEY", "fixture-key")
    client = MagicMock()
    client.__aenter__.return_value = client
    stream = MagicMock()
    stream.__aenter__.return_value = stream
    stream.__aiter__.return_value = events
    client.responses.create = AsyncMock(return_value=stream)
    monkeypatch.setattr(mod, "AsyncOpenAI", lambda **_kwargs: client)
    return client


def _provisional_brief():
    return SimpleNamespace(
        type="response.output_text.delta",
        output_index=0,
        content_index=0,
        delta='{"subject":"provisional"}',
    )


@pytest.mark.parametrize(
    "variable", ["IMAGE_PROMPT_MODEL", "TOOL_CALLING_LLM_MODEL_MODEL"]
)
def test_image_planner_never_requests_a_configured_switchyard_tier(
    monkeypatch, variable
):
    client = _planner_stream(monkeypatch)
    monkeypatch.delenv("IMAGE_PROMPT_MODEL")
    monkeypatch.setenv(variable, "daedalus/high")
    result = prepare(use_model=True)
    assert result.guidance == "fallback"
    client.responses.create.assert_not_called()


def test_planner_sends_descriptive_style_without_rewriting_requested_lettering(
    monkeypatch,
):
    brief = ImageBrief(subject="poster", exact_text=["WIN—BUILD—LEAD"])
    part = SimpleNamespace(type="output_text", text=brief.model_dump_json())
    message = SimpleNamespace(type="message", content=[part])
    client = _planner_stream(
        monkeypatch,
        _provisional_brief(),
        SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(status="completed", output=[message]),
        ),
    )
    prompt = 'Letter the poster exactly "WIN—BUILD—LEAD".'

    result = asyncio.run(
        mod._plan_brief(prompt, "generate", [], "", None, "Visual guidance", {})
    )

    sent = client.responses.create.call_args.kwargs
    assert sent["stream"] is True
    assert sent["max_output_tokens"] == 3000
    assert PROSE_STYLE_GUIDANCE in sent["instructions"]
    assert "Return JSON only" in sent["instructions"]
    assert json.loads(sent["input"])["request"] == prompt
    assert result == brief


def test_planner_receives_ordered_hints_without_storage_identifiers(monkeypatch):
    refs = [
        {
            "imageId": "private-id",
            "sessionId": "private-session",
            "userId": "private-user",
            "mimeType": "image/png",
        },
        {"imageId": "other-id"},
    ]
    parent = prepare(mode="edit", refs=refs, guidance="exact")
    client = _planner_stream(monkeypatch, _provisional_brief())
    result = prepare(mode="edit", refs=refs, parent=parent, use_model=True)
    sent = client.responses.create.call_args.kwargs["input"]
    payload = json.loads(sent)
    assert "private-" not in sent
    assert "other-id" not in sent
    assert payload["references"] == [
        {"index": 1, "mimeType": "image/png"},
        {"index": 2},
    ]
    assert payload["previous"]["originalPrompt"] == parent.originalPrompt
    assert result.inputImages == refs


def test_masked_edit_ignores_incompatible_animation_advice(monkeypatch):
    monkeypatch.setattr(
        mod,
        "_plan_brief",
        AsyncMock(
            return_value=ImageBrief(
                subject="wave", options=ImageOptions(output_format="gif", frame_count=4)
            )
        ),
    )
    result = prepare(mode="edit", has_mask=True, use_model=True)
    assert result.params.get("output_format", "png") == "png"
    assert "frame_count" not in result.params
    assert "wave" in result.prompt
    assert result.guidance == "assisted"


def test_disconnected_planner_never_uses_a_provisional_brief(monkeypatch):
    client = _planner_stream(monkeypatch, _provisional_brief())
    result = prepare(use_model=True, options={"quality": "high"})
    client.responses.create.assert_awaited_once()
    assert result.guidance == "fallback"
    assert result.warning
    assert result.params["quality"] == "high"
    assert result.originalPrompt in result.prompt
    assert "provisional" not in result.prompt


def test_create_and_chat_render_the_same_brief_once(monkeypatch):
    brief = ImageBrief(
        medium="watercolor", subject="bird", options=ImageOptions(quality="high")
    )
    planner = AsyncMock(return_value=brief)
    monkeypatch.setattr(mod, "_plan_brief", planner)
    create = prepare(use_model=True)
    chat = prepare(brief=brief)
    assert create.prompt == chat.prompt
    assert create.params == chat.params == {"quality": "high"}
    assert create.skillVersion == chat.skillVersion
    assert "photorealistic" not in create.prompt
    assert "every face" not in create.prompt
    planner.assert_awaited_once()


def test_create_and_chat_protect_all_faces_on_edits_and_allow_targeted_changes(
    monkeypatch,
):
    refs = [{"imageId": "group"}, {"imageId": "backdrop"}]
    brief = ImageBrief(references=["group photo", "new background"], preserve=[])
    monkeypatch.setattr(mod, "_plan_brief", AsyncMock(return_value=brief))
    request = dict(mode="edit", prompt="Replace the background.", refs=refs)
    create = prepare(**request, use_model=True)
    chat = prepare(**request, brief=brief)
    assert create.prompt == chat.prompt
    assert "Keep every face" in create.prompt
    assert "expression" in create.prompt and "skin texture" in create.prompt

    prompt = "Make only the person on the left smile."
    followup = prepare(mode="edit", prompt=prompt, refs=refs[:1], parent=create)
    assert "only the facial changes explicitly requested" in followup.prompt
    assert followup.prompt.endswith(prompt)
    assert followup.originalPrompt == prompt


def test_sunburst_accepts_extended_quality_levels():
    assert prepare(options={"quality": "xhigh"}).params["quality"] == "xhigh"
    assert prepare(options={"quality": "max"}).params["quality"] == "max"


def test_gif_options_keep_small_frames_and_normalize_timing_and_transport():
    result = prepare(
        guidance="exact",
        options={
            "output_format": "gif",
            "frame_count": 3,
            "frame_duration_ms": 125,
            "size": "256x256",
            "stream": True,
            "partial_images": 2,
            "output_compression": 70,
            "prompt_rewriter": True,
        },
    )
    assert result.params == {
        "quality": "medium",
        "output_format": "gif",
        "frame_count": 3,
        "frame_duration_ms": 130,
        "size": "256x256",
    }
    edit = prepare(mode="edit", guidance="exact", parent=result)
    assert edit.params == result.params
    still = prepare(guidance="exact", parent=result, options={"output_format": "png"})
    assert still.params == {"quality": "medium", "output_format": "png"}


@pytest.mark.parametrize(
    "options",
    [
        {"output_format": "gif", "frame_count": 1},
        {"output_format": "gif", "frame_count": 65},
        {"output_format": "gif", "frame_duration_ms": 19},
        {"output_format": "gif", "frame_duration_ms": 2001},
        {"output_format": "gif", "background": "transparent"},
        {"output_format": "gif", "size": "257x256"},
        {"output_format": "png", "frame_count": 3},
        {"frame_duration_ms": 200},
    ],
)
def test_invalid_animation_settings_are_rejected(options):
    with pytest.raises(ValueError):
        prepare(options=options)


def test_gif_edits_preserve_animation_options_with_edit_specific_frame_limit():
    assert (
        prepare(
            mode="edit", options={"output_format": "gif", "frame_count": 16}
        ).params["frame_count"]
        == 16
    )
    with pytest.raises(ValueError, match="2-16"):
        prepare(mode="edit", options={"output_format": "gif", "frame_count": 17})
    with pytest.raises(ValueError, match="Sunburst"):
        mod.normalize_image_options(
            "gpt-image-2.5-sunburst", {"output_format": "gif"}, "generate"
        )


def test_preparation_failure_preserves_request_and_explicit_constraints(monkeypatch):
    monkeypatch.setattr(mod, "_plan_brief", AsyncMock(side_effect=TimeoutError))
    result = prepare(
        mode="edit",
        prompt="Make the coat blue",
        preserve="face and pose",
        use_model=True,
    )
    assert result.guidance == "fallback"
    assert result.warning
    assert "Make the coat blue" in result.prompt
    assert "face and pose" in result.prompt
    assert "Keep every face" in result.prompt


def test_reference_order_and_literal_lettering_are_preserved():
    refs = [{"imageId": "product"}, {"imageId": "style"}]
    result = prepare(
        mode="edit",
        prompt='Use Image 2 styling, label it "Acme®".',
        refs=refs,
        brief=ImageBrief(
            references=["product photo", "style reference"], exact_text=["Acme®"]
        ),
    )
    assert result.inputImages == refs
    assert result.prompt.index("Image 1: product photo") < result.prompt.index(
        "Image 2: style reference"
    )
    assert '"Acme®"' in result.prompt
    assert result.prompt.endswith(result.originalPrompt)


def test_bad_agent_reference_indexing_is_rejected():
    with pytest.raises(ValueError, match="Reference descriptions"):
        prepare(refs=[{"imageId": "one"}], brief=ImageBrief(references=["one", "two"]))


def test_invalid_planner_reference_indexing_falls_back(monkeypatch):
    monkeypatch.setattr(
        mod, "_plan_brief", AsyncMock(return_value=ImageBrief(references=["invented"]))
    )
    assert prepare(use_model=True).guidance == "fallback"


def test_latest_request_can_replace_inherited_constraints_and_settings():
    parent = ImageContext(
        originalPrompt="A red coat",
        prompt="old prompt",
        guidance="assisted",
        brief=ImageBrief(preserve=["red coat", "identity"], exact_text=["OLD"]),
        params={"background": "transparent", "quality": "high", "output_format": "png"},
    )
    result = prepare(
        mode="edit",
        prompt="Blue coat on an opaque background, remove the text",
        parent=parent,
        brief=ImageBrief(
            preserve=["identity"],
            exact_text=[],
            options=ImageOptions(background="opaque"),
        ),
        options={"quality": "low"},
    )
    assert result.brief.preserve == ["identity"]
    assert "red coat" not in result.prompt and '"OLD"' not in result.prompt
    assert result.params["quality"] == "low"
    assert result.params["background"] == "opaque"


def test_partial_followup_inherits_rules_but_not_the_previous_edit_or_batch():
    parent = ImageContext(
        originalPrompt="A character",
        prompt="old",
        guidance="assisted",
        brief=ImageBrief(
            medium="watercolor",
            preserve=["identity"],
            exact_text=["ACME"],
            changes=["red coat"],
        ),
        params={"quality": "high", "n": 4},
    )
    result = prepare(
        mode="edit",
        prompt="Make the lighting warmer",
        parent=parent,
        brief=ImageBrief(lighting="warmer"),
    )
    assert result.brief.medium == "watercolor"
    assert result.brief.preserve == ["identity"]
    assert result.brief.exact_text == ["ACME"]
    assert result.brief.changes == []
    assert "n" not in result.params


@pytest.mark.parametrize("size", ["1920x1080", "3841x2160", "512x512", "3840x1024"])
def test_invalid_sizes_rejected_before_optional_model(size, monkeypatch):
    planner = AsyncMock()
    monkeypatch.setattr(mod, "_plan_brief", planner)
    with pytest.raises(ValueError):
        prepare(options={"size": size}, use_model=True)
    planner.assert_not_called()


@pytest.mark.parametrize("model", ["gpt-image-2.5-sunburst", "gpt-image-2.6-sunburst"])
def test_api_normalization_omits_fidelity_and_preserves_alpha(model):
    result = mod.normalize_image_options(
        model,
        {
            "input_fidelity": "high",
            "size": "3840x2160",
            "background": "transparent",
            "output_format": "jpeg",
            "output_compression": 90,
            "moderation": "low",
        },
        "edit",
    )
    assert result == {
        "size": "3840x2160",
        "background": "transparent",
        "output_format": "png",
    }


@pytest.mark.parametrize("mode", ["generate", "edit"])
@pytest.mark.parametrize("complexity", ["low", "medium", "high"])
def test_complexity_overrides_brief_and_survives_followup(mode, complexity):
    context = prepare(
        mode=mode,
        brief=ImageBrief(options=ImageOptions(complexity="high")),
        options={"complexity": complexity, "quality": "max"},
    )
    assert context.params["complexity"] == complexity
    assert context.params["quality"] == "max"
    followup = prepare(mode="edit", parent=context, guidance="exact")
    assert followup.params["complexity"] == complexity


def test_complexity_defaults_to_provider_and_rejects_invalid_values(monkeypatch):
    assert "complexity" not in prepare(guidance="exact").params
    planner = AsyncMock()
    monkeypatch.setattr(mod, "_plan_brief", planner)
    with pytest.raises(ValueError, match="complexity"):
        prepare(options={"complexity": "auto"}, use_model=True)
    planner.assert_not_called()


@pytest.mark.parametrize("model", ["gpt-image-2.5-sunburst", "gpt-image-1.5"])
def test_legacy_provider_overrides_do_not_receive_complexity(model):
    assert mod.normalize_image_options(
        model, {"quality": "high", "complexity": "low"}, "generate"
    ) == {"quality": "high"}


def test_context_fetch_checks_owner_and_reads_metadata_only():
    context = prepare()
    redis = MagicMock()
    redis.execute_command.return_value = json.dumps(
        {".userId": "alice", ".imageContext": context.model_dump()}
    )
    assert asyncio.run(fetch_image_context(redis, {"imageId": "one"}, "bob")) is None
    assert (
        asyncio.run(fetch_image_context(redis, {"imageId": "one"}, "alice")) == context
    )
    assert redis.execute_command.call_args.args == (
        "JSON.GET",
        "generated:image:one",
        ".userId",
        ".imageContext",
    )


def test_create_route_returns_and_stores_prepared_context(monkeypatch):
    import importlib.util
    import sys
    from pathlib import Path

    import fastapi

    router = SimpleNamespace(post=lambda *args, **kwargs: lambda fn: fn)
    monkeypatch.setattr(fastapi, "APIRouter", lambda **kwargs: router)
    spec = importlib.util.spec_from_file_location(
        "image_api_guidance_test", Path(__file__).parents[1] / "image_api.py"
    )
    image_api = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, image_api)
    spec.loader.exec_module(image_api)

    monkeypatch.setattr(image_api, "_require_trusted_user", lambda *_: "alice")
    monkeypatch.setattr(
        image_api,
        "_config_for",
        lambda *_: ("gpt-image-2.6-sunburst", "test-key", None),
    )
    monkeypatch.setattr(image_api, "_get_client", lambda *_: object())
    generate = AsyncMock(
        return_value=[SimpleNamespace(b64_json="aW1n", mime_type="image/png")]
    )
    storage = AsyncMock(return_value=["output"])
    monkeypatch.setattr(image_api, "generate_images", generate)
    monkeypatch.setattr(image_api, "_store_results", storage)
    monkeypatch.setattr(
        mod, "_plan_brief", AsyncMock(return_value=ImageBrief(subject="bird"))
    )
    result = asyncio.run(
        image_api.generate(image_api.GenerateRequest(prompt="A bird", quality="max"))
    )
    assert result.imageContext.originalPrompt == "A bird"
    assert generate.call_args.kwargs["prompt"] == result.imageContext.prompt
    assert generate.call_args.kwargs["quality"] == "max"
    assert storage.call_args.kwargs["image_context"] == result.imageContext


def test_stream_completion_retains_prepared_context(monkeypatch):
    import image_api
    from nat_helpers.openai_images import ImageResult, ImageStreamEvent

    context = prepare()
    storage = AsyncMock(return_value="output")
    monkeypatch.setattr(image_api, "_store_result", storage)

    async def run():
        async def events():
            yield ImageStreamEvent(ImageResult("aW1n"), partial=False)

        return [
            chunk
            async for chunk in image_api._stream_stored_images(
                events(),
                prompt=context.prompt,
                source="test",
                user_id="alice",
                session_id="session",
                model="gpt-image-2.6-sunburst",
                image_context=context,
            )
        ]

    chunks = asyncio.run(run())
    completed = json.loads(chunks[0].split("data: ", 1)[1])
    assert completed["imageContext"] == context.model_dump()
    assert storage.call_args.kwargs["image_context"] == context


def test_chat_runtime_schema_options_description_and_no_second_model_call(monkeypatch):
    from visual_media import visual_media_function as visual

    planner = AsyncMock(side_effect=AssertionError("chat must not call planner"))
    monkeypatch.setattr(mod, "_plan_brief", planner)
    monkeypatch.setattr(visual, "resolve_authenticated_user_id", lambda: "alice")
    monkeypatch.setattr(visual.AsyncOpenAI.return_value, "close", AsyncMock())
    generate = AsyncMock(
        return_value=[SimpleNamespace(b64_json="aW1n", mime_type="image/png")]
    )
    monkeypatch.setattr(visual, "generate_images", generate)
    storage = AsyncMock(return_value="output")
    monkeypatch.setattr(visual, "store_image_in_redis", storage)

    async def run():
        generator = visual.visual_media_function(
            visual.VisualMediaFunctionConfig(
                generation_api_key="test-key", description="Source-only rules."
            ),
            MagicMock(),
        )
        info = await generator.__anext__()
        try:
            assert "Source-only rules." in info.description
            assert "image-creation" in info.description
            assert "options" in info.input_schema.model_json_schema()["properties"]
            return await info.fn(
                operation="generate",
                prompt="Four logo ideas",
                brief={"subject": "logo", "medium": "flat vector-like design"},
                options={"n": 4, "background": "transparent", "quality": "max"},
            )
        finally:
            await generator.aclose()

    assert "output" in asyncio.run(run())
    assert generate.call_args.kwargs["n"] == 4
    assert generate.call_args.kwargs["quality"] == "auto"
    assert generate.call_args.kwargs["output_format"] == "png"
    assert (
        storage.call_args.kwargs["image_context"]["originalPrompt"] == "Four logo ideas"
    )
    planner.assert_not_called()


def _parent(params, **brief):
    return ImageContext(
        originalPrompt="A looping animation",
        prompt="old",
        guidance="assisted",
        brief=ImageBrief(**brief),
        params=params,
    )


@pytest.mark.parametrize(
    ("parent_params", "request_kwargs", "expected"),
    [
        # A brief that chooses a still format drops inherited animation and
        # the small GIF frame size, as explicit options already did.
        (
            {"output_format": "gif", "frame_count": 12, "size": "512x512"},
            {"brief": ImageBrief(options=ImageOptions(output_format="png"))},
            {"output_format": "png"},
        ),
        # Animating a transparent still cannot keep its alpha background.
        (
            {"output_format": "png", "background": "transparent"},
            {"options": {"output_format": "gif"}},
            {"output_format": "gif"},
        ),
        # A transparent background requests a still asset, so an inherited
        # animation yields instead of rejecting the user's only choice.
        (
            {"output_format": "gif", "frame_count": 12, "size": "512x512"},
            {"options": {"background": "transparent"}},
            {"background": "transparent", "output_format": "png"},
        ),
        # A long generated animation edits at the image-to-GIF frame limit.
        (
            {"output_format": "gif", "frame_count": 40},
            {},
            {"output_format": "gif", "frame_count": 16},
        ),
    ],
)
def test_inherited_settings_yield_to_the_current_request(
    parent_params, request_kwargs, expected
):
    result = prepare(
        mode="edit",
        prompt="Continue from this image",
        parent=_parent({"quality": "medium", **parent_params}),
        **request_kwargs,
    )
    for key in ("frame_count", "frame_duration_ms", "size", "background"):
        if key not in expected:
            assert key not in result.params, key
    assert result.params | expected == result.params


def test_unsupported_planner_settings_cannot_block_the_request(monkeypatch):
    monkeypatch.setattr(
        mod,
        "_plan_brief",
        AsyncMock(
            return_value=ImageBrief(
                scene="a looping wave",
                options=ImageOptions(output_format="gif", frame_count=24),
            )
        ),
    )
    result = prepare(mode="edit", prompt="Animate the wave", use_model=True)
    assert "a looping wave" in result.prompt
    assert "frame_count" not in result.params
    # Explicit invalid settings still fail with an actionable message.
    with pytest.raises(ValueError, match="2-16"):
        prepare(
            mode="edit",
            prompt="Animate the wave",
            options={"output_format": "gif", "frame_count": 24},
        )
