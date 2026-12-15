"""Read a single text result from a streaming model."""

from typing import Any

from openai import AsyncOpenAI


class ResponseTextError(ValueError):
    """A fixed diagnostic safe to return to a tool caller."""


def _answer(parts: list[str]) -> str:
    answer = "".join(parts).strip()
    if not answer:
        raise ResponseTextError("Model returned an empty answer")
    return answer


async def completed_chat_text(client: AsyncOpenAI, **request: Any) -> str:
    """Read the single Chat choice up to its successful stop."""
    text = []
    async with await client.chat.completions.create(stream=True, **request) as stream:
        async for chunk in stream:
            for choice in chunk.choices:
                delta = choice.delta
                if (
                    choice.index != 0
                    or delta.refusal
                    or delta.tool_calls
                    or delta.function_call
                ):
                    raise ResponseTextError("Model did not return a text answer")
                if isinstance(delta.content, str):
                    text.append(delta.content)
                elif isinstance(delta.content, list):
                    for block in delta.content:
                        if isinstance(block, str):
                            text.append(block)
                        elif block.get("type") == "text":
                            text.append(block["text"])
                        elif block.get("type") != "reasoning":
                            raise ResponseTextError(
                                "Model did not return a text answer"
                            )
                if choice.finish_reason is not None:
                    if choice.finish_reason == "stop":
                        return _answer(text)
                    raise ResponseTextError("Model response did not complete")
    raise ResponseTextError("Model response did not complete")


def _text(part: Any) -> str | None:
    # A refusal replaces any provisional text at this position. It must never
    # be interpreted as JSON, even if another part contains a valid object.
    return part.text if part.type == "output_text" else None


def _message(item: Any) -> dict[int, str | None]:
    if item.type == "reasoning":
        return {}
    if item.type != "message":
        return {0: None}
    return {i: _text(part) for i, part in enumerate(item.content)}


async def completed_response_text(client: AsyncOpenAI, **request: Any) -> str:
    """Return only the completed assistant output, including snapshot corrections.

    Some gateways omit the repeated output in response.completed. In that case
    keep the latest item, part or text snapshot, as the Rust Agent does.
    """
    items: dict[int, dict[int, str | None]] = {}
    async with await client.responses.create(stream=True, **request) as stream:
        async for event in stream:
            kind = event.type
            if kind in ("response.output_item.added", "response.output_item.done"):
                items[event.output_index] = _message(event.item)
            elif kind in ("response.content_part.added", "response.content_part.done"):
                if event.part.type != "reasoning_text":
                    items.setdefault(event.output_index, {})[event.content_index] = (
                        _text(event.part)
                    )
            elif kind == "response.output_text.delta":
                parts = items.setdefault(event.output_index, {})
                prior = parts.get(event.content_index, "")
                if prior is not None:
                    parts[event.content_index] = prior + event.delta
            elif kind == "response.output_text.done":
                items.setdefault(event.output_index, {})[event.content_index] = (
                    event.text
                )
            elif kind in ("response.refusal.delta", "response.refusal.done"):
                items.setdefault(event.output_index, {})[event.content_index] = None
            elif kind == "response.completed":
                if event.response.status != "completed":
                    break
                if event.response.output:
                    items = {
                        i: _message(item)
                        for i, item in enumerate(event.response.output)
                    }
                text = []
                for _, parts in sorted(items.items()):
                    for _, part in sorted(parts.items()):
                        if part is None:
                            raise ResponseTextError(
                                "Model did not return a text answer"
                            )
                        text.append(part)
                return _answer(text)
            elif kind in ("error", "response.failed", "response.incomplete"):
                break
    raise ResponseTextError("Model response did not complete")
