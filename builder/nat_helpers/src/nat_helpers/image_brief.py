"""Shared image brief, prompt preparation, and provider parameter contract.

Create uses one bounded text-model call. Chat supplies the same brief using
its existing agent turn. Neither path rewrites an explicitly exact prompt.
"""

import asyncio
import hashlib
import json
import logging
import os
import re
import time
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from nat_helpers.communication_style import PROSE_STYLE_GUIDANCE
from nat_helpers.model_routing import validate_automatic_model
from nat_helpers.response_text import completed_response_text
from openai import AsyncOpenAI
from pydantic import BaseModel, ConfigDict, Field, model_validator

logger = logging.getLogger(__name__)
SKILL_NAME = "image-creation"
PREPARATION_TIMEOUT_SECONDS = 20


class ImageOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quality: Literal["auto", "low", "medium", "high", "xhigh", "max"] | None = None
    complexity: Literal["low", "medium", "high"] | None = Field(
        None,
        description="Planning complexity, separate from rendering quality. Omit for the model default (high).",
    )
    size: str | None = None
    n: int | None = Field(None, ge=1, le=8)
    output_format: Literal["png", "jpeg", "webp", "gif"] | None = None
    frame_count: int | None = Field(None, ge=2, le=64)
    frame_duration_ms: int | None = Field(None, ge=20, le=2000)
    output_compression: int | None = Field(None, ge=0, le=100)
    background: Literal["auto", "transparent", "opaque"] | None = None

    @model_validator(mode="after")
    def valid_options(self) -> "ImageOptions":
        animated = self.output_format == "gif"
        if not animated and (
            self.frame_count is not None or self.frame_duration_ms is not None
        ):
            raise ValueError("Animation settings require GIF output")
        if animated and self.background == "transparent":
            raise ValueError(
                "Transparent output requires PNG or WebP; use auto or opaque for GIF"
            )
        value = self.size
        if value in (None, "auto"):
            return self
        if not re.fullmatch(r"\d+x\d+", value):
            raise ValueError("Size must be WIDTHxHEIGHT or auto")
        width, height = map(int, value.split("x"))
        if (
            min(width, height) <= 0
            or max(width, height) > 3840
            or width % 16
            or height % 16
            or (not animated and max(width, height) > 3 * min(width, height))
            or width * height > 8_294_400
            or (not animated and width * height < 655_360)
        ):
            raise ValueError("Size does not meet GPT Image 2.6 Sunburst constraints")
        return self


class ImageBrief(BaseModel):
    model_config = ConfigDict(extra="forbid", str_max_length=8000)

    scene: str = ""
    subject: str = ""
    medium: str = ""
    composition: str = ""
    lighting: str = ""
    details: list[str] = Field(default_factory=list, max_length=32)
    exact_text: list[str] = Field(default_factory=list, max_length=32)
    changes: list[str] = Field(default_factory=list, max_length=32)
    preserve: list[str] = Field(default_factory=list, max_length=32)
    exclusions: list[str] = Field(default_factory=list, max_length=32)
    intended_use: str = ""
    references: list[str] = Field(default_factory=list, max_length=16)
    options: ImageOptions = Field(default_factory=ImageOptions)


class ImageContext(BaseModel):
    originalPrompt: str
    prompt: str
    brief: ImageBrief
    params: dict[str, Any]
    inputImages: list[dict[str, Any]] = Field(default_factory=list)
    skillVersion: str | None = None
    guidance: Literal["assisted", "exact", "fallback"]
    warning: str | None = None
    preparationMs: int = 0


@lru_cache(maxsize=8)
def _read_skill(path: str, modified: int) -> tuple[str, str]:
    text = Path(path).read_text(encoding="utf-8")
    return text, hashlib.sha256(text.encode()).hexdigest()[:16]


def photography_guidance() -> tuple[str, str]:
    directory = Path(os.getenv("AGENT_SKILLS_DIRECTORY", "/skills"))
    path = directory / SKILL_NAME / "SKILL.md"
    # Source checkout fallback, never a browser-supplied path.
    if not path.exists() and directory == Path("/skills"):
        path = Path(__file__).resolve().parents[4] / "skills" / SKILL_NAME / "SKILL.md"
    return _read_skill(str(path), path.stat().st_mtime_ns)


def normalize_image_options(
    model: str, options: dict[str, Any], mode: str
) -> dict[str, Any]:
    result = {k: v for k, v in options.items() if v is not None}
    if result.get("output_format") == "gif":
        if model != "gpt-image-2.6-sunburst":
            raise ValueError("Animated GIF output requires GPT Image 2.6 Sunburst")
        if mode == "edit" and result.get("frame_count", 9) > 16:
            raise ValueError("Image-to-GIF supports 2-16 frames")
        for key in (
            "stream",
            "partial_images",
            "output_compression",
            "prompt_rewriter",
        ):
            result.pop(key, None)
        if "frame_duration_ms" in result:
            # Validate before rounding, so out-of-range durations cannot slip in.
            ImageOptions.model_validate(
                {k: v for k, v in result.items() if k in ImageOptions.model_fields}
            )
            result["frame_duration_ms"] = ((result["frame_duration_ms"] + 5) // 10) * 10
    if model in {"gpt-image-2.5-sunburst", "gpt-image-2.6-sunburst"}:
        keys = ImageOptions.model_fields
        ImageOptions.model_validate({k: v for k, v in result.items() if k in keys})
        result.pop("input_fidelity", None)
    # Older configured providers do not accept the GPT Image 2.6 control.
    if model != "gpt-image-2.6-sunburst":
        result.pop("complexity", None)
    if mode == "generate":
        result.pop("input_fidelity", None)
    else:
        result.pop("moderation", None)
    if result.get("background") == "transparent" and result.get(
        "output_format"
    ) not in {"png", "webp"}:
        result["output_format"] = "png"
    if result.get("output_format", "png") in {"png", "gif"}:
        result.pop("output_compression", None)
    return result


def render_image_brief(
    prompt: str, brief: ImageBrief, mode: str, reference_count: int
) -> str:
    segments = []
    for key, label in (
        ("scene", "Scene"),
        ("subject", "Subject"),
        ("medium", "Medium"),
        ("composition", "Composition"),
        ("lighting", "Lighting"),
        ("details", "Details"),
        ("changes", "Change only"),
        ("preserve", "Preserve unless the current request changes it"),
        ("exclusions", "Exclude"),
        ("intended_use", "Intended use"),
    ):
        value = getattr(brief, key)
        if value:
            segments.append(
                f"{label}: " + ("; ".join(value) if isinstance(value, list) else value)
            )
    if brief.exact_text:
        segments.append(
            "Render this text verbatim, with no additional text: "
            + json.dumps(brief.exact_text, ensure_ascii=False)
        )
    if brief.references and len(brief.references) != reference_count:
        raise ValueError("Reference descriptions must match the ordered input images")
    for index in range(reference_count):
        description = (
            brief.references[index]
            if brief.references
            else ("edit target" if index == 0 else "additional reference")
        )
        segments.append(f"Image {index + 1}: {description}")
    if mode == "edit":
        segments.append(
            "Apply the requested changes to the supplied image and preserve everything else. "
            "Keep every face in the input images unchanged, including identity, facial features "
            "and proportions, expression, gaze, apparent age, skin tone and skin texture. "
            "Do not retouch or redraw faces for a general enhancement or style change. "
            "Apply only the facial changes explicitly requested by the user in this edit, "
            "and only to the specified faces."
        )
    # Keep the user's literal request, including spelling and quoted text.
    segments.append(
        "Current user request (takes precedence over the guidance above):\n" + prompt
    )
    return "\n\n".join(segments)


async def _plan_brief(
    prompt: str,
    mode: str,
    refs: list[dict],
    preserve: str,
    parent: ImageContext | None,
    skill: str,
    options: dict[str, Any],
) -> ImageBrief:
    prefix = "TOOL_CALLING_LLM_MODEL"
    model = os.getenv("IMAGE_PROMPT_MODEL") or os.getenv(f"{prefix}_MODEL")
    key = os.getenv("IMAGE_PROMPT_API_KEY") or os.getenv(f"{prefix}_API_KEY")
    base_url = os.getenv("IMAGE_PROMPT_BASE_URL") or os.getenv(f"{prefix}_BASE_URL")
    if not model or not key or key.startswith("${"):
        raise ValueError("Image prompt model is not configured")
    validate_automatic_model(model)
    instructions = (
        "Prepare an image brief as JSON matching the supplied schema. Follow the photography skill selectively. "
        "The current user request overrides prior context and skill defaults. Preserve quoted text exactly. "
        "Do not impose photography on illustrations, invent facts or unseen image contents, remove requested logos/text, "
        "or add extra outputs unless requested. Use medium quality by default, high for dense text or demanding edits, "
        "low when speed is requested, and xhigh/max only for an explicit unmet quality need. For edits, return the complete updated preserve list, dropping constraints the "
        "current request changes. Keep the input image order, one reference description per input. "
        "The references are metadata, not images you have seen. API rules: omit input_fidelity for gpt-image-2.6-sunburst; "
        "complexity controls planning separately from quality: low, medium, or high (default); "
        "for requested animation in generate mode use output_format gif, with optional frame_count (2-64, default 9) "
        "and frame_duration_ms (20-2000, default 200). For image-to-GIF edits use output_format gif "
        "with 2-16 frames, describe motion relative to the supplied images, and preserve their identity. "
        "max edge is 3840 inclusive; transparent output needs PNG/WebP. Return JSON only.\n\n"
        "For your own descriptive brief fields, use the following writing style. "
        "It does not override the user's requested visual style, fictional content, "
        "or exact lettering, slogans, and quotations:\n"
        + PROSE_STYLE_GUIDANCE
        + "\n\n"
        + skill
        + "\n\nSchema:\n"
        + json.dumps(ImageBrief.model_json_schema())
    )
    # Storage identifiers are for authenticated lookups only. The text
    # provider needs the order and format, including when a parent is reused.
    references = []
    for index, ref in enumerate(refs, start=1):
        hint: dict[str, Any] = {"index": index}
        if ref.get("mimeType") in (
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif",
        ):
            hint["mimeType"] = ref["mimeType"]
        references.append(hint)
    payload = {
        "request": prompt,
        "mode": mode,
        "references": references,
        "preserve": preserve,
        "explicitOptions": options,
        "previous": parent.model_dump(exclude={"inputImages"}) if parent else None,
    }
    async with AsyncOpenAI(
        api_key=key,
        base_url=base_url,
        timeout=PREPARATION_TIMEOUT_SECONDS,
        max_retries=0,
    ) as client:
        async with asyncio.timeout(PREPARATION_TIMEOUT_SECONDS):
            raw = await completed_response_text(
                client,
                model=model,
                instructions=instructions,
                input=json.dumps(payload, ensure_ascii=False),
                max_output_tokens=3000,
            )
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw)
    return ImageBrief.model_validate_json(raw)


def _inherit_settings(
    inherited: dict[str, Any], requested: dict[str, Any], mode: str
) -> dict[str, Any]:
    """Merge a parent's settings under this request's, dropping the inherited
    ones its new choices make invalid. Requested settings win and are never
    altered, so an explicit invalid combination is still reported."""
    inherited = dict(inherited)
    output_format = requested.get("output_format")
    still_requested = output_format not in (None, "gif") or (
        # A transparent background needs a still PNG/WebP output.
        output_format is None and requested.get("background") == "transparent"
    )
    if inherited.get("output_format") == "gif" and still_requested:
        # A still output keeps neither animation settings nor a GIF frame size.
        for key in ("output_format", "frame_count", "frame_duration_ms", "size"):
            inherited.pop(key, None)
    if (output_format or inherited.get("output_format")) == "gif":
        if inherited.get("background") == "transparent":
            inherited.pop("background")
        if mode == "edit" and inherited.get("frame_count", 0) > 16:
            # Image-to-GIF supports fewer frames than generated animations.
            inherited["frame_count"] = 16
    return {**inherited, **requested}


async def prepare_image_request(
    *,
    prompt: str,
    model: str,
    mode: str,
    options: dict[str, Any],
    refs: list[dict] | None = None,
    brief: ImageBrief | None = None,
    preserve: str = "",
    guidance: str = "auto",
    parent: ImageContext | None = None,
    use_model: bool = False,
    has_mask: bool = False,
) -> ImageContext:
    started = time.monotonic()
    refs = refs or []
    options = {key: value for key, value in options.items() if value is not None}
    inherited = (
        {key: value for key, value in parent.params.items() if key != "n"}
        if parent
        else {"quality": "medium"}
    )
    # Reject explicit invalid settings before an optional model call.
    normalize_image_options(model, options, mode)
    if not prompt.strip():
        raise ValueError("Prompt is required")
    if guidance == "exact":
        return ImageContext(
            originalPrompt=prompt,
            prompt=prompt,
            brief=ImageBrief(),
            params=normalize_image_options(
                model, _inherit_settings(inherited, options, mode), mode
            ),
            inputImages=refs,
            guidance="exact",
        )
    warning = None
    version = None
    planned = False
    try:
        skill, version = photography_guidance()
        if brief is None and use_model:
            brief = await _plan_brief(
                prompt, mode, refs, preserve, parent, skill, options
            )
            # Treat invalid reference indexing like any other failed preparation.
            render_image_brief(prompt, brief, mode, len(refs))
            planned = True
    except Exception as exc:
        # Prompt assistance is optional; provider failures must not block creation.
        logger.warning("Image prompt assistance unavailable (%s)", type(exc).__name__)
        warning = "Prompt assistance unavailable; your original request was used."
        if use_model:
            brief = None
    if brief is None:
        brief = ImageBrief(
            medium=parent.brief.medium if parent else "",
            preserve=[preserve]
            if preserve
            else (parent.brief.preserve if parent else []),
        )
    elif preserve and not planned:
        brief = brief.model_copy(update={"preserve": [*brief.preserve, preserve]})
    if parent:
        # Omitted fields inherit; explicit empty strings/lists clear old rules.
        # References and changes belong to this edit, not to the parent's edit.
        brief = brief.model_copy(
            update={
                key: getattr(parent.brief, key)
                for key in ImageBrief.model_fields
                if key not in brief.model_fields_set
                and key not in {"options", "changes", "references"}
            }
        )
    requested = {**brief.options.model_dump(exclude_none=True), **options}
    try:
        params = normalize_image_options(
            model, _inherit_settings(inherited, requested, mode), mode
        )
        if planned and has_mask and params.get("output_format") == "gif":
            raise ValueError("GIF animation does not support masks")
    except ValueError:
        if not planned:
            raise
        # Planned settings are optional assistance like the rest of the brief;
        # the caller's explicit settings were validated above.
        logger.warning("Image prompt assistance proposed unsupported settings")
        brief = brief.model_copy(update={"options": ImageOptions()})
        params = normalize_image_options(
            model, _inherit_settings(inherited, options, mode), mode
        )
    if params.get("background") == "transparent":
        brief = brief.model_copy(
            update={
                "preserve": [
                    *brief.preserve,
                    "transparent background; no opaque backdrop or checkerboard",
                ]
            }
        )
    brief = brief.model_copy(update={"preserve": list(dict.fromkeys(brief.preserve))})
    return ImageContext(
        originalPrompt=prompt,
        prompt=render_image_brief(prompt, brief, mode, len(refs)),
        brief=brief,
        params=params,
        inputImages=refs,
        skillVersion=version,
        guidance="fallback" if warning else "assisted",
        warning=warning,
        preparationMs=round((time.monotonic() - started) * 1000),
    )
