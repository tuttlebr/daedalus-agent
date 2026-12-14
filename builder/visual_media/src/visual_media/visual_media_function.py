import asyncio
import json
import logging
import os
import re
from typing import Any, Literal

import httpx
import redis
from daedalus_runtime.tools import (
    ToolConfig,
    ToolDefinition,
    ToolRegistry,
    register_tool,
)
from nat_helpers.communication_style import COMMUNICATION_STYLE_GUIDANCE
from nat_helpers.content_credentials import ContentCredentialsError
from nat_helpers.identity import resolve_authenticated_user_id
from nat_helpers.image_brief import ImageBrief, ImageOptions, prepare_image_request
from nat_helpers.image_edit_source import normalize_edit_source
from nat_helpers.image_input_budget import (
    MAX_IMAGE_INPUTS,
    ImageInputBudget,
    image_reference_key,
)
from nat_helpers.image_utils import (
    fetch_image_context,
    fetch_image_from_redis,
    fetch_video_from_redis,
    parse_ref,
    store_image_in_redis,
)
from nat_helpers.openai_images import edit_images, generate_images
from nat_helpers.url_guard import UnsafeURLError, validate_public_url
from openai import AsyncOpenAI
from pydantic import BaseModel, ConfigDict, Field, ValidationError

logger = logging.getLogger(__name__)


IMAGE_GUIDANCE_DESCRIPTION = (
    "For an explicit image generation or editing request, first load "
    "image-creation using agent_skills_tool(operation='load_skill', "
    "skill_name='image-creation'), unless already loaded in this conversation. "
    "Keep prompt as the user's current request and supply a complete updated brief following the skill. "
    "Chat always uses automatic image quality. Use options for requested size, n, output_format, output_compression, and background. "
    "Text-to-GIF and image-to-GIF use output_format='gif', frame_count, and frame_duration_ms; image-to-GIF supports 2-16 frames. GIF inputs use only the first frame as a reference. "
    "The latest request overrides inherited context; clear obsolete preserve/exact_text constraints in the brief. "
    "Describe references in their input order. Never invent unseen image contents. "
    "Use guidance='exact' when the user asks to use their prompt verbatim. "
    "Image analysis does not require this skill. Do not generate images for source-only daily summaries. "
)


class VisualMediaFunctionConfig(ToolConfig, name="visual_media"):
    """Unified image generation, image editing, and media analysis tool."""

    description: str = Field(
        default="Unified visual media tool: generate, edit, or analyze images. Return image markdown URLs verbatim."
    )

    sandbox_tool: str | None = Field(
        None,
        description="Configured llm_sandbox tool used to render HTML for analysis.",
    )
    redis_url: str = Field(
        "redis://redis:6379",
        description="Redis connection URL for uploaded and generated media.",
    )
    image_api_key: str | None = Field(
        None,
        description="Fallback image API key. Falls back to OPENAI_API_KEY.",
    )
    image_api_endpoint: str | None = Field(
        None,
        description="Fallback OpenAI-compatible image API base URL.",
    )
    generation_api_key: str | None = Field(
        None,
        description="Generation API key. Falls back to image_api_key or OPENAI_API_KEY.",
    )
    generation_api_endpoint: str | None = Field(
        None,
        description="OpenAI-compatible generation API base URL.",
    )
    edit_api_key: str | None = Field(
        None,
        description="Image editing API key. Falls back to image_api_key or OPENAI_API_KEY.",
    )
    edit_api_endpoint: str | None = Field(
        None,
        description="OpenAI-compatible image editing API base URL.",
    )
    image_timeout: float = Field(300.0, description="Image API timeout in seconds.")
    generation_model: str = Field(
        "gpt-image-2.6-sunburst",
        description="Model used for text-to-image generation.",
    )
    edit_model: str = Field(
        "gpt-image-2.6-sunburst", description="Model used for image editing."
    )
    quality: Literal["low", "medium", "high", "xhigh", "max", "auto"] | None = Field(
        default="auto",
        description=(
            "Compatibility setting retained for standalone configs. Chat "
            "generation and editing always use automatic quality."
        ),
    )
    complexity: Literal["low", "medium", "high"] | None = Field(
        default=None,
        description="GPT Image 2.6 planning complexity; omitted by default (high).",
    )
    input_fidelity: Literal["low", "high"] | None = Field(
        default=None,
        description=(
            "Legacy image-edit fidelity setting retained for compatible models. "
            "It is omitted from GPT Image 2.6 Sunburst requests."
        ),
    )
    size: str | None = Field(
        default=None,
        description=(
            "Optional output size in pixels, e.g. '1024x1024', '1024x1536', "
            "'1536x1024', '2048x2048', '3840x2160', or 'auto'. Any size "
            "satisfying the model constraints (both edges multiple of 16, max "
            "edge <= 3840, aspect ratio <= 3:1) is accepted."
        ),
    )
    n: int | None = Field(
        default=None,
        ge=1,
        le=8,
        description="Optional number of variations to produce (1-8).",
    )
    moderation: Literal["auto", "low"] | None = Field(
        default=None,
        description="Optional content moderation strictness. 'auto' is standard; 'low' is less restrictive.",
    )
    output_format: Literal["png", "jpeg", "webp", "gif"] | None = Field(
        default=None,
        description="Optional output file format. GIF animates text or source images; JPEG is faster than PNG.",
    )
    frame_count: int | None = Field(None, ge=2, le=64)
    frame_duration_ms: int | None = Field(None, ge=20, le=2000)
    output_compression: int | None = Field(
        default=None,
        ge=0,
        le=100,
        description="Optional compression level 0-100 for jpeg/webp outputs (ignored for png).",
    )
    background: Literal["auto", "transparent", "opaque"] | None = Field(
        default=None,
        description=(
            "Default output background. GPT Image 2.6 Sunburst supports transparent "
            "backgrounds with PNG or WebP output."
        ),
    )
    user: str | None = Field(
        default=None, description="Optional end-user identifier for image API calls."
    )
    comprehension_api_endpoint: str = Field(
        "http://localhost:8000",
        description="OpenAI-compatible VLM API base URL.",
    )
    comprehension_api_key: str | None = Field(
        None,
        description="VLM API key. Falls back to NVIDIA_API_KEY or not-used.",
    )
    comprehension_model: str = Field(
        "nvidia/NVIDIA-Nemotron-Nano-12B-v2",
        description="VLM model used for image/video comprehension.",
    )
    comprehension_timeout: float = Field(
        300.0, description="VLM API timeout in seconds."
    )


class VisualMediaInput(BaseModel):
    """LLM-facing visual-media input; request identity is intentionally absent."""

    model_config = ConfigDict(extra="forbid")

    operation: Literal["generate", "edit", "analyze"]
    prompt: str = Field(
        default="",
        description="The user's current image request, preserving their literal wording.",
    )
    brief: ImageBrief | None = Field(
        default=None,
        description="Complete image brief prepared with the loaded image-creation skill. The backend renders it without another model call.",
    )
    options: ImageOptions | None = None
    guidance: Literal["auto", "exact"] = "auto"
    imageRef: str | dict | list[dict] | None = Field(
        default=None,
        description=(
            "Stored image reference (object or JSON string) for edit/analyze. "
            'For staged HTML, analyze accepts {"sandboxHtml":"index.html","viewport":"desktop"} '
            "when a sandbox tool is configured. Viewport defaults to desktop or can be mobile. "
            "Analyze also accepts the exact /api/generated-image/{id} path or "
            "image Markdown returned by generate/edit."
        ),
    )
    image_url: str | None = Field(
        default=None,
        description=(
            "Public image URL for analyze, or the /api/generated-image/{id} "
            "path returned by generate/edit. App image references are loaded "
            "from storage using the authenticated request identity."
        ),
    )
    videoRef: str | dict | None = None
    video_url: str | None = None
    question: str = ""
    background: Literal["auto", "transparent", "opaque"] | None = Field(
        default=None,
        description=(
            "Optional generate/edit output background. Use 'transparent' "
            "when the user asks for an asset with a transparent background."
        ),
    )


def _configured_key(value: str | None, env_name: str) -> str:
    configured = (value or "").strip()
    if configured.startswith("${") and configured.endswith("}"):
        configured = ""
    return configured or os.getenv(env_name, "")


def _chat_completions_url(base_url: str) -> str:
    base = base_url.rstrip("/")
    if base.endswith("/chat/completions"):
        return base
    return base + "/chat/completions"


def _generated_image_ref(value: str | None) -> dict | None:
    """Recognize only the local image route emitted by generate/edit.

    This is a storage reference, never a URL to fetch. Keep the ID syntax in
    sync with the frontend generated-image route; arbitrary relative paths and
    absolute URLs must still go through the public URL guard.
    """
    if not value:
        return None
    value = value.strip()
    markdown = re.fullmatch(r"!\[[^\]\r\n]*\]\(([^\s()]+)\)", value)
    if markdown:
        value = markdown.group(1)
    match = re.fullmatch(r"/api/generated-image/([a-fA-F0-9-]+)", value)
    if match:
        return {"imageId": match.group(1), "sessionId": "generated"}
    return None


def _validate_analyze_url(url: str | None) -> str | None:
    """Reject caller-supplied analyze URLs that target non-public hosts.

    The VLM server fetches ``image_url``/``video_url`` server-side, so an
    internal/metadata target is an SSRF vector. Returns an ``Error: ...`` string
    on rejection (the agent consumes the text) or ``None`` when the URL is safe
    (or absent — ref-based inputs are validated by their own Redis scoping).
    """
    if not url:
        return None
    try:
        validate_public_url(url)
    except UnsafeURLError as exc:
        logger.warning("Rejected unsafe analyze URL: %s", exc)
        return f"Error: media URL is not allowed: {exc}"
    return None


def _ref_requires_user_id(media_ref: str | dict | list[dict] | None) -> bool:
    parsed = parse_ref(media_ref) if isinstance(media_ref, str) else media_ref
    if isinstance(parsed, list):
        return any(_ref_requires_user_id(item) for item in parsed)
    return isinstance(parsed, dict) and bool((parsed.get("userId") or "").strip())


def _validated_user_id(
    media_ref: str | dict | list[dict] | None,
    user_id: str | None,
) -> tuple[str | None, str | None]:
    expected = (user_id or "").strip()
    if _ref_requires_user_id(media_ref) and not expected:
        return (
            None,
            "Error: user_id is required for uploaded user-scoped media. "
            "The backend must supply an authenticated request identity.",
        )
    return (expected or None, None)


def _invalid_request(exc: ValueError) -> str:
    """Report a cross-field option or brief rule the model can correct, as
    Create does. These messages describe the request, not the provider."""
    if isinstance(exc, ValidationError):
        detail = "; ".join(
            str(error["msg"]).removeprefix("Value error, ") for error in exc.errors()
        )
    else:
        detail = str(exc)
    return f"Error: invalid image request: {detail}"


async def analyze_content(
    config: VisualMediaFunctionConfig,
    client: httpx.AsyncClient,
    media_content: dict[str, Any] | None,
    question: str,
    render_summary: str = "",
) -> str:
    """Analyze an internally resolved frame or media item without exposing its bytes."""
    is_video = media_content is not None and media_content.get("type") == "video_url"
    payload = {
        "model": config.comprehension_model,
        "messages": [
            {
                "role": "system",
                "content": ("/no_think" if is_video else "/think")
                + "\n\n"
                + COMMUNICATION_STYLE_GUIDANCE
                + "\n\nBase visual analysis on the supplied media. Distinguish "
                "visible observations from interpretation and explain when "
                "unreadable or missing detail limits the answer. Do not infer "
                "business outcomes, causality, or current operational health "
                "from appearance alone.",
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": f"{question}\n{render_summary}"
                        if render_summary
                        else question,
                    },
                    media_content,
                ],
            },
        ],
    }

    response = await client.post(
        _chat_completions_url(config.comprehension_api_endpoint),
        json=payload,
    )
    response.raise_for_status()
    data = response.json()
    choices = data.get("choices", [])
    if choices:
        content = choices[0].get("message", {}).get("content", "")
        if content:
            return f"{content}\n\n{render_summary}" if render_summary else content
    return "Error: Unexpected response format from the Vision Language Model."


@register_tool(config_type=VisualMediaFunctionConfig)
async def visual_media_function(
    config: VisualMediaFunctionConfig, builder: ToolRegistry
):  # noqa: ARG001
    redis_client = redis.from_url(config.redis_url, decode_responses=False)
    image_clients: dict[str, AsyncOpenAI] = {}
    vlm_client: httpx.AsyncClient | None = None

    def _get_image_client(operation: str) -> AsyncOpenAI:
        if operation not in image_clients:
            if operation == "generate":
                endpoint = config.generation_api_endpoint or config.image_api_endpoint
                key_value = config.generation_api_key or config.image_api_key
            else:
                endpoint = config.edit_api_endpoint or config.image_api_endpoint
                key_value = config.edit_api_key or config.image_api_key

            api_key = _configured_key(key_value, "OPENAI_API_KEY")
            if not api_key:
                raise ValueError(
                    f"Image API key is required for {operation} operation."
                )
            kwargs: dict[str, Any] = {
                "api_key": api_key,
                "timeout": config.image_timeout,
            }
            if endpoint:
                kwargs["base_url"] = endpoint
            image_clients[operation] = AsyncOpenAI(**kwargs)
        return image_clients[operation]

    def _get_vlm_client() -> httpx.AsyncClient:
        nonlocal vlm_client
        if vlm_client is None:
            api_key = (
                _configured_key(config.comprehension_api_key, "NVIDIA_API_KEY")
                or "not-used"
            )
            vlm_client = httpx.AsyncClient(
                timeout=config.comprehension_timeout,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
            )
        return vlm_client

    def _image_options(options: ImageOptions | None, background: str | None) -> dict:
        defaults = {key: getattr(config, key) for key in ImageOptions.model_fields}
        defaults.update(
            moderation=config.moderation,
            input_fidelity=config.input_fidelity,
            user=config.user,
        )
        defaults = {key: value for key, value in defaults.items() if value is not None}
        defaults.update(options.model_dump(exclude_none=True) if options else {})
        if background is not None:
            defaults["background"] = background
        # Chat intentionally delegates the quality/latency tradeoff to
        # Sunburst. Create calls the shared Image API routes directly and can
        # still send any supported explicit quality setting.
        defaults["quality"] = "auto"
        return defaults

    async def _generate(
        prompt: str,
        user_id: str | None,
        background: Literal["auto", "transparent", "opaque"] | None,
        brief: ImageBrief | None,
        options: ImageOptions | None,
        guidance: str,
    ) -> str:
        if not prompt or not prompt.strip():
            return "Error: prompt is required for operation='generate'."
        owner_user_id = (user_id or "").strip()
        if not owner_user_id:
            return "Error: authenticated request identity is required for generation."

        try:
            context = await prepare_image_request(
                prompt=prompt,
                model=config.generation_model,
                mode="generate",
                options=_image_options(options, background),
                brief=brief,
                guidance=guidance,
            )
        except ValueError as exc:
            return _invalid_request(exc)
        results = await generate_images(
            _get_image_client("generate"),
            model=config.generation_model,
            prompt=context.prompt,
            **context.params,
        )
        refs = []
        for result in results:
            image_id = await store_image_in_redis(
                redis_client,
                result.b64_json,
                result.mime_type,
                context.prompt,
                image_context=context.model_dump(),
                source="visual_media.generate",
                user_id=owner_user_id,
            )
            refs.append(f"![Generated image](/api/generated-image/{image_id})")
        return "\n".join(refs) if refs else "Error: No image was returned."

    async def _edit(
        prompt: str,
        imageRef: str | dict | list[dict] | None,
        user_id: str | None,
        background: Literal["auto", "transparent", "opaque"] | None,
        brief: ImageBrief | None,
        options: ImageOptions | None,
        guidance: str,
    ) -> str:
        if not prompt or not prompt.strip():
            return "Error: prompt is required for operation='edit'."
        if isinstance(imageRef, str):
            try:
                imageRef = json.loads(imageRef)
            except json.JSONDecodeError:
                return f"Error: Could not parse imageRef: {imageRef}"
        if isinstance(imageRef, dict):
            image_refs = [imageRef]
        elif isinstance(imageRef, list):
            image_refs = imageRef
        else:
            return "Error: imageRef is required for operation='edit'."
        if not image_refs:
            return "Error: imageRef is required for operation='edit'."
        if len(image_refs) > MAX_IMAGE_INPUTS:
            return f"Error: at most {MAX_IMAGE_INPUTS} input images are supported."

        expected_user_id, user_error = _validated_user_id(image_refs, user_id)
        if user_error:
            return user_error

        source_files: list[tuple[str, bytes, str]] = []
        budget = ImageInputBudget()
        source_cache: dict[str, tuple[bytes, str, str]] = {}
        for idx, ref in enumerate(image_refs):
            cache_key = image_reference_key(ref)
            if cache_key in source_cache:
                image_bytes, mime_type, extension = source_cache[cache_key]
                try:
                    budget.add_part(image_bytes)
                except ValueError as exc:
                    return f"Error: {exc}"
                source_files.append(
                    (f"image_{idx}.{extension}", image_bytes, mime_type)
                )
                continue
            image_base64, mime_type_or_error = await fetch_image_from_redis(
                redis_client,
                ref,
                expected_user_id=expected_user_id,
                prefer_vlm_data=False,
                prefer_edit_data=True,
            )
            if image_base64 is None:
                return f"Error fetching image {idx + 1}: {mime_type_or_error}"
            try:
                image_bytes = budget.decode(image_base64)
                # Decode and re-encode every source as Create does: stored
                # MIME types can be wrong, and MPO or animated containers
                # (GIF inputs use their first frame) would reach the provider.
                image_bytes, mime_type, extension = await asyncio.to_thread(
                    normalize_edit_source, image_bytes
                )
                budget.add_part(image_bytes)
            except (ValueError, TypeError) as exc:
                logger.warning("Failed to decode image %d: %s", idx + 1, exc)
                return f"Error: image {idx + 1}: {exc}"
            source_cache[cache_key] = (image_bytes, mime_type, extension)
            source_files.append((f"image_{idx}.{extension}", image_bytes, mime_type))

        parent = await fetch_image_context(
            redis_client, image_refs[0], expected_user_id
        )
        try:
            context = await prepare_image_request(
                prompt=prompt,
                model=config.edit_model,
                mode="edit",
                refs=image_refs,
                options=_image_options(options, background),
                brief=brief,
                guidance=guidance,
                parent=parent,
            )
        except ValueError as exc:
            return _invalid_request(exc)
        results = await edit_images(
            _get_image_client("edit"),
            model=config.edit_model,
            image=source_files[0] if len(source_files) == 1 else source_files,
            prompt=context.prompt,
            **context.params,
        )
        refs = []
        for result in results:
            image_id = await store_image_in_redis(
                redis_client,
                result.b64_json,
                result.mime_type,
                context.prompt,
                image_context=context.model_dump(),
                source="visual_media.edit",
                user_id=expected_user_id,
            )
            refs.append(f"![Edited image](/api/generated-image/{image_id})")
        return "\n".join(refs) if refs else "Error: No image was returned."

    async def _analyze(
        question: str,
        imageRef: str | dict | None,
        image_url: str | None,
        videoRef: str | dict | None,
        video_url: str | None,
        user_id: str | None,
    ) -> str:
        if not question or not question.strip():
            return "Error: question is required for operation='analyze'."

        parsed_image_ref = parse_ref(imageRef)
        parsed_video_ref = parse_ref(videoRef)
        if not (parsed_image_ref or image_url or parsed_video_ref or video_url):
            return (
                "Error: media is required for operation='analyze'. Provide imageRef, "
                "image_url, videoRef, or video_url."
            )

        # Hostname validation performs blocking DNS; keep it off the shared loop.
        url_error = await asyncio.to_thread(
            _validate_analyze_url, video_url
        ) or await asyncio.to_thread(_validate_analyze_url, image_url)
        if url_error:
            return url_error

        expected_user_id, user_error = _validated_user_id(
            parsed_video_ref or parsed_image_ref, user_id
        )
        if user_error:
            return user_error

        render_summary = ""
        media_content: dict[str, Any] | None = None
        if video_url:
            media_content = {"type": "video_url", "video_url": {"url": video_url}}
        elif parsed_video_ref:
            video_base64, mime_type_or_error = await fetch_video_from_redis(
                redis_client, parsed_video_ref, expected_user_id=expected_user_id
            )
            if video_base64 is None:
                return mime_type_or_error
            media_content = {
                "type": "video_url",
                "video_url": {
                    "url": f"data:{mime_type_or_error};base64,{video_base64}"
                },
            }
        elif image_url:
            media_content = {"type": "image_url", "image_url": {"url": image_url}}
        elif isinstance(parsed_image_ref, dict) and "sandboxHtml" in parsed_image_ref:
            if not config.sandbox_tool:
                return "Error: HTML review has no configured sandbox tool."
            if set(parsed_image_ref) - {"sandboxHtml", "viewport"} or not isinstance(
                parsed_image_ref["sandboxHtml"], str
            ):
                return "Error: supply sandboxHtml and optionally viewport in the image reference."
            from llm_sandbox.llm_sandbox_function import (
                LlmSandboxConfig,
                render_html_preview,
            )

            try:
                sandbox = builder.get_function_config(config.sandbox_tool)
            except KeyError:
                return "Error: HTML review requires a configured llm_sandbox tool."
            if not isinstance(sandbox, LlmSandboxConfig):
                return "Error: HTML review requires an llm_sandbox tool."
            try:
                jpeg, render_summary = await render_html_preview(
                    sandbox,
                    parsed_image_ref["sandboxHtml"],
                    parsed_image_ref.get("viewport", "desktop"),
                )
            except ValueError as exc:
                return f"Error: {exc}"
            except httpx.HTTPError:
                return "Error: HTML review could not reach a ready sandbox."
            media_content = {
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{jpeg}"},
            }
        elif parsed_image_ref:
            image_base64, mime_type_or_error = await fetch_image_from_redis(
                redis_client, parsed_image_ref, expected_user_id=expected_user_id
            )
            if image_base64 is None:
                return mime_type_or_error
            media_content = {
                "type": "image_url",
                "image_url": {
                    "url": f"data:{mime_type_or_error};base64,{image_base64}"
                },
            }

        return await analyze_content(
            config, _get_vlm_client(), media_content, question, render_summary
        )

    async def visual_media(
        operation: Literal["generate", "edit", "analyze"],
        prompt: str = "",
        imageRef: str | dict | list[dict] | None = None,
        image_url: str | None = None,
        videoRef: str | dict | None = None,
        video_url: str | None = None,
        question: str = "",
        background: Literal["auto", "transparent", "opaque"] | None = None,
        brief: ImageBrief | None = None,
        options: ImageOptions | None = None,
        guidance: Literal["auto", "exact"] = "auto",
    ) -> str:
        """Generate, edit, or analyze visual media.

        Args:
            operation: One of "generate", "edit", or "analyze".
            prompt: Text prompt for generate/edit. Used as question fallback
                for analyze.
            imageRef: Stored image reference for edit/analyze. Analyze also
                accepts a returned generated-image path or image Markdown.
            image_url: Public image URL or returned generated-image path for analyze.
            videoRef: Uploaded video reference for analyze.
            video_url: Public video URL for analyze.
            question: Analysis question. Falls back to prompt.
            background: Optional generate/edit output background. Use
                "transparent" for an alpha-channel PNG asset.

        Media ownership comes only from the authenticated request context.
        """
        op = (operation or "").strip().lower()
        try:
            if op == "analyze":
                # Normalize before resolving identity: app paths require the
                # same authenticated ownership checks as explicit imageRef.
                generated_ref = _generated_image_ref(image_url)
                if generated_ref:
                    imageRef, image_url = generated_ref, None
                elif isinstance(imageRef, str):
                    imageRef = _generated_image_ref(imageRef) or imageRef

            effective_user_id: str | None = None
            needs_identity = op in {"generate", "edit"} or (
                op == "analyze" and bool(imageRef or videoRef)
            )
            if needs_identity:
                try:
                    effective_user_id = resolve_authenticated_user_id()
                except ValueError as exc:
                    logger.warning(
                        "Denied visual media request without trusted identity: %s",
                        exc,
                    )
                    return f"Error: visual media request denied: {exc}."

            try:
                if isinstance(brief, dict):
                    brief = ImageBrief.model_validate(brief)
                if isinstance(options, dict):
                    options = ImageOptions.model_validate(options)
            except ValueError as exc:
                return _invalid_request(exc)
            if op == "generate":
                return await _generate(
                    prompt, effective_user_id, background, brief, options, guidance
                )
            if op == "edit":
                return await _edit(
                    prompt,
                    imageRef,
                    effective_user_id,
                    background,
                    brief,
                    options,
                    guidance,
                )
            if op == "analyze":
                if isinstance(imageRef, list):
                    return (
                        "Error: analyzing multiple images in one tool call is not "
                        "supported. Call operation='analyze' once per imageRef."
                    )
                return await _analyze(
                    question or prompt,
                    imageRef,
                    image_url,
                    videoRef,
                    video_url,
                    effective_user_id,
                )
            return "Error: operation must be one of generate, edit, analyze."
        except ContentCredentialsError as exc:
            return f"Error: {exc}"
        except httpx.HTTPStatusError as exc:
            logger.error(
                "Media API returned %d for operation=%s url=%s body=%s",
                exc.response.status_code,
                op or "unknown",
                exc.request.url,
                exc.response.text[:500],
            )
            return f"Error: media API returned status {exc.response.status_code}."
        except httpx.RequestError as exc:
            logger.error("Media API request failed: %s", exc)
            return "Error: could not reach media API."
        except Exception as exc:
            logger.error("visual_media operation failed: %s", exc, exc_info=True)
            return "Error: visual media operation failed."

    try:
        yield ToolDefinition.from_fn(
            visual_media,
            description=config.description + " " + IMAGE_GUIDANCE_DESCRIPTION,
            input_schema=VisualMediaInput,
        )
    except GeneratorExit:
        logger.warning("visual_media function exited early!")
    finally:
        if vlm_client is not None:
            await vlm_client.aclose()
        for client in image_clients.values():
            await client.close()
