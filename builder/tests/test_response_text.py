"""Text-only Responses consumers must not publish provisional JSON."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from nat_helpers.response_text import completed_response_text


def event(kind, **fields):
    return SimpleNamespace(type=kind, **fields)


def message(*parts):
    return event("message", content=[event("output_text", text=part) for part in parts])


def terminal(*items, status="completed"):
    return event(
        "response.completed", response=SimpleNamespace(output=items, status=status)
    )


def consume(*events):
    stream = MagicMock()
    stream.__aenter__.return_value = stream
    stream.__aiter__.return_value = events
    client = MagicMock()
    client.responses.create = AsyncMock(return_value=stream)
    try:
        return asyncio.run(
            completed_response_text(client, model="fixture", input="test")
        )
    finally:
        client.responses.create.assert_awaited_once_with(
            stream=True, model="fixture", input="test"
        )
        stream.__aexit__.assert_awaited_once()


PROVISIONAL = event(
    "response.output_text.delta", output_index=0, content_index=0, delta="stale"
)


@pytest.mark.parametrize(
    "replacement",
    [
        event("response.output_text.done", output_index=0, content_index=0, text="new"),
        event(
            "response.content_part.done",
            output_index=0,
            content_index=0,
            part=event("output_text", text="new"),
        ),
        event("response.output_item.done", output_index=0, item=message("n", "ew")),
    ],
)
def test_empty_terminal_output_keeps_the_latest_snapshot(replacement):
    assert consume(PROVISIONAL, replacement, terminal()) == "new"
    assert consume(PROVISIONAL, replacement, terminal(message("fi", "nal"))) == "final"


def test_delta_only_output_preserves_order_and_omits_reasoning():
    assert (
        consume(
            event("response.output_item.added", output_index=1, item=message()),
            event(
                "response.content_part.added",
                output_index=0,
                content_index=0,
                part=event("reasoning_text", text="private"),
            ),
            event(
                "response.output_text.delta",
                output_index=1,
                content_index=1,
                delta="雪",
            ),
            event(
                "response.output_text.delta", output_index=1, content_index=0, delta="a"
            ),
            event(
                "response.output_text.delta", output_index=1, content_index=0, delta="b"
            ),
            terminal(),
        )
        == "ab雪"
    )
    assert consume(terminal(event("reasoning"), message("final"))) == "final"


@pytest.mark.parametrize(
    "ending",
    [
        [],
        [event("error"), terminal(message("late"))],
        [event("response.failed")],
        [event("response.incomplete")],
        [terminal(message("incomplete"), status="incomplete")],
        [terminal(message(""))],
        [terminal(event("reasoning"))],
        [terminal(event("function_call"))],
        [event("response.refusal.done", output_index=0, content_index=0), terminal()],
        [terminal(event("message", content=[event("refusal")]), message("late"))],
    ],
)
def test_unusable_answers_never_recover_provisional_text(ending):
    with pytest.raises(ValueError):
        consume(PROVISIONAL, *ending)
