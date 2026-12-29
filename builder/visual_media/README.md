# Visual Media Function

The Python tool service registers `visual_media`. The full workflow exposes it
as `visual_media_tool`. Set `operation` to generate an image, edit one, or ask
a question about an image or video.

## Operations

- `operation="generate"` creates an image with OpenAI `/v1/images/generations`
- `operation="edit"` edits an existing image with OpenAI `/v1/images/edits`
- `operation="analyze"` answers questions about an image or video with an
  OpenAI-compatible vision language model

Generated images are persisted in Redis through the shared `nat_helpers`
storage helper and returned as markdown refs like
`![Generated image](/api/generated-image/{id})` that the frontend renders
inline. When `n > 1`, one markdown ref per line is returned.

## Configuration

Register the tool under `functions` in the workflow YAML; the deployed
`visual_media_tool` in `backend/tool-calling-config.yaml` is the reference.
Defaults:

```yaml
functions:
  visual_media_tool:
    _type: visual_media
    redis_url: redis://redis:6379
    generation_api_endpoint: null
    generation_api_key: null
    generation_model: gpt-image-2.6-sunburst
    edit_api_endpoint: null
    edit_api_key: null
    edit_model: gpt-image-2.6-sunburst
    comprehension_api_endpoint: http://localhost:8000
    comprehension_api_key: null
    comprehension_model: nvidia/NVIDIA-Nemotron-Nano-12B-v2
    image_timeout: 300.0
    comprehension_timeout: 300.0
```

Important fields:

| Field                 | Purpose                                                                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generation_api_*`    | Endpoint + key for text-to-image. Falls back to `image_api_*` then `OPENAI_API_KEY`.                                                               |
| `edit_api_*`          | Endpoint + key for image editing. Falls back to `image_api_*` then `OPENAI_API_KEY`.                                                               |
| `comprehension_api_*` | Endpoint + key for the VLM. Falls back to `NVIDIA_API_KEY`.                                                                                        |
| `generation_model`    | Model used for `operation="generate"` (default `gpt-image-2.6-sunburst`).                                                                          |
| `edit_model`          | Model used for `operation="edit"` (default `gpt-image-2.6-sunburst`).                                                                              |
| `comprehension_model` | VLM model used for `operation="analyze"`.                                                                                                          |
| `quality`             | Create accepts `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`, or `"auto"`; chat always sends `"auto"`.                                         |
| `complexity`          | GPT Image 2.6 planning control: `"low"`, `"medium"`, or `"high"`; omitted by default (provider uses high). Separate from quality.                  |
| `frame_count`         | GIF: 2–64 frames for generation, 2–16 for image-to-GIF; omitted uses 9.                                                                            |
| `frame_duration_ms`   | GIF: 20–2000 ms per frame, rounded to 10 ms; omitted uses 200.                                                                                     |
| `size`                | e.g. `"1024x1024"`, `"1536x1024"`, `"3840x2160"`, or `"auto"`. Any Sunburst-compliant resolution (edges multiple of 16, aspect ≤ 3:1) is accepted. |
| `input_fidelity`      | Legacy compatibility field; omitted from GPT Image 2.6 Sunburst calls.                                                                             |
| `n`                   | 1–8 variations per call.                                                                                                                           |
| `moderation`          | `"auto"` (default) or `"low"`; generation only.                                                                                                    |
| `output_format`       | `"png"` (default), `"jpeg"`, `"webp"`, or `"gif"` for generation and image-to-GIF edits.                                                           |
| `output_compression`  | 0–100 for jpeg or webp outputs.                                                                                                                    |
| `background`          | `"auto"`, `"transparent"`, or `"opaque"`. Transparent GPT Image 2.6 Sunburst output uses PNG (default) or WebP; JPEG is normalized to PNG.         |
| `user`                | Optional end-user identifier forwarded for abuse monitoring.                                                                                       |

## Function Signature

The registered function is:

```python
visual_media(
    operation: str,                # "generate", "edit", or "analyze"
    prompt: str = "",             # original user request
    brief: ImageBrief | None = None,
    options: ImageOptions | None = None,
    guidance: str = "auto",        # "auto" or "exact"
    imageRef: str | dict | list[dict] | None = None,
    image_url: str | None = None,
    videoRef: str | dict | None = None,
    video_url: str | None = None,
    question: str = "",
    background: str | None = None,  # "auto", "transparent", or "opaque"
) -> str
```

The backend derives media ownership from the authenticated request context.
The tool accepts no identity argument; the LLM-facing schema rejects `user_id`.

Examples:

```python
# Generate
await visual_media(operation="generate", prompt="A cinematic lighthouse in a storm")

# Generate a reusable asset with a real alpha channel
await visual_media(operation="generate", prompt="An isolated product bottle, no backdrop",
                  background="transparent")

# Edit
await visual_media(operation="edit", prompt="Change the sky to golden hour. Keep the subject identical.",
                  imageRef={"imageId": "...", "sessionId": "..."})

# Analyze
await visual_media(operation="analyze", question="What is shown here?",
                  image_url="https://example.com/cat.jpg")
```

## Review a sandbox site

Set `visual_media_tool.sandbox_tool` to the name of the workflow’s configured `llm_sandbox` tool. Stage the HTML and its assets with `write_file` in the same authenticated conversation, then ask a question about the render.

```json
{
  "operation": "analyze",
  "imageRef": { "sandboxHtml": "site/index.html", "viewport": "mobile" },
  "question": "Is any text clipped at this width?"
}
```

The tool renders the visible viewport in offline WebKit and sends the JPEG to the configured image comprehension model. It returns the model’s observations and the browser’s layout measurements, unavailable request count and script error count. Omit `viewport` for desktop. Each review takes a fresh screenshot. To share a PNG, run `render-html site/index.html mobile review.png` in the sandbox and publish the resulting file.

To deliver a requested standalone page in chat, finish with `sandbox_html_response_tool` and `{"file_path":"site/index.html"}`. The tool reads the current workspace file, including edits made after review, and returns it to the inline HTML preview. Embed styles, scripts and assets in that file. Use `publish_file` for a download or for files above the 1 MiB inline limit.

## Error Handling

Returns an `Error: ...` prefixed string when:

- no API key is available for the requested operation
- the upstream API call fails (HTTP or network error)
- the model returns no image
- Redis storage fails
- a required field is missing for the chosen operation
- trusted request identity is missing

## Requirements

- An OpenAI API key with images-API access (`OPENAI_API_KEY`)
- An OpenAI-compatible VLM endpoint for the analyze operation
- Redis reachable at `redis_url`

## Image guidance across Create and chat

For explicit generation or editing, chat loads
`skills/image-creation/SKILL.md` through `agent_skills_tool` and supplies
an `ImageBrief` to `visual_media_tool`. The brief covers scene, subject, medium,
composition, lighting, details, exact lettering, requested changes, preservation
rules, exclusions, intended use, and ordered reference descriptions. Per-call
`options` accept quality, size, count, format, compression, and background.
The backend renders and validates the brief without a second chat-model call.
Analysis and source-only daily summaries do not trigger image creation.

For assisted edits, Create and chat ask the image model to keep every face
in the input images unchanged, even if brief preparation fails. To edit a
face, specify whose face and what to change. For example, “Make the person
on the left smile” asks for a change to that expression alone. The prompt
guides the model but cannot guarantee identical pixels.

The Create workspace has its own request path. The frontend submits an
authenticated image job, then calls `/v1/images/generate` or `/v1/images/edit`.
The image API loads owned input bytes from Redis and sends them to the
configured image endpoint. The optional text planner sees ordered reference
numbers and known formats. Storage IDs and account or session identifiers
stay out of its reference list and prior image context.

Create prepares the same brief with one streaming Responses call. The
text model must finish successfully before Create uses the brief. A final
snapshot can replace earlier text. `IMAGE_PROMPT_MODEL`,
`IMAGE_PROMPT_API_KEY`, and `IMAGE_PROMPT_BASE_URL` optionally override the
existing `TOOL_CALLING_LLM_MODEL_MODEL`, `TOOL_CALLING_LLM_MODEL_API_KEY`, and
`TOOL_CALLING_LLM_MODEL_BASE_URL`. No new configuration is required when those
existing text-model settings are present. Preparation has a 20-second deadline
and no retries. Missing configuration, an unavailable skill, invalid model
output, or a preparation failure falls back to the original request and records
a visible warning. `AGENT_SKILLS_DIRECTORY` optionally overrides `/skills`.

Create's **Use my prompt exactly** option bypasses skill loading and rewriting.
**Prompt used** shows the actual submitted prompt. Explicit output settings take
precedence over recommendations. Create supports Sunburst's `xhigh` and `max`
qualities. Chat always uses `auto`. The shared capability check drops legacy
input fidelity, validates dimensions, and preserves alpha through PNG/WebP
output. Invalid explicit settings are rejected before preparation.
An explicit GIF request with a mask fails before image processing. If the
planner suggests GIF for a masked edit, Create discards the suggested options
and keeps the user's edit settings.

The dedicated image client disables automatic SDK retries. A failed response
can arrive after the provider has accepted a billable request. Check the
original job or History before starting another one. Streaming previews have
their own image IDs. Only the final IDs from the SSE `completed` event or a
finished JSON response belong in History.

Both paths support GPT Image 2.6 Sunburst's `complexity` control. Lower values
can suit focused edits; higher values can help with dense text and complex
layouts. Explicit choices override brief suggestions and follow-up edits inherit
the selected image's setting. The shared client sends this field via `extra_body`
because the pinned OpenAI SDK predates it. Older configured models omit the field.

Set `IMAGE_GENERATION_MODEL` and `IMAGE_AUGMENTATION_MODEL` to
`gpt-image-2.6-sunburst` in existing deployments; `.env.template` provides these
defaults for new configurations. Existing endpoint and credential overrides are
preserved. The integration supports PNG, JPEG, and WebP, including streaming and
Create's PNG mask workflow, plus text-to-GIF and image-to-GIF. GIFs use `output_format=gif`
with optional `frame_count` and `frame_duration_ms`, sent through SDK `extra_body`.
GIF requests return finished animations without streaming, partial images, or
custom compression. Frame dimensions may be `auto` or positive multiples of 16;
small frames are supported. The provider enforces the aggregate pixel budget;
reduce frame count, dimensions, or `n` if it rejects an oversized animation.
Transparent backgrounds require PNG/WebP. GIFs retain their animation, timing,
looping, and embedded Content Credentials in previews and downloads. Editing a
GIF uses its first frame as a reference; GIF output creates a new animation,
while PNG/JPEG/WebP output creates a still image. Masks are incompatible with
GIF output. Create and chat decode and re-encode every edit source with
`nat_helpers.image_edit_source`, which also repairs stored records whose MIME
type does not match their bytes. SVG output and markup layers are
not exposed. See the [OpenAI image edit API reference](https://developers.openai.com/api/reference/resources/images/methods/edit)
for the image-to-GIF contract. In Create, add an image in Edit mode, choose
Animated GIF in Settings, and describe its motion. Existing generated images
can be reused as the source.

Generated images store `imageContext` alongside their bytes: original and final
prompts, the brief, effective parameters, ordered parent references, skill hash,
and assistance status. Completed JSON/SSE responses carry that context into job
status and history. Follow-up edits inherit the selected primary image's output
settings; a complete new brief replaces obsolete preservation/text constraints.
The latest user request takes precedence: a still format, or a transparent
background without a format, drops inherited animation settings and GIF frame
size, GIF output drops an inherited transparent background, and an inherited
frame count above the image-to-GIF limit of 16 is reduced to it. Settings proposed by Create's prompt assistance that would make
the request invalid are discarded; explicit invalid settings return their
validation message in Create and chat. Chat edits use full-resolution edit
sources, never the smaller vision-analysis derivative.

**Send to chat** stages the selected output and context in the composer. It does
not submit a message. Reusing an output in Create makes it Image 1 and removes
any mask paired with the previous target.
