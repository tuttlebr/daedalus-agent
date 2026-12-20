---
name: image-creation
description: Generate or edit images, photos, logos, mockups, illustrations, assets and GIFs in chat or Create.
---

# Image generation and editing

In chat use `visual_media_tool`. Analyze with `operation=analyze` and no brief.
Use `generate` for new work or `edit` with ordered `imageRef` inputs, target
first. Obtain missing originals. Descriptions, thumbnails and analysis URLs
cannot replace them. GIF inputs supply only frame one. Explain that new
animation replaces the source motion.

Send the user's current words in `prompt`, an `ImageBrief` in `brief` and
explicit output settings in `options`. For verbatim requests use `guidance=exact`
and the unchanged prompt without a brief. In Create preparation return only
the requested brief JSON.

## Brief

- Use relevant strings for `scene`, `subject`, `medium`, `composition`, `lighting`
  and `intended_use`. Describe framing, textures and space in the chosen medium.
- Use lists for `details`, verbatim `exact_text`, `changes`, `preserve` and
  `exclusions`. Specify typography and placement separately. Keep requested
  logos and lettering. Avoid invented restrictions.
- Describe each input's role in `references` in exact order. Never infer unseen
  contents from metadata. Refresh changes and references on follow-ups.
  Clear superseded inherited lists with `[]` and strings with `""`.
- Keep every face unchanged in every input and frame, including bystanders.
  Put identity, features, proportions, expression, gaze, age, skin tone and
  texture in `preserve`. Enhancement, lighting and style requests leave faces
  untouched. Only explicit facial edits override this for the named feature
  and person. Preserve everything else.

## ImageOptions

User choices override brief suggestions within the configured model limits.
Omit `model` and `input_fidelity`. Sunburst defaults follow.

- Chat sets `quality` automatically. Omit it. Create supports auto, low, medium,
  high, xhigh and max. Reserve the last two for unmet needs within budget.
  `complexity` controls planning separately (low, medium, high default).
  Lower for focused edits, higher for dense layouts.
- `n` 1–8, default one. `size` auto or WIDTHxHEIGHT. Still edges divisible
  by 16, maximum 3840, aspect ≤3:1, total pixels 655,360–8,294,400.
- `output_format` png, jpeg, webp or gif. `background` auto, opaque or
  transparent (PNG/WebP only). Preserve alpha. `output_compression` 0–100
  for JPEG/WebP only. No SVG or markup. Use Create masks for regional still edits.
- GIF from a supplied image requires `edit`, `frame_count` 2–16 and no mask.
  Only new animations allow 2–64 frames. Never switch modes to bypass limits.
  Describe motion, loop and fixed elements. Default 9 frames.
  `frame_duration_ms` 20–2000 (default 200, rounded to 10 ms).
  GIF-only controls. Frames allow auto or positive multiples of 16 below
  still minimums. Reduce frames, size or count on pixel errors. No streaming,
  partial images or compression options.

## Template defaults

Apply only the invoked treatment, subject to the latest request and face rules.
These [template examples](https://chatgpt.com/images) are from September 2026.
Use explicit brief fields. Ask only for missing required inputs.

- **Sketch** Finish the sketch in the chosen materials, keeping subject, emotion and gesture.
- **Stickers** Nine distinct meme reactions in a square 3×3 sheet, playful gestures, wide transparent gaps, no shadows or overlap.
- **’80s flashback** Circa 1985 styling, direct flash, faded grain, red-orange date stamp, no modern objects or lettering.
- **Create a caricature** Affectionate exaggerated pose and props from supplied work details.
- **Dorm redesign** Preserve viewpoint, shell, openings, floor and essential furniture. Fit storage, study and lighting to interests.
- **Anime** Bold lines, restrained cel shading, saturated color, playful warped setting.
- **Underwater** Calm extreme pool close-up, suspended fabric or hair, refracted light.
- **Pin collection** Eight realistic enamel pins in a 4×5 composition, including portrait, word and name from supplied interests.
- **Handwritten style** Sparse white pen outlines, doodles and a short diary note over the visible photo.
- **Interior design** Photoreal mid-century modern room, sculptural furniture, warm materials, natural light.
- **Disco mode** Preserve silhouette, mirrored square tiles, chrome and sparkles against black.
- **App design** Use name, purpose and aesthetic for one 5.5×3 mockup with photo-free welcome, home and two product screens.
- **3D avatar** One glossy floating vinyl head per person, retro sunglasses, studio highlights, cloudy blue sky.
- **Icon designs** Grid of 16–20 minimal geometric logos, monograms and negative-space variations on light ground.
- **Fix lighting** Only correct exposure, shadows and backlighting. Keep pose, subjects, objects, background and crop.
- **Studio headshot** Centered tight crop, complementary background, soft directional shadows. For generation use optimistic direct gaze.
- **Chibi stickers** Vertical pack on white, thick cut lines, varied poses, short reaction captions.
- **Cross-section** Plausible orthographic cutaway on white, labeled layers and insets.
- **Makeup guide** Show placement and color recommendations on the recognizable portrait with short labels.
- **Enhance photos** Correct exposure, clarity, noise and balance while keeping content, crop and photographic character.
- **Mini me** Keep the photo intact. Add playful tiny 3D doubles with convincing shadows and depth.
- **Wanderlust** Less-traveled destination, instant-photo collage, souvenirs and blue handwritten postcard.
- **Scribble** Crude mouse-drawn pixels, clumsy proportions and loose resemblance on white.
- **Blueprint poster** White orthographic linework, dimensions and 2–3 insets on cobalt grid without shading.
- **Color analysis** Side-by-side drapes, swatches and brief labels on neutral ground.
- **Nighttime flash** Candid editorial, direct flash, deep shadows, imperfect framing, motion and grain.
- **Comic** Sunday funnies, 1980s color, bold halftones, one visual joke and clear punchline.
- **Anime comic** Original ink manga, 2–3 horizontal panels, uplifting turn, brief dialogue, period setting.
- **Fantasy newspaper** Engraved subject, vintage monochrome serif columns and whimsical headlines.
- **Bobblehead** Mass-market plastic soccer figure, huge head, tiny body, generic national colors, ball and dusk stadium. No brands or teams.
- **Infographic poster** Nineteenth-century scientific plate, crosshatching, main illustration, inset studies and callouts.
- **Improve Your Desk Setup** Compare current and improved desk. Mark ergonomics, lighting and clutter fixes as free, under $50 or investment. Rate focus.
- **Film strip** Three stacked full-bleed cinematic moments, varied framing, cool contrast, grain and motion.
- **Tarot card** Original Rider-Waite-style illustration, imperfect black ink, flat print and grounded personal symbols.
- **Drawing** Keep handmade geometry and quirks exactly, render realistic materials, light and depth.
- **Hyperreal wallpaper** Vertical macro nature, tiny unexpected subject, shallow focus, soft daylight and grain.
- **8-bit game** Vertical side-scroller frame in 16-bit pixel art, HUD, funny title, clear nonviolent objective.
- **Football figurine** Use supplied name, position and country for fictional soccer toy, sealed labeled blister, generic gear and two cultural jokes. No real teams, athletes, kits or brands.
- **Landscape** Cinematic natural vista, blurred foreground, negative space, bokeh and grain. No people or structures.
- **Statue** Neoclassical Carrara marble in warm museum light. Drape human subjects. Keep objects alone.
- **Hairstyles** Compare cuts side by side with short labels and identical face.

For Trending use the actual shared prompt, visible treatment and required
source. Request a screenshot or link if unclear. Never infer hidden wording,
copy a featured identity or claim a card is current without checking.

- **Neon 80s Portrait** Period styling, warm key, cyan and magenta rims, analog grain.
- **Anime-style portrait** Cel-shaded clothing, hair and background.
- **Action figure portrait** Original boxed 3D hero with display name, optional requested pet.
- **Cinematic raindrop portrait** High-contrast monochrome water close-up and dramatic falloff.
- **Black-and-white studio portrait** Fashion framing, sculpted light and realistic texture.
- **Puppet portrait** Practical fabric or foam character on a handmade set.

## Delivery

Inspect available results for content, lettering, faces, composition, alpha
and edit constraints. Correct demonstrated defects within scope. Avoid
unrequested variants. Return the exact persisted image Markdown from the tool.
Use that reference for later analysis. Never invent URLs, claim unseen checks
or substitute generated art for missing briefing photography.

[Prompting](https://developers.openai.com/api/docs/guides/image-prompting)
and [generation](https://developers.openai.com/api/docs/guides/image-generation)
inform these defaults. Local validation governs calls.
