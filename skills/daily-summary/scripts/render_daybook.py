#!/usr/bin/env python3
"""Render a Daily Daedalus v4 document from structured edition JSON."""

from __future__ import annotations

import json
import re
import runpy
import sys
import unicodedata
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date, datetime
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

FORMAT_VERSION = "daily-daedalus/v1"
DAYBOOK_VERSION = "4"
TEMPLATE_VERSION = "daybook-v4"
DESK_KEY = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
TOOL_REF = re.compile(r"^[a-z0-9_-]+$")
SENTINEL = re.compile(r"@@[A-Z_]+@@")
WORD = re.compile(r"\b[\w'’-]+\b")
STATUSES = frozenset({"covered", "quiet", "unavailable"})
VERDICT_TONES = frozenset({"stable", "watch", "urgent"})
BLOCK_TYPES = frozenset({"paragraph", "subhead", "list", "table", "briefs", "figure"})
_contract = runpy.run_path(str(Path(__file__).with_name("edition_contract.py")))
_prepare_edition = _contract["prepare_edition"]
_validation_errors = _contract["ValidationErrors"]
_embedded_image_error = _contract["embedded_image_error"]


class RenderError(ValueError):
    """Raised when structured edition data violates the rendering contract."""

    def __init__(self, errors: str | list[str]) -> None:
        self.errors = _validation_errors(
            [errors] if isinstance(errors, str) else errors
        )
        super().__init__("; ".join(self.errors))


def _read_json(path: Path, label: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RenderError(f"{label} is unreadable: {exc}") from exc
    if not isinstance(value, dict):
        raise RenderError(f"{label} must be a JSON object")
    return value


def _object(value: Any, path: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise RenderError(f"{path} must be an object")
    return value


def _array(
    value: Any, path: str, *, minimum: int = 0, maximum: int | None = None
) -> list[Any]:
    if not isinstance(value, list):
        raise RenderError(f"{path} must be an array")
    if len(value) < minimum:
        raise RenderError(f"{path} must contain at least {minimum} item(s)")
    if maximum is not None and len(value) > maximum:
        raise RenderError(f"{path} must contain at most {maximum} item(s)")
    return value


def _keys(value: dict[str, Any], allowed: set[str], path: str) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise RenderError(f"{path} contains unsupported field(s): {', '.join(unknown)}")


def _text(value: Any, path: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise RenderError(f"{path} must be a string")
    normalized = " ".join(value.split())
    if not normalized and not allow_empty:
        raise RenderError(f"{path} must not be empty")
    if "```" in value or SENTINEL.search(value):
        raise RenderError(f"{path} contains markup or a template token")
    return normalized


def _optional_text(value: Any, path: str) -> str:
    if value is None:
        return ""
    return _text(value, path)


def _https(value: Any, path: str) -> str:
    url = _text(value, path)
    try:
        parsed = urlsplit(url)
    except ValueError as exc:
        raise RenderError(
            f"{path} must be an HTTPS URL without embedded credentials"
        ) from exc
    if parsed.scheme != "https" or not parsed.netloc or parsed.username:
        raise RenderError(f"{path} must be an HTTPS URL without embedded credentials")
    return url


def _words(values: list[str]) -> int:
    return len(WORD.findall(" ".join(values)))


def _external_link(url: str, label: str) -> str:
    return (
        f'<a href="{escape(url, quote=True)}" target="_blank" '
        f'rel="noopener noreferrer">{escape(label)}</a>'
    )


@dataclass(frozen=True)
class Source:
    kind: str
    label: str
    url: str = ""
    refs: tuple[str, ...] = ()
    detail: str = ""


def _source(value: Any, path: str) -> Source:
    item = _object(value, path)
    _keys(item, {"kind", "label", "url", "refs", "detail"}, path)
    kind = _text(item.get("kind"), f"{path}.kind")
    label = _text(item.get("label"), f"{path}.label")
    detail = _optional_text(item.get("detail"), f"{path}.detail")
    if kind == "web":
        if "refs" in item:
            raise RenderError(f"{path}.refs is not valid for a web source")
        return Source(
            kind, label, url=_https(item.get("url"), f"{path}.url"), detail=detail
        )
    if kind == "tool":
        if "url" in item:
            raise RenderError(f"{path}.url is not valid for a tool source")
        refs_value = _array(item.get("refs"), f"{path}.refs", minimum=1, maximum=12)
        refs: list[str] = []
        for index, raw in enumerate(refs_value):
            ref = _text(raw, f"{path}.refs[{index}]")
            if not TOOL_REF.fullmatch(ref):
                raise RenderError(f"{path}.refs[{index}] is invalid")
            refs.append(ref)
        if len(refs) != len(set(refs)):
            raise RenderError(f"{path}.refs contains duplicates")
        return Source(kind, label, refs=tuple(refs), detail=detail)
    raise RenderError(f"{path}.kind must be web or tool")


def _source_attrs(source: Source) -> str:
    if source.kind == "web":
        return (
            ' data-source-kind="web"'
            f' data-source-url="{escape(source.url, quote=True)}"'
        )
    return (
        ' data-source-kind="tool"'
        f' data-source-ref="{escape(",".join(source.refs), quote=True)}"'
    )


def _sourced_title(source: Source, title: str) -> str:
    if source.kind == "web":
        return _external_link(source.url, title)
    return escape(title)


def _source_line(source: Source) -> str:
    label = (
        _external_link(source.url, source.label)
        if source.kind == "web"
        else escape(source.label)
    )
    detail = f" · {escape(source.detail)}" if source.detail else ""
    return f'<p class="source-line">{label}{detail}</p>'


class SourceRegistry:
    def __init__(self) -> None:
        self._items: list[Source] = []
        self._seen: set[tuple[Any, ...]] = set()

    def add(self, source: Source) -> None:
        key = (source.kind, source.label, source.url, source.refs, source.detail)
        if key not in self._seen:
            self._seen.add(key)
            self._items.append(source)

    @property
    def count(self) -> int:
        return len(self._items)

    def articles(self) -> set[tuple | None]:
        return {_url_key(item.url) for item in self._items if item.kind == "web"}


def _article_key(item: dict[str, Any]) -> tuple | None:
    """Compare citations without rewriting the links delivered to the reader."""
    source = item.get("source") or {}
    if source.get("kind") != "web":
        return None
    return _url_key(source["url"])


def _url_key(link: str) -> tuple | None:
    url = urlsplit(link)
    query = sorted(
        (key, value)
        for key, value in parse_qsl(url.query, keep_blank_values=True)
        if not key.lower().startswith("utm_") and key.lower() not in {"gclid", "fbclid"}
    )
    path = url.path.rstrip("/")
    if not path and not query:
        return None
    return url.netloc.lower().removesuffix(":443"), path, tuple(query)


def _reporting_items(edition: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    # Use input indices. Layout splits departments into columns and reorders them.
    yield "edition.lead", edition["lead"]
    for i, department in enumerate(edition["departments"]):
        for j, story in enumerate(department["stories"]):
            yield f"edition.departments[{i}].stories[{j}]", story
    for i, operation in enumerate(edition["operations_details"]):
        yield f"edition.operations_details[{i}]", operation


def _stories_and_briefs(
    edition: dict[str, Any],
) -> Iterator[tuple[str, dict[str, Any]]]:
    for path, item in _reporting_items(edition):
        yield path, item
        for i, block in enumerate(item.get("blocks", [])):
            if block["type"] == "briefs":
                for j, brief in enumerate(block["items"]):
                    yield f"{path}.blocks[{i}].items[{j}]", brief


def _words_for_comparison(text: str) -> tuple[str, ...]:
    return tuple(re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold()))


_COMMON_WORDS = frozenset(
    "a an and are as at be by for from has in is it of on or that the to was will with".split()
)


def _story_copy(item: dict[str, Any]) -> tuple[str, ...]:
    # Briefs have their own comparison. Photo credits, column headings and
    # source labels often recur on unrelated stories.
    parts = [item.get("body", ""), *item.get("paragraphs", [])]
    for block in item.get("blocks", []):
        if block["type"] == "paragraph":
            parts.append(block["text"])
        elif block["type"] == "list":
            parts.extend(block["items"])
    return _words_for_comparison(" ".join(parts))


def _duplicate_story_errors(edition: dict[str, Any]) -> Iterator[str]:
    """Flag repeated reporting without discarding facts or merging citations."""
    headlines: dict[tuple[str, ...], str] = {}
    bodies: dict[tuple[str, ...], str] = {}
    reports: list[tuple[str, tuple | None, set[str]]] = []
    for path, item in _stories_and_briefs(edition):
        headline = _words_for_comparison(item.get("headline") or item.get("title", ""))
        body = _story_copy(item)
        previous = headlines.get(headline) or bodies.get(body)
        if headline:
            headlines.setdefault(headline, path)
        if len(body) >= 5:
            bodies.setdefault(body, path)

        article = _article_key(item)
        dek = _words_for_comparison(item.get("dek") or "")
        terms = set(headline + dek + body) - _COMMON_WORDS
        if previous is None and len(terms) >= (3 if article else 8):
            for other, page, words in reports:
                common = len(words & terms)
                # Measure containment so a short recap cannot hide in a long
                # lead. A common page is supporting evidence, never proof alone.
                overlap = common / min(len(words), len(terms))
                same_page = article is not None and article == page
                if (same_page and common >= 3 and overlap >= 0.25) or (
                    common >= 8 and overlap >= 0.6
                ):
                    previous = other
                    break
            reports.append((path, article, terms))
        if previous:
            yield (
                f"{path} duplicates {previous}. Keep one sourced account, remove "
                "empty departments and update coverage. The lead covers its desk."
            )


def _table(columns: Any, rows: Any, path: str, *, maximum_rows: int = 20) -> str:
    column_values = _array(columns, f"{path}.columns", minimum=1, maximum=8)
    labels = [
        _text(item, f"{path}.columns[{index}]")
        for index, item in enumerate(column_values)
    ]
    row_values = _array(rows, f"{path}.rows", minimum=1, maximum=maximum_rows)
    rendered_rows: list[str] = []
    for row_index, raw_row in enumerate(row_values):
        row = _array(
            raw_row,
            f"{path}.rows[{row_index}]",
            minimum=len(labels),
            maximum=len(labels),
        )
        cells = [
            _text(cell, f"{path}.rows[{row_index}][{cell_index}]", allow_empty=True)
            for cell_index, cell in enumerate(row)
        ]
        rendered_rows.append(
            "<tr>" + "".join(f"<td>{escape(cell)}</td>" for cell in cells) + "</tr>"
        )
    header = "".join(f"<th>{escape(label)}</th>" for label in labels)
    return (
        '<div class="table-scroll" role="region" aria-label="Data table" tabindex="0">'
        f"<table><thead><tr>{header}</tr></thead><tbody>{''.join(rendered_rows)}</tbody></table></div>"
    )


def _render_figure(block: dict[str, Any], path: str, registry: SourceRegistry) -> str:
    _keys(
        block,
        {"type", "url", "data_url", "source_page", "credit", "alt", "caption"},
        path,
    )
    url = _https(block.get("url"), f"{path}.url")
    data_url = _text(block.get("data_url"), f"{path}.data_url")
    if error := _embedded_image_error(data_url):
        raise RenderError(f"{path}.data_url: {error}")
    source_page = _https(block.get("source_page"), f"{path}.source_page")
    credit = _text(block.get("credit"), f"{path}.credit")
    caption = _text(block.get("caption", ""), f"{path}.caption", allow_empty=True)
    alt = (
        _text(block.get("alt", ""), f"{path}.alt", allow_empty=True)
        or caption
        or f"Photo from {credit}"
    )
    registry.add(
        Source(
            "web", f"Image: {credit}", url=source_page, detail=f"Image credit: {credit}"
        )
    )
    return (
        f'<figure data-image-source-url="{escape(url, quote=True)}" '
        f'data-source-page="{escape(source_page, quote=True)}" '
        f'data-image-credit="{escape(credit, quote=True)}">'
        f'<img src="{escape(data_url, quote=True)}" alt="{escape(alt, quote=True)}" '
        'loading="lazy" decoding="async" referrerpolicy="no-referrer">'
        f"<figcaption>{escape(caption)} "
        f"{_external_link(source_page, credit)}</figcaption></figure>"
    )


def _render_blocks(value: Any, path: str, registry: SourceRegistry) -> str:
    blocks = _array(value, path, minimum=1, maximum=20)
    rendered: list[str] = []
    for index, raw_block in enumerate(blocks):
        block_path = f"{path}[{index}]"
        block = _object(raw_block, block_path)
        block_type = _text(block.get("type"), f"{block_path}.type")
        if block_type not in BLOCK_TYPES:
            raise RenderError(f"{block_path}.type is unsupported")
        if block_type == "paragraph":
            _keys(block, {"type", "text"}, block_path)
            rendered.append(
                f"<p>{escape(_text(block.get('text'), f'{block_path}.text'))}</p>"
            )
        elif block_type == "subhead":
            _keys(block, {"type", "text"}, block_path)
            rendered.append(
                f'<h4 class="subhead">{escape(_text(block.get("text"), f"{block_path}.text"))}</h4>'
            )
        elif block_type == "list":
            _keys(block, {"type", "items"}, block_path)
            items = _array(
                block.get("items"), f"{block_path}.items", minimum=1, maximum=20
            )
            body = "".join(
                f"<li>{escape(_text(item, f'{block_path}.items[{item_index}]'))}</li>"
                for item_index, item in enumerate(items)
            )
            rendered.append(f'<ul class="story-list">{body}</ul>')
        elif block_type == "table":
            _keys(block, {"type", "columns", "rows"}, block_path)
            rendered.append(_table(block.get("columns"), block.get("rows"), block_path))
        elif block_type == "figure":
            rendered.append(_render_figure(block, block_path, registry))
        else:
            _keys(block, {"type", "items"}, block_path)
            items = _array(
                block.get("items"), f"{block_path}.items", minimum=1, maximum=8
            )
            briefs: list[str] = []
            for item_index, raw_item in enumerate(items):
                item_path = f"{block_path}.items[{item_index}]"
                item = _object(raw_item, item_path)
                _keys(item, {"title", "body", "source"}, item_path)
                title = _text(item.get("title"), f"{item_path}.title")
                body = _text(item.get("body"), f"{item_path}.body")
                source_markup = ""
                if item.get("source") is not None:
                    source = _source(item.get("source"), f"{item_path}.source")
                    registry.add(source)
                    if source.kind == "web":
                        source_markup = (
                            f" <span>{_external_link(source.url, source.label)}</span>"
                        )
                    else:
                        source_markup = f" <span>Source: {escape(source.label)}</span>"
                briefs.append(
                    f'<div class="brief"><h4>{escape(title)}</h4><p>{escape(body)}{source_markup}</p></div>'
                )
            rendered.append("".join(briefs))
    return "\n".join(rendered)


def _load_policy(value: dict[str, Any]) -> dict[str, Any]:
    policy_version = _text(value.get("policy_version"), "policy.policy_version")
    edition = _object(value.get("edition"), "policy.edition")
    title = _text(edition.get("title"), "policy.edition.title")
    tagline = _text(edition.get("tagline"), "policy.edition.tagline")
    home = _text(edition.get("home_location"), "policy.edition.home_location")
    lead_desk = _text(edition.get("lead_desk"), "policy.edition.lead_desk")
    desks_raw = _array(value.get("desks"), "policy.desks", minimum=1)
    desks: list[dict[str, str]] = []
    for index, raw in enumerate(desks_raw):
        item = _object(raw, f"policy.desks[{index}]")
        key = _text(item.get("key"), f"policy.desks[{index}].key")
        label = _text(item.get("label"), f"policy.desks[{index}].label")
        if not DESK_KEY.fullmatch(key):
            raise RenderError(f"policy.desks[{index}].key is invalid")
        desks.append(
            {"key": key, "label": label, "placement": item.get("placement", "ranked")}
        )
    if len(desks) != len({item["key"] for item in desks}):
        raise RenderError("policy.desks contains duplicate keys")
    if lead_desk != "editorial-choice" and lead_desk not in {
        item["key"] for item in desks
    }:
        raise RenderError("policy lead desk is missing from policy desks")
    return {
        "policy_version": policy_version,
        "title": title,
        "tagline": tagline,
        "home": home,
        "lead_desk": lead_desk,
        "desks": desks,
    }


def _render_lead(value: Any, lead_desk: str, registry: SourceRegistry) -> str:
    lead = _object(value, "edition.lead")
    _keys(
        lead,
        {
            "desk_key",
            "headline",
            "dek",
            "verdict",
            "paragraphs",
            "snapshot",
            "source",
            "figure",
        },
        "edition.lead",
    )
    headline = _text(lead.get("headline"), "edition.lead.headline")
    dek = _text(lead.get("dek"), "edition.lead.dek")
    verdict_html = ""
    if lead.get("verdict") is not None:
        verdict = _object(lead["verdict"], "edition.lead.verdict")
        _keys(verdict, {"label", "tone"}, "edition.lead.verdict")
        label = _text(verdict.get("label"), "edition.lead.verdict.label")
        tone = _text(verdict.get("tone"), "edition.lead.verdict.tone")
        if tone not in VERDICT_TONES:
            raise RenderError(
                "edition.lead.verdict.tone must be stable, watch, or urgent"
            )
        verdict_html = f'<p class="verdict verdict-{tone}">{escape(label)}</p>'
    paragraphs_raw = _array(
        lead.get("paragraphs"), "edition.lead.paragraphs", minimum=1, maximum=2
    )
    paragraphs = [
        _text(item, f"edition.lead.paragraphs[{index}]")
        for index, item in enumerate(paragraphs_raw)
    ]
    source = _source(lead.get("source"), "edition.lead.source")
    registry.add(source)
    snapshot = ""
    if lead.get("snapshot") is not None:
        item = _object(lead.get("snapshot"), "edition.lead.snapshot")
        _keys(item, {"columns", "rows"}, "edition.lead.snapshot")
        snapshot = _table(
            item.get("columns"),
            item.get("rows"),
            "edition.lead.snapshot",
            maximum_rows=5,
        )
    figure = (
        _render_figure(lead["figure"], "edition.lead.figure", registry)
        if "figure" in lead
        else ""
    )
    paragraphs_html = "".join(f"<p>{escape(item)}</p>" for item in paragraphs)
    return (
        f'<article class="lead-story" data-story data-lead-story data-layout-slot="lead" id="lead" '
        f'data-desk-key="{escape(lead_desk, quote=True)}"{_source_attrs(source)}>'
        f'<p class="kicker">{escape(lead_desk.replace("-", " "))}</p>'
        f'<h2>{_sourced_title(source, headline)}</h2><p class="dek">{escape(dek)}</p>{figure}{verdict_html}'
        f'<div class="lead-copy">{paragraphs_html}</div>{snapshot}{_source_line(source)}</article>'
    )


def _weather_icon(conditions: str) -> str:
    """Select a bundled text symbol; the forecast text remains authoritative."""
    patterns = (
        (r"thunder|\bt-?storms?\b", "storm", "ϟ"),
        (r"snow|flurr|sleet|freezing|\bice\b|wintry|hail", "snow", "❄︎"),
        (r"rain|shower|drizzle", "rain", "☂︎"),
        (r"fog|mist|haze|hazy|smoke", "fog", "≡"),
        (r"wind|breez|gust", "wind", "≋"),
        (r"partly|mostly sunny|mostly clear", "partly-cloudy", "⛅︎"),
        (r"cloud|overcast", "cloudy", "☁︎"),
        (r"\bsunny\b|\bsun\b|\bclear\b|\bfair\b", "sunny", "☀︎"),
    )
    kind, symbol = next(
        (
            (kind, symbol)
            for pattern, kind, symbol in patterns
            if re.search(pattern, conditions, re.IGNORECASE)
        ),
        ("unknown", "◇"),
    )
    return (
        f'<span class="weather-icon" data-weather-icon="{kind}" '
        f'aria-hidden="true">{symbol}</span>'
    )


def _render_forecast_day(row: dict[str, str], index: int) -> str:
    day = escape(row["day"])
    label = f"Today <span>{day}</span>" if index == 0 else day
    today_class = " forecast-today" if index == 0 else ""
    temperatures = "".join(
        f"<div><dt>{label}</dt><dd>{escape(row[key]) or '—'}</dd></div>"
        for key, label in (("high", "High"), ("low", "Low"))
    )
    details = "".join(
        f"<div><dt>{label}</dt><dd>{escape(row[key]) or '—'}</dd></div>"
        for key, label in (("wind", "Wind"), ("precip", "Precip"))
    )
    return (
        f'<li class="forecast-day{today_class}" data-weather-day>'
        f'<h3 class="forecast-label">{label}</h3>{_weather_icon(row["conditions"])}'
        f'<dl class="forecast-temperatures">{temperatures}</dl>'
        f'<p class="forecast-conditions">{escape(row["conditions"]) or "Conditions unavailable"}</p>'
        f'<dl class="forecast-details">{details}</dl></li>'
    )


def _render_day_ahead(value: Any, registry: SourceRegistry) -> tuple[str, str, str]:
    day_ahead = _object(value, "edition.day_ahead")
    _keys(day_ahead, {"weather", "email_calendar", "follow_ups"}, "edition.day_ahead")
    weather = _object(day_ahead.get("weather"), "edition.day_ahead.weather")
    _keys(
        weather,
        {"status", "title", "rows", "note", "source"},
        "edition.day_ahead.weather",
    )
    weather_status = _text(weather.get("status"), "edition.day_ahead.weather.status")
    if weather_status not in {"covered", "unavailable"}:
        raise RenderError(
            "edition.day_ahead.weather.status must be covered or unavailable"
        )
    weather_title = _text(weather.get("title"), "edition.day_ahead.weather.title")
    weather_note = _text(weather.get("note"), "edition.day_ahead.weather.note")
    weather_attrs = ""
    weather_heading = escape(weather_title)
    weather_body: str
    if weather_status == "covered":
        source = _source(weather.get("source"), "edition.day_ahead.weather.source")
        registry.add(source)
        weather_attrs = _source_attrs(source)
        weather_heading = _sourced_title(source, weather_title)
        rows = _array(
            weather.get("rows"), "edition.day_ahead.weather.rows", minimum=4, maximum=4
        )
        rendered_days: list[str] = []
        expected = {"day", "conditions", "high", "low", "wind", "precip"}
        for index, raw in enumerate(rows):
            row = _object(raw, f"edition.day_ahead.weather.rows[{index}]")
            _keys(row, expected, f"edition.day_ahead.weather.rows[{index}]")
            rendered_days.append(
                _render_forecast_day(
                    {
                        key: _text(
                            row.get(key),
                            f"edition.day_ahead.weather.rows[{index}].{key}",
                            allow_empty=True,
                        )
                        for key in (
                            "day",
                            "conditions",
                            "high",
                            "low",
                            "wind",
                            "precip",
                        )
                    },
                    index,
                )
            )
        weather_body = (
            '<ul class="forecast-grid" aria-label="Four-day forecast" role="list">'
            f'{"".join(rendered_days)}</ul>'
        )
    else:
        if weather.get("source") is not None:
            source = _source(weather.get("source"), "edition.day_ahead.weather.source")
            registry.add(source)
            weather_attrs = _source_attrs(source)
            weather_heading = _sourced_title(source, weather_title)
        if _array(weather.get("rows"), "edition.day_ahead.weather.rows", maximum=0):
            raise RenderError("unavailable weather must not contain rows")
        weather_body = '<p class="status status-unavailable">Unavailable</p>'
    weather_html = (
        f'<section class="day-ahead-section" id="weather" data-coverage-status="{weather_status}"{weather_attrs}>'
        '<p class="kicker">The day ahead</p>'
        f"<h2>{weather_heading}</h2>{weather_body}"
        f'<p class="weather-note">{escape(weather_note)}</p></section>'
    )

    personal = _object(
        day_ahead.get("email_calendar"), "edition.day_ahead.email_calendar"
    )
    _keys(
        personal,
        {"status", "agenda", "actions", "lookahead", "source"},
        "edition.day_ahead.email_calendar",
    )
    personal_status = _text(
        personal.get("status"), "edition.day_ahead.email_calendar.status"
    )
    if personal_status not in {"covered", "unavailable"}:
        raise RenderError(
            "edition.day_ahead.email_calendar.status must be covered or unavailable"
        )
    personal_attrs = ""
    personal_heading = "Email &amp; Calendar"
    personal_refs: tuple[str, ...] = ()
    if personal.get("source") is not None:
        source = _source(
            personal.get("source"), "edition.day_ahead.email_calendar.source"
        )
        registry.add(source)
        personal_attrs = _source_attrs(source)
        personal_heading = _sourced_title(source, "Email & Calendar")
        personal_refs = source.refs
    elif personal_status == "covered":
        raise RenderError("covered email and calendar needs a source")
    agenda_raw = _array(
        personal.get("agenda"), "edition.day_ahead.email_calendar.agenda", maximum=20
    )
    actions_raw = _array(
        personal.get("actions"), "edition.day_ahead.email_calendar.actions", maximum=20
    )
    lookahead_raw = _array(
        personal.get("lookahead"),
        "edition.day_ahead.email_calendar.lookahead",
        maximum=20,
    )
    # A single connected source can still support its half of the module.
    # Only infer partial coverage from the application's explicit source IDs.
    calendar_only = personal_refs == ("calendar_mcp_server",)
    gmail_only = personal_refs == ("gmail_mcp_server",)
    unsupported = []
    for field, rows, missing in (
        ("agenda", agenda_raw, gmail_only),
        ("lookahead", lookahead_raw, gmail_only),
        ("actions", actions_raw, calendar_only),
    ):
        if rows and missing:
            unsupported.append(
                f"edition.day_ahead.email_calendar.{field} must be empty "
                f"when only {personal_refs[0]} is cited"
            )
    if unsupported:
        raise RenderError(unsupported)
    agenda: list[dict[str, str]] = []
    for index, raw in enumerate(agenda_raw):
        item = _object(raw, f"edition.day_ahead.email_calendar.agenda[{index}]")
        _keys(
            item,
            {"time", "event", "location"},
            f"edition.day_ahead.email_calendar.agenda[{index}]",
        )
        agenda.append(
            {
                key: _text(
                    item.get(key),
                    f"edition.day_ahead.email_calendar.agenda[{index}].{key}",
                    allow_empty=key == "location",
                )
                for key in ("time", "event", "location")
            }
        )
    actions: list[dict[str, str]] = []
    for index, raw in enumerate(actions_raw):
        item = _object(raw, f"edition.day_ahead.email_calendar.actions[{index}]")
        _keys(
            item,
            {"title", "body"},
            f"edition.day_ahead.email_calendar.actions[{index}]",
        )
        actions.append(
            {
                "title": _text(
                    item.get("title"),
                    f"edition.day_ahead.email_calendar.actions[{index}].title",
                ),
                "body": _text(
                    item.get("body"),
                    f"edition.day_ahead.email_calendar.actions[{index}].body",
                ),
            }
        )
    lookahead = [
        _text(item, f"edition.day_ahead.email_calendar.lookahead[{index}]")
        for index, item in enumerate(lookahead_raw)
    ]

    def agenda_table(items: list[dict[str, str]]) -> str:
        if gmail_only:
            return "<p>Calendar unavailable.</p>"
        if not items:
            return "<p>No scheduled items.</p>"
        return _table(
            ["Time", "Event", "Location"],
            [[item["time"], item["event"], item["location"]] for item in items],
            "edition.day_ahead.email_calendar.agenda",
        )

    def actions_html(items: list[dict[str, str]]) -> str:
        if calendar_only:
            return "<p>Gmail unavailable.</p>"
        if not items:
            return "<p>No action-needed mail.</p>"
        return "".join(
            f'<div class="brief"><h4>{escape(item["title"])}</h4><p>{escape(item["body"])}</p></div>'
            for item in items
        )

    if personal_status == "unavailable":
        personal_body = '<p class="status status-unavailable">Unavailable</p>'
    else:
        personal_body = (
            f"<h3>Today’s agenda</h3>{agenda_table(agenda[:4])}"
            f"<h3>Action needed</h3>{actions_html(actions[:2])}"
        )
    personal_html = (
        f'<section class="day-ahead-section" id="email-calendar" data-coverage-status="{personal_status}"{personal_attrs}>'
        f"<h2>{personal_heading}</h2>{personal_body}</section>"
    )

    overflow: list[str] = []
    if agenda[4:]:
        overflow.append(
            f"<div><h3>More on today’s agenda</h3>{agenda_table(agenda[4:])}</div>"
        )
    if actions[2:]:
        overflow.append(
            f"<div><h3>More action-needed mail</h3>{actions_html(actions[2:])}</div>"
        )
    if lookahead:
        items = "".join(f"<li>{escape(item)}</li>" for item in lookahead)
        overflow.append(
            f'<div><h3>Three-day look-ahead</h3><ul class="story-list">{items}</ul></div>'
        )
    continuation = ""
    if overflow:
        continuation = (
            '<section class="continuation" id="day-ahead-continuation" '
            'aria-labelledby="day-ahead-continuation-heading">'
            '<h2 id="day-ahead-continuation-heading">The Day Ahead</h2>'
            f'<div class="day-ahead-continuation-grid">{"".join(overflow)}</div></section>'
        )
    return weather_html, personal_html, continuation


def _render_follow_ups(items, today, registry, personal):
    """Keep the planning window separate from the visible three-day agenda."""
    if not items:
        return ""
    permitted = set((personal.get("source") or {}).get("refs", []))
    permitted.intersection_update({"gmail_mcp_server", "calendar_mcp_server"})
    if personal["status"] != "covered":
        permitted.clear()
    seen = set()
    rendered = []
    for i, item in enumerate(items):
        path = f"edition.day_ahead.follow_ups[{i}]"
        kind = item["kind"]
        try:
            start = date.fromisoformat(item["date"])
            end = date.fromisoformat(item.get("end_date", item["date"]))
        except ValueError as exc:
            raise RenderError(f"{path} needs local dates in YYYY-MM-DD format") from exc
        days = (start - today).days
        if end < start or end < today or days > 7:
            raise RenderError(f"{path} must be underway or within seven days")
        if kind in {"birthday", "holiday"} and days not in (0, 7):
            raise RenderError(f"{path} reminder is due only today or a week ahead")
        title = _text(item["title"], f"{path}.title")
        body = _text(item["body"], f"{path}.body")
        key = (start, _words_for_comparison(title))
        if key in seen:
            raise RenderError(f"{path} repeats a follow-up for the same date")
        seen.add(key)
        sources = [
            _source(s, f"{path}.sources[{j}]") for j, s in enumerate(item["sources"])
        ]
        refs = {ref for s in sources for ref in s.refs}
        if (
            not (refs & permitted)
            or (refs & {"gmail_mcp_server", "calendar_mcp_server"}) - permitted
        ):
            raise RenderError(f"{path} must cite a checked Gmail or Calendar source")
        citations = []
        for source in sources:
            registry.add(source)
            citations.append(
                f"<div{_source_attrs(source)}>{_source_line(source)}</div>"
            )
        when = "Today" if days == 0 else start.strftime("%b %d")
        if end > start:
            when += " – " + end.strftime("%b %d")
        rendered.append(
            f'<article class="brief"><h3>{escape(title)}</h3>'
            f'<p><strong>{when}</strong> · {escape(body)}</p>{"".join(citations)}</article>'
        )
    return (
        '<section class="day-ahead-section" id="follow-ups"><h2>Coming up</h2>'
        + "".join(rendered)
        + "</section>"
    )


def _render_scoreboard(board, registry):
    """Each row owns its evidence, including when only one league is available."""
    if board is None:
        return ""
    tables = []
    for key, fields, headings in (
        (
            "teams",
            ("team", "last", "record", "next"),
            ("Team", "Last result", "Record", "Next game (ET)"),
        ),
        (
            "fantasy",
            ("league", "score", "projected"),
            ("Fantasy league", "Score", "Projected final"),
        ),
    ):
        if not board[key]:
            continue
        seen = set()
        rows = []
        alerts = []
        for i, row in enumerate(board[key]):
            path = f"edition.scoreboard.{key}[{i}]"
            source = _source(row["source"], f"{path}.source")
            if key == "teams" and source.kind != "web":
                raise RenderError(
                    f"{path}.source needs an official HTTPS schedule or game page"
                )
            if key == "fantasy" and "espn_mcp_server" not in source.refs:
                raise RenderError(
                    f"{path}.source needs connected espn_mcp_server evidence"
                )
            registry.add(source)
            name, *values = (_text(row[field], f"{path}.{field}") for field in fields)
            identity = _words_for_comparison(name)
            if identity in seen:
                raise RenderError(f"{path} repeats a scoreboard row")
            seen.add(identity)
            cells = "".join(f"<td>{escape(value)}</td>" for value in values)
            label = _sourced_title(source, name)
            if "live" in row:
                live = _text(row["live"], f"{path}.live")
                label += f'<br><span class="live">Live · {escape(live)}</span>'
            rows.append(
                f'<tr data-score-row="{key}"{_source_attrs(source)}><th scope="row">{label}</th>{cells}</tr>'
            )
            if "alert" in row:
                alert = _text(row["alert"], f"{path}.alert")
                alerts.append(
                    f'<p class="fantasy-alert"{_source_attrs(source)}><strong>{escape(name)}</strong> · {escape(alert)}</p>'
                )
        header = "".join(f'<th scope="col">{heading}</th>' for heading in headings)
        caption = (
            "Team scores and schedule" if key == "teams" else "Fantasy football · ESPN"
        )
        tables.append(
            f'<table><caption>{caption}</caption><thead><tr>{header}</tr></thead><tbody>{"".join(rows)}</tbody></table>{"".join(alerts)}'
        )
    if not tables:
        raise RenderError("Omit edition.scoreboard when both arrays are empty")
    return (
        '<section class="department scoreboard" data-department="sports" data-desk-key="sports" id="sports" aria-labelledby="sports-heading">'
        '<h2 id="sports-heading">Sports</h2>' + "".join(tables) + "</section>"
    )


def _render_operations(value: Any, registry: SourceRegistry) -> str:
    modules = _array(value, "edition.operations_details", minimum=0, maximum=8)
    if not modules:
        return ""
    rendered: list[str] = []
    for index, raw in enumerate(modules):
        path = f"edition.operations_details[{index}]"
        item = _object(raw, path)
        _keys(item, {"title", "source", "blocks"}, path)
        title = _text(item.get("title"), f"{path}.title")
        source = _source(item.get("source"), f"{path}.source")
        registry.add(source)
        blocks = _render_blocks(item.get("blocks"), f"{path}.blocks", registry)
        rendered.append(
            f'<article class="report-block" data-story data-desk-key="cluster-infrastructure"{_source_attrs(source)}><h3>{_sourced_title(source, title)}</h3>{blocks}</article>'
        )
    return (
        '<section class="continuation" id="operations-continuation" data-lead-continuation '
        'aria-labelledby="operations-continuation-heading">'
        '<h2 id="operations-continuation-heading">Operations Briefing</h2>'
        f'<div class="operations-flow">{"".join(rendered)}</div></section>'
    )


class VisibleText(HTMLParser):
    """Collect text for the word count without counting CSS or JavaScript."""

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self.hidden = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style"}:
            self.hidden = True

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style"}:
            self.hidden = False

    def handle_data(self, data: str) -> None:
        if not self.hidden:
            self.parts.append(data)


class DepartmentIds(HTMLParser):
    """Allocate section and heading IDs without changing semantic desk keys."""

    def __init__(self, *fragments: str) -> None:
        super().__init__()
        self.used: set[str] = set()
        self.anchors: dict[str, str] = {}
        for fragment in fragments:
            self.feed(fragment)
        self.close()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        element_id = dict(attrs).get("id")
        if element_id:
            self.used.add(element_id)

    def allocate(self, key: str) -> str:
        anchor = key
        suffix = 0
        while {anchor, f"{anchor}-heading"} & self.used:
            suffix += 1
            anchor = f"department-{key}"
            if suffix > 1:
                anchor += f"-{suffix}"
        self.used.update((anchor, f"{anchor}-heading"))
        self.anchors[key] = anchor
        return anchor


def _render_departments(
    value: Any, registry: SourceRegistry, ids: DepartmentIds
) -> tuple[str, list[tuple[str, str]]]:
    departments = _array(value, "edition.departments", maximum=20)
    rendered: list[str] = []
    navigation: list[tuple[str, str]] = []
    seen: set[str] = set()
    for index, raw in enumerate(departments):
        path = f"edition.departments[{index}]"
        department = _object(raw, path)
        _keys(department, {"desk_key", "title", "stories"}, path)
        key = _text(department.get("desk_key"), f"{path}.desk_key")
        if not DESK_KEY.fullmatch(key):
            raise RenderError(f"{path}.desk_key is invalid")
        if key in seen:
            raise RenderError(f"edition.departments contains duplicate desk key {key}")
        seen.add(key)
        anchor = ids.allocate(key)
        title = _text(department.get("title"), f"{path}.title")
        stories_raw = _array(
            department.get("stories"), f"{path}.stories", minimum=1, maximum=8
        )
        stories: list[str] = []
        for story_index, raw_story in enumerate(stories_raw):
            story_path = f"{path}.stories[{story_index}]"
            story = _object(raw_story, story_path)
            _keys(story, {"headline", "dek", "source", "blocks"}, story_path)
            headline = _text(story.get("headline"), f"{story_path}.headline")
            dek = _text(story.get("dek"), f"{story_path}.dek")
            source = _source(story.get("source"), f"{story_path}.source")
            registry.add(source)
            body = _render_blocks(story.get("blocks"), f"{story_path}.blocks", registry)
            dek_html = f'<p class="dek">{escape(dek)}</p>'
            opinion = '<p class="kicker">Opinion</p>' if key == "opinion" else ""
            stories.append(
                f'<article class="department-story" data-story data-desk-key="{escape(key, quote=True)}"'
                f"{_source_attrs(source)}>{opinion}<h3>{_sourced_title(source, headline)}</h3>{dek_html}"
                f'<div class="story-body">{body}</div>{_source_line(source)}</article>'
            )
        rendered.append(
            f'<section class="department" data-department="{escape(key, quote=True)}" id="{anchor}" '
            f'aria-labelledby="{anchor}-heading"><h2 id="{anchor}-heading">'
            f'{escape(title)}</h2><div class="department-stories">{"".join(stories)}</div></section>'
        )
        navigation.append((key, title))
    return "\n".join(rendered), navigation


def _coverage_manifest(
    value: Any,
    policy: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, str]]:
    items = _array(value, "edition.coverage", minimum=len(policy["desks"]), maximum=40)
    policy_labels = {item["key"]: item["label"] for item in policy["desks"]}
    manifest_desks: list[dict[str, str]] = []
    statuses: dict[str, str] = {}
    for index, raw in enumerate(items):
        path = f"edition.coverage[{index}]"
        item = _object(raw, path)
        _keys(item, {"desk_key", "label", "status", "personal_alert"}, path)
        key = _text(item.get("desk_key"), f"{path}.desk_key")
        if not DESK_KEY.fullmatch(key):
            raise RenderError(f"{path}.desk_key is invalid")
        if key in statuses:
            raise RenderError(f"edition.coverage contains duplicate desk key {key}")
        label = _text(item.get("label", policy_labels.get(key)), f"{path}.label")
        if key in policy_labels and label != policy_labels[key]:
            raise RenderError(f"{path}.label must match the edition policy")
        status = _text(item.get("status"), f"{path}.status")
        if status not in STATUSES:
            raise RenderError(f"{path}.status must be covered, quiet, or unavailable")
        if (key == "health" and status == "covered") != ("personal_alert" in item):
            raise RenderError(
                f"{path}.personal_alert is required only for a confirmed personally relevant Health alert. Otherwise omit Health and the flag."
            )
        statuses[key] = status
        manifest_desks.append({"key": key, "label": label, "status": status})
    missing = sorted(set(policy_labels) - set(statuses))
    if missing:
        raise RenderError(
            f"edition.coverage omits policy desk(s): {', '.join(missing)}"
        )
    manifest = {
        "policy_version": policy["policy_version"],
        "lead_desk": policy["lead_desk"],
        "desks": manifest_desks,
    }
    return manifest, statuses


# Only link articles on the named publisher's site. Feed redirects, unknown
# scopes and syndicated off-site links need a page read before publication.
_PUBLISHERS = {
    "aldf": ("aldf.org", "Animal Legal Defense Fund"),
    "huggingface": ("huggingface.co", "Hugging Face"),
    "nomadicmatt": ("www.nomadicmatt.com", "Nomadic Matt"),
    "npr_news": ("www.npr.org", "NPR"),
    "nvidia_developer": ("developer.nvidia.com", "NVIDIA Developer"),
    "nyfocus": ("nysfocus.com", "New York Focus"),
    "openai_news": ("openai.com", "OpenAI"),
    "semianalysis": ("newsletter.semianalysis.com", "SemiAnalysis"),
    **{
        f"mit_{topic}_review": ("www.technologyreview.com", "MIT Technology Review")
        for topic in ("ai", "computing", "culture")
    },
}


def _feed_links(items, edition, registry):
    """Show dated publisher links separately from verified desk coverage."""
    if not items:
        return ""
    candidates = []
    for item in items:
        if not isinstance(item, dict):
            continue
        title, url, scope, rank = (
            item.get(k) for k in ("title", "url", "feed_scope", "rank")
        )
        if not all(isinstance(s, str) and s.strip() for s in (title, url, scope)):
            continue
        if scope not in _PUBLISHERS or type(rank) is not int or rank not in range(3):
            continue
        if (
            len(title) > 240
            or len(url) > 2048
            or _contract["copy_issue"](title)
            or _contract["copy_issue"](url)
            or any(c in title + url for c in ("<", ">", "`", "@@"))
            or not (title + url).isprintable()
            or re.search(r"""[\s\\"']""", url)
        ):
            continue
        host, label = _PUBLISHERS[scope]
        try:
            parsed = urlsplit(url)
            published = datetime.fromisoformat(item.get("published"))
        except (TypeError, ValueError):
            continue
        if (
            parsed.scheme != "https"
            or parsed.netloc.lower() != host
            or not parsed.path.strip("/")
            or published.tzinfo is None
        ):
            continue
        candidates.append((rank, published, host, label, title.strip(), url))

    articles = registry.articles()
    titles = {
        _words_for_comparison(story.get("headline") or story.get("title") or "")
        for _, story in _stories_and_briefs(edition)
    }
    publishers = set()
    links = []
    for _, published, host, label, title, url in sorted(
        candidates, key=lambda row: (row[0], -row[1].timestamp())
    ):
        article, words = _url_key(url), _words_for_comparison(title)
        if not words or article in articles or words in titles or host in publishers:
            continue
        articles.add(article)
        titles.add(words)
        publishers.add(host)
        registry.add(Source("web", label, url))
        links.append(
            f'<li data-feed-headline data-source-kind="web" data-source-url="{escape(url)}">'
            f'<p class="kicker">{escape(label)} · <time datetime="{published.date()}">'
            f"{published:%b} {published.day}</time></p>"
            f"<h3>{_external_link(url, title)}</h3></li>"
        )
        if len(links) == 4:
            break
    if not links:
        return ""
    return (
        '<section class="department" id="from-feeds" aria-labelledby="from-feeds-heading">'
        '<h2 id="from-feeds-heading">From your feeds</h2>'
        '<ul class="feed-headlines" aria-label="Publisher headlines">'
        + "".join(links)
        + "</ul></section>"
    )


def render_daybook(
    edition_value: dict[str, Any],
    policy_value: dict[str, Any],
    template: str,
    *,
    feed_headlines=(),
) -> tuple[str, dict[str, Any], dict[str, int]]:
    edition, input_errors = _prepare_edition(edition_value)
    if input_errors:
        raise RenderError(input_errors)
    policy = _load_policy(policy_value)
    _keys(
        edition,
        {
            "format",
            "policy_version",
            "generated_at",
            "description",
            "lead",
            "day_ahead",
            "scoreboard",
            "operations_details",
            "departments",
            "coverage",
        },
        "edition",
    )
    if _text(edition.get("format"), "edition.format") != FORMAT_VERSION:
        raise RenderError(f"edition.format must be {FORMAT_VERSION}")
    if (
        _text(edition.get("policy_version"), "edition.policy_version")
        != policy["policy_version"]
    ):
        raise RenderError("edition.policy_version must match the edition policy")
    generated = _object(edition.get("generated_at"), "edition.generated_at")
    _keys(generated, {"iso", "display", "issue_label"}, "edition.generated_at")
    generated_iso = _text(generated.get("iso"), "edition.generated_at.iso")
    try:
        generated_timestamp = datetime.fromisoformat(
            generated_iso.replace("Z", "+00:00")
        )
    except ValueError as exc:
        raise RenderError(
            "edition.generated_at.iso must be an ISO 8601 timestamp"
        ) from exc
    if generated_timestamp.tzinfo is None:
        raise RenderError("edition.generated_at.iso must include a UTC offset")
    generated_display = _text(generated.get("display"), "edition.generated_at.display")
    issue_label = _text(
        generated.get("issue_label"), "edition.generated_at.issue_label"
    )
    description = _text(edition.get("description"), "edition.description")

    registry = SourceRegistry()
    lead_key = _text(edition["lead"].get("desk_key"), "edition.lead.desk_key")
    if lead_key in {
        "opinion",
        "weather",
        "email-calendar",
        "sports",
    } or lead_key not in {item["key"] for item in policy["desks"]}:
        raise RenderError("edition.lead.desk_key must select a policy news desk")
    if policy["lead_desk"] != "editorial-choice" and lead_key != policy["lead_desk"]:
        raise RenderError("edition.lead.desk_key must match the fixed policy lead")
    lead_html = _render_lead(edition.get("lead"), lead_key, registry)
    weather_html, day_ahead_html, day_ahead_continuation = _render_day_ahead(
        edition.get("day_ahead"), registry
    )
    day = edition["day_ahead"]
    follow_ups = _render_follow_ups(
        day.get("follow_ups", []),
        generated_timestamp.date(),
        registry,
        day["email_calendar"],
    )
    scoreboard = _render_scoreboard(edition.get("scoreboard"), registry)
    operations_html = _render_operations(edition.get("operations_details"), registry)
    department_ids = DepartmentIds(
        template,
        lead_html,
        weather_html,
        day_ahead_html,
        day_ahead_continuation,
        follow_ups,
        scoreboard,
        operations_html,
    )
    rail_keys = {item["key"] for item in policy["desks"] if item["placement"] == "rail"}
    departments = edition.get("departments", [])
    if any(item["desk_key"] == "sports" for item in departments):
        raise RenderError("Use edition.scoreboard instead of a Sports article")
    departments_html, main_navigation = _render_departments(
        [item for item in departments if item["desk_key"] not in rail_keys],
        registry,
        department_ids,
    )
    feature_html, feature_navigation = _render_departments(
        [item for item in departments if item["desk_key"] == "health"],
        registry,
        department_ids,
    )
    rail_html, rail_navigation = _render_departments(
        [item for item in departments if item["desk_key"] in rail_keys - {"health"}],
        registry,
        department_ids,
    )
    navigation = main_navigation + feature_navigation + rail_navigation
    feeds = _feed_links(feed_headlines, edition, registry)
    departments_html += feeds
    if scoreboard:
        department_ids.anchors["sports"] = "sports"
        navigation.append(("sports", "Sports"))
        departments_html += scoreboard
    manifest, statuses = _coverage_manifest(edition.get("coverage"), policy)

    manifest["lead_desk"] = lead_key
    # Report duplicate and coverage problems together.
    errors = _validation_errors()
    if statuses.get(lead_key) != "covered":
        errors.append("the selected lead desk must be covered")
    if operations_html and statuses.get("cluster-infrastructure") != "covered":
        errors.append("operations_details requires covered cluster-infrastructure")
    if statuses.get("weather") != _text(
        _object(edition["day_ahead"]["weather"], "edition.day_ahead.weather").get(
            "status"
        ),
        "edition.day_ahead.weather.status",
    ):
        errors.append("weather coverage status must match day_ahead.weather.status")
    if statuses.get("email-calendar") != _text(
        _object(
            edition["day_ahead"]["email_calendar"], "edition.day_ahead.email_calendar"
        ).get("status"),
        "edition.day_ahead.email_calendar.status",
    ):
        errors.append(
            "email-calendar coverage status must match day_ahead.email_calendar.status"
        )
    for key, _ in navigation:
        if statuses.get(key) != "covered":
            errors.append(f"department {key} must have covered status")
    reported_keys = {lead_key, "weather", "email-calendar"} | {
        key for key, _ in navigation
    }
    if operations_html:
        reported_keys.add("cluster-infrastructure")
    for key, status in statuses.items():
        if status == "covered" and key not in reported_keys:
            errors.append(f"covered desk {key} must have reporting")
    errors.extend(_duplicate_story_errors(edition))
    if errors:
        raise RenderError(errors)

    lead_label = next(
        item["label"] for item in policy["desks"] if item["key"] == lead_key
    )
    rail_items = [("lead", lead_label)] + [
        (department_ids.anchors[key], label)
        for key, label in navigation
        if key != lead_key
    ]
    if feeds:
        rail_items.insert(1 + len(main_navigation), ("from-feeds", "From your feeds"))
    rail_items.append(("weather", "The Day Ahead"))
    if follow_ups:
        rail_items.append(("follow-ups", "Coming up"))
    if operations_html:
        rail_items.append(("operations-continuation", "Operations"))
    department_rail = "\n".join(
        f'<a href="#{escape(anchor, quote=True)}">{escape(label)}</a>'
        for anchor, label in rail_items
    )
    strap = (
        f'<time datetime="{escape(generated_iso, quote=True)}">{escape(generated_display)}</time>'
        f"<span>{escape(issue_label)}</span>"
    )
    footer = f'{policy["title"]} · {issue_label} · {policy["home"]}'
    replacements = {
        "@@POLICY_VERSION@@": escape(policy["policy_version"], quote=True),
        "@@DESCRIPTION@@": escape(description, quote=True),
        "@@TITLE@@": escape(policy["title"]),
        "@@TAGLINE@@": escape(policy["tagline"]),
        "@@EDITION_STRAP@@": strap,
        "@@DEPARTMENT_RAIL@@": department_rail,
        "@@LEAD_STORY@@": lead_html,
        "@@WEATHER@@": weather_html,
        "@@DAY_AHEAD@@": day_ahead_html + follow_ups,
        "@@DAY_AHEAD_CONTINUATION@@": day_ahead_continuation,
        "@@OPERATIONS_CONTINUATION@@": operations_html,
        "@@DEPARTMENTS@@": departments_html,
        "@@RAIL_DEPARTMENTS@@": rail_html,
        "@@RAIL_FEATURE@@": feature_html,
        "@@FOOTER@@": escape(footer),
    }
    document = template
    for token, replacement in replacements.items():
        if document.count(token) == 0:
            raise RenderError(f"template is missing required token {token}")
        document = document.replace(token, replacement)
    leftovers = sorted(set(SENTINEL.findall(document)))
    if leftovers:
        raise RenderError(
            f"rendered document contains unresolved token(s): {', '.join(leftovers)}"
        )
    if f'data-daybook-version="{DAYBOOK_VERSION}"' not in document:
        raise RenderError("template has the wrong daybook version")
    if f'data-template-version="{TEMPLATE_VERSION}"' not in document:
        raise RenderError("template has the wrong template version")
    visible = VisibleText()
    visible.feed(document)
    visible.close()
    metrics = {
        "coverage_items": len(manifest["desks"]),
        "departments": len(navigation),
        "sources": registry.count,
        "words": _words(visible.parts),
    }
    return document.rstrip() + "\n", manifest, metrics


def main(argv: list[str]) -> int:
    if len(argv) not in (6, 7):
        print(
            json.dumps(
                {
                    "passed": False,
                    "errors": [
                        "usage: render_daybook.py EDITION_JSON EDITION_POLICY_JSON "
                        "TEMPLATE_HTML OUTPUT_HTML COVERAGE_JSON [FEED_HEADLINES_JSON]"
                    ],
                }
            )
        )
        return 2
    try:
        edition = _read_json(Path(argv[1]), "edition JSON")
        policy = _read_json(Path(argv[2]), "edition policy")
        template = Path(argv[3]).read_text(encoding="utf-8")
        feeds = _read_json(Path(argv[6]), "feed headlines") if len(argv) == 7 else {}
        document, manifest, metrics = render_daybook(
            edition, policy, template, feed_headlines=feeds.get("items", [])
        )
        Path(argv[4]).write_text(document, encoding="utf-8")
        Path(argv[5]).write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    except (OSError, UnicodeError, RenderError) as exc:
        errors = (
            exc.errors
            if isinstance(exc, RenderError)
            else _validation_errors([str(exc)])
        )
        print(
            json.dumps(
                {
                    "passed": False,
                    "errors": errors,
                    "error_count": errors.error_count,
                    "errors_truncated": errors.errors_truncated,
                },
                indent=2,
                sort_keys=True,
            )
        )
        return 1
    print(
        json.dumps(
            {"passed": True, "errors": [], "metrics": metrics}, indent=2, sort_keys=True
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
