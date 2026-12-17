#!/usr/bin/env python3
"""Validate a Daily Daedalus HTML document using only Python's stdlib."""

from __future__ import annotations

import json
import re
import runpy
import sys
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

_contract = runpy.run_path(str(Path(__file__).with_name("edition_contract.py")))
_embedded_image_error = _contract["embedded_image_error"]
_copy_issue = _contract["copy_issue"]
DAYBOOK_VERSION = "4"
TEMPLATE_VERSION = "daybook-v4"
DESK_KEY = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
COVERAGE_STATUSES = frozenset({"covered", "quiet", "unavailable"})
LEAD_LAYOUTS = frozenset({"split"})
SOURCE_KINDS = frozenset({"tool", "web"})
TOOL_SOURCE_REF = re.compile(r"^[a-z0-9_-]+(?:\s*,\s*[a-z0-9_-]+)*$")
BANNED_IMAGE_PATTERN = re.compile(
    r"(?:AI-generated|generated[-_ ]image|/api/generated-image/)",
    re.IGNORECASE,
)


def _attrs(values: list[tuple[str, str | None]]) -> dict[str, str]:
    return {key.lower(): value or "" for key, value in values}


def _is_https(value: str) -> bool:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return False
    return parsed.scheme == "https" and bool(parsed.netloc) and not parsed.username


def _tool_source_refs(value: str) -> list[str]:
    if not TOOL_SOURCE_REF.fullmatch(value):
        return []
    return [item.strip() for item in value.split(",")]


@dataclass
class FigureRecord:
    attrs: dict[str, str]
    images: list[dict[str, str]] = field(default_factory=list)
    has_caption: bool = False
    caption_text: list[str] = field(default_factory=list)
    caption_links: list[str] = field(default_factory=list)


@dataclass
class SourceRecord:
    attrs: dict[str, str]
    depth: int
    links: list[str] = field(default_factory=list)


@dataclass
class DeskManifest:
    policy_version: str = ""
    lead_desk: str = ""
    desks: list[dict[str, str]] = field(default_factory=list)


@dataclass
class EditionPolicy:
    policy_version: str = ""
    title: str = ""
    tagline: str = ""
    lead_desk: str = ""
    desks: list[dict[str, str]] = field(default_factory=list)


class DaybookParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[str] = []
        self.html_attrs: dict[str, str] = {}
        self.meta: list[dict[str, str]] = []
        self.stylesheets: list[str] = []
        self.external_assets: list[str] = []
        self.duplicate_ids: list[str] = []
        self.style_chunks: list[str] = []
        self._in_style = False
        self.script_count = 0
        self.main_count = 0
        self.header_count = 0
        self.footer_count = 0
        self.nav_labels: list[str] = []
        self.title_count = 0
        self.title_text: list[str] = []
        self.h1_count = 0
        self.h1_text: list[str] = []
        self.heading_levels: list[int] = []
        self.links: list[dict[str, str]] = []
        self.figures: list[FigureRecord] = []
        self._figure_stack: list[FigureRecord] = []
        self.orphan_images: list[dict[str, str]] = []
        self.sources: list[SourceRecord] = []
        self._source_stack: list[SourceRecord] = []
        self.day_ahead_attrs: dict[str, dict[str, str]] = {}
        self.score_rows: list[dict[str, str]] = []
        self.story_attrs: list[dict[str, str]] = []
        self.lead_story_attrs: list[dict[str, str]] = []
        self.edition_strap_count = 0
        self.edition_strap_classes: list[set[str]] = []
        self.edition_tagline_count = 0
        self.edition_tagline_text: list[str] = []
        self._tagline_depth: int | None = None
        self.department_rail_count = 0
        self.department_rail_classes: list[set[str]] = []
        self.lead_grid_count = 0
        self.lead_grid_classes: list[set[str]] = []
        self.lead_story_count = 0
        self.lead_layouts: list[str] = []
        self.lead_story_classes: list[set[str]] = []
        self.lead_story_inside_grid = False
        self.lead_story_text: list[str] = []
        self.lead_continuation_count = 0
        self.lead_continuation_inside_grid = False
        self.day_ahead_count = 0
        self.day_ahead_inside_grid = False
        self._lead_grid_depth: int | None = None
        self._lead_story_depth: int | None = None
        self.department_count = 0
        self.ids: set[str] = set()
        self.text_chunks: list[str] = []
        self.copy_error = ""

    def check_copy(self, text: str) -> None:
        if not self.copy_error and (issue := _copy_issue(text)):
            self.copy_error = f"HTML line {self.getpos()[0]} {issue}"

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        values = _attrs(attrs)
        for attr in ("alt", "title", "aria-label"):
            if attr in values:
                self.check_copy(values[attr])
        if tag == "meta" and values.get("name") == "description":
            self.check_copy(values.get("content", ""))
        self.stack.append(tag)
        element_id = values.get("id")
        if element_id:
            if element_id in self.ids:
                self.duplicate_ids.append(element_id)
            self.ids.add(element_id)
        if tag not in {"a", "img"}:
            for key in ("src", "srcset", "poster", "data"):
                if values.get(key):
                    self.external_assets.append(tag)
        if tag == "link" or (tag == "img" and values.get("srcset")):
            self.external_assets.append(tag)
        if tag in {"iframe", "object", "embed", "svg"}:
            self.external_assets.append(tag)
        if any(key.startswith("on") for key in values):
            self.external_assets.append("event handler")
        if element_id in {"weather", "email-calendar"}:
            self.day_ahead_attrs[element_id] = values
        if (
            "data-source-kind" in values
            or "report-block" in values.get("class", "").split()
        ):
            record = SourceRecord(values, len(self.stack))
            self.sources.append(record)
            self._source_stack.append(record)
        if "data-edition-strap" in values:
            self.edition_strap_count += 1
            self.edition_strap_classes.append(set(values.get("class", "").split()))
        if "data-edition-tagline" in values:
            self.edition_tagline_count += 1
            self._tagline_depth = len(self.stack)
        if "data-department-rail" in values:
            self.department_rail_count += 1
            self.department_rail_classes.append(set(values.get("class", "").split()))
        if "data-lead-grid" in values:
            self.lead_grid_count += 1
            self.lead_layouts.append(values.get("data-lead-layout", ""))
            self.lead_grid_classes.append(set(values.get("class", "").split()))
            self._lead_grid_depth = len(self.stack)
        if "data-lead-continuation" in values:
            self.lead_continuation_count += 1
            if self._lead_grid_depth is not None:
                self.lead_continuation_inside_grid = True
        if "data-day-ahead" in values:
            self.day_ahead_count += 1
            if self._lead_grid_depth is not None:
                self.day_ahead_inside_grid = True
        if tag == "section":
            if "data-department" in values:
                self.department_count += 1

        if tag == "html":
            self.html_attrs = values
        elif tag == "meta":
            self.meta.append(values)
        elif tag == "link" and "stylesheet" in values.get("rel", "").lower():
            self.stylesheets.append(values.get("href", ""))
        elif tag == "style":
            self._in_style = True
        elif tag == "script":
            self.script_count += 1
        elif tag == "main":
            self.main_count += 1
        elif tag == "header":
            self.header_count += 1
        elif tag == "footer":
            self.footer_count += 1
        elif tag == "nav":
            self.nav_labels.append(values.get("aria-label", ""))
        elif tag == "title":
            self.title_count += 1
        elif tag == "h1":
            self.h1_count += 1
            self.heading_levels.append(1)
        elif re.fullmatch(r"h[2-6]", tag):
            self.heading_levels.append(int(tag[1]))
        elif tag == "a":
            link = dict(values)
            self.links.append(link)
            for record in self._source_stack:
                record.links.append(values.get("href", ""))
            if self._figure_stack and "figcaption" in self.stack:
                self._figure_stack[-1].caption_links.append(values.get("href", ""))
        elif tag == "tr" and "data-score-row" in values:
            self.score_rows.append(values)
        elif tag == "article" and "data-story" in values:
            self.story_attrs.append(values)
            if "data-lead-story" in values:
                self.lead_story_count += 1
                self.lead_story_attrs.append(values)
                self.lead_story_classes.append(set(values.get("class", "").split()))
                self._lead_story_depth = len(self.stack)
                if self._lead_grid_depth is not None:
                    self.lead_story_inside_grid = True
        elif tag == "figure":
            record = FigureRecord(values)
            self.figures.append(record)
            self._figure_stack.append(record)
        elif tag == "figcaption" and self._figure_stack:
            self._figure_stack[-1].has_caption = True
        elif tag == "img":
            if self._figure_stack:
                self._figure_stack[-1].images.append(values)
            else:
                self.orphan_images.append(values)

        if tag in {
            "area",
            "base",
            "br",
            "col",
            "embed",
            "hr",
            "img",
            "input",
            "link",
            "meta",
            "param",
            "source",
            "track",
            "wbr",
        }:
            self.handle_endtag(tag)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag == "style":
            self._in_style = False
        elif tag == "figure" and self._figure_stack:
            self._figure_stack.pop()

        if tag in self.stack:
            reverse_index = self.stack[::-1].index(tag)
            del self.stack[len(self.stack) - reverse_index - 1 :]
        while self._source_stack and self._source_stack[-1].depth > len(self.stack):
            self._source_stack.pop()
        if self._tagline_depth is not None and self._tagline_depth > len(self.stack):
            self._tagline_depth = None
        if self._lead_grid_depth is not None and self._lead_grid_depth > len(
            self.stack
        ):
            self._lead_grid_depth = None
        if self._lead_story_depth is not None and self._lead_story_depth > len(
            self.stack
        ):
            self._lead_story_depth = None

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self.style_chunks.append(data)
            return
        stripped = data.strip()
        if not stripped:
            return
        self.check_copy(stripped)
        self.text_chunks.append(stripped)
        if "title" in self.stack:
            self.title_text.append(stripped)
        if "h1" in self.stack:
            self.h1_text.append(stripped)
        if self._tagline_depth is not None:
            self.edition_tagline_text.append(stripped)
        if self._lead_story_depth is not None:
            self.lead_story_text.append(stripped)
        if self._figure_stack and "figcaption" in self.stack:
            self._figure_stack[-1].caption_text.append(stripped)


def _read_json_object(path: Path, label: str, errors: list[str]) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        errors.append(f"{label} is unreadable: {exc}")
        return {}
    if not isinstance(value, dict):
        errors.append(f"{label} must be a JSON object")
        return {}
    return value


def _normalize_desks(
    value: Any, collection_label: str, errors: list[str]
) -> list[dict[str, str]]:
    if not isinstance(value, list) or not value:
        errors.append(f"{collection_label} must contain a non-empty desks list")
        return []

    normalized: list[dict[str, str]] = []
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            errors.append(f"{collection_label} desk {index} must be an object")
            continue
        key = item.get("key")
        desk_label = item.get("label")
        if not isinstance(key, str) or not DESK_KEY.fullmatch(key):
            errors.append(f"desk {index} has an invalid key")
            continue
        if not isinstance(desk_label, str) or not desk_label.strip():
            errors.append(f"desk {key} has an empty label")
            continue
        normalized.append({"key": key, "label": desk_label.strip()})

    keys = [item["key"] for item in normalized]
    if len(keys) != len(set(keys)):
        errors.append(f"{collection_label} contains duplicate desk keys")
    return normalized


def _load_manifest(path: Path, errors: list[str]) -> DeskManifest:
    value = _read_json_object(path, "coverage manifest", errors)
    policy_version = value.get("policy_version", "")
    lead_desk = value.get("lead_desk", "")
    if not isinstance(policy_version, str) or not policy_version.strip():
        errors.append("coverage manifest needs a non-empty policy_version")
        policy_version = ""
    if not isinstance(lead_desk, str) or not DESK_KEY.fullmatch(lead_desk):
        errors.append("coverage manifest has an invalid lead_desk")
        lead_desk = ""
    desks = _normalize_desks(value.get("desks"), "coverage manifest", errors)
    raw_desks = value.get("desks")
    statuses = (
        {
            item["key"]: item.get("status")
            for item in raw_desks
            if isinstance(item, dict) and isinstance(item.get("key"), str)
        }
        if isinstance(raw_desks, list)
        else {}
    )
    for desk in desks:
        status = statuses.get(desk["key"])
        if not isinstance(status, str) or status not in COVERAGE_STATUSES:
            errors.append(f"coverage manifest desk {desk['key']} has invalid status")
        else:
            desk["status"] = status
    if lead_desk and lead_desk not in {desk["key"] for desk in desks}:
        errors.append("coverage manifest lead_desk is missing from manifest desks")
    return DeskManifest(policy_version.strip(), lead_desk, desks)


def _load_policy(path: Path, errors: list[str]) -> EditionPolicy:
    value = _read_json_object(path, "edition policy", errors)
    policy_version = value.get("policy_version", "")
    edition = value.get("edition")
    if not isinstance(policy_version, str) or not policy_version.strip():
        errors.append("edition policy needs a non-empty policy_version")
        policy_version = ""
    if not isinstance(edition, dict):
        errors.append("edition policy needs an edition object")
        edition = {}

    title = edition.get("title", "")
    tagline = edition.get("tagline", "")
    lead_desk = edition.get("lead_desk", "")
    for key, value_ in (("title", title), ("tagline", tagline)):
        if not isinstance(value_, str) or not value_.strip():
            errors.append(f"edition policy needs a non-empty {key}")
    if not isinstance(lead_desk, str) or not DESK_KEY.fullmatch(lead_desk):
        errors.append("edition policy has an invalid lead_desk")
        lead_desk = ""

    raw_desks = value.get("desks")
    desks = _normalize_desks(raw_desks, "edition policy", errors)
    if not isinstance(raw_desks, list):
        raw_desks = []
    if isinstance(raw_desks, list):
        for index, desk in enumerate(raw_desks):
            if not isinstance(desk, dict):
                continue
            for field_name in ("cadence", "placement"):
                field_value = desk.get(field_name)
                if not isinstance(field_value, str) or not field_value.strip():
                    errors.append(f"policy desk {index} needs {field_name}")
            for field_name in ("topics", "rules"):
                field_value = desk.get(field_name)
                if (
                    not isinstance(field_value, list)
                    or not field_value
                    or any(
                        not isinstance(item, str) or not item.strip()
                        for item in field_value
                    )
                ):
                    errors.append(
                        f"policy desk {index} needs non-empty {field_name} strings"
                    )

    desk_keys = {desk["key"] for desk in desks}
    if lead_desk and lead_desk != "editorial-choice" and lead_desk not in desk_keys:
        errors.append("edition policy lead_desk is missing from policy desks")
    lead_placements = {
        desk.get("key")
        for desk in raw_desks or []
        if isinstance(desk, dict) and desk.get("placement") == "lead"
    }
    if lead_desk != "editorial-choice" and lead_placements != {lead_desk}:
        errors.append("edition policy must mark only lead_desk with placement=lead")

    return EditionPolicy(
        policy_version.strip() if isinstance(policy_version, str) else "",
        title.strip() if isinstance(title, str) else "",
        tagline.strip() if isinstance(tagline, str) else "",
        lead_desk,
        desks,
    )


def validate_daybook(
    html_path: Path, manifest_path: Path, policy_path: Path
) -> dict[str, Any]:
    errors: list[str] = []
    try:
        document = html_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        return {"passed": False, "errors": [f"HTML is unreadable: {exc}"]}

    manifest = _load_manifest(manifest_path, errors)
    policy = _load_policy(policy_path, errors)
    stripped = document.strip()
    if not stripped.startswith("<!DOCTYPE html>"):
        errors.append("HTML must begin with <!DOCTYPE html>")
    if not stripped.endswith("</html>"):
        errors.append("HTML must end with </html>")
    if "```" in document:
        errors.append("raw sandbox HTML must not contain Markdown fences")
    if BANNED_IMAGE_PATTERN.search(document):
        errors.append("HTML contains generated-image language or an asset URL")

    parser = DaybookParser()
    try:
        parser.feed(document)
        parser.close()
        # Template syntax is invalid anywhere. Editorial markers apply only
        # to decoded copy, never to URLs, identifiers or encoded image bytes.
        if parser.copy_error:
            errors.append(parser.copy_error)
        elif _contract["TEMPLATE_TOKEN"].search(document):
            errors.append("HTML contains an unresolved template token")
    except Exception as exc:  # HTMLParser can surface malformed entities.
        errors.append(f"HTML parsing failed: {exc}")

    if parser.html_attrs.get("lang", "").lower() != "en":
        errors.append("<html> must declare lang=en")
    if parser.html_attrs.get("data-daybook-version") != DAYBOOK_VERSION:
        errors.append(f"<html> must declare data-daybook-version={DAYBOOK_VERSION}")
    if parser.html_attrs.get("data-template-version") != TEMPLATE_VERSION:
        errors.append(f"<html> must declare data-template-version={TEMPLATE_VERSION}")
    if parser.html_attrs.get("data-policy-version") != policy.policy_version:
        errors.append("HTML data-policy-version must match the edition policy")
    if manifest.policy_version != policy.policy_version:
        errors.append("coverage manifest policy_version must match the edition policy")
    if (
        policy.lead_desk != "editorial-choice"
        and manifest.lead_desk != policy.lead_desk
    ):
        errors.append("coverage manifest lead_desk must match the edition policy")

    if manifest.lead_desk not in {
        item["key"] for item in policy.desks
    } or manifest.lead_desk in {"opinion", "weather", "email-calendar", "sports"}:
        errors.append("selected lead must be a policy news desk")
    if parser.external_assets or parser.duplicate_ids:
        errors.append(
            "document contains external assets, active content, or duplicate IDs"
        )
    policy_desks = {item["key"]: item["label"] for item in policy.desks}
    manifest_desks = {item["key"]: item["label"] for item in manifest.desks}
    missing_policy_desks = sorted(set(policy_desks) - set(manifest_desks))
    if missing_policy_desks:
        errors.append(
            "coverage manifest omits required policy desks"
            f"; missing={missing_policy_desks}"
        )
    changed_policy_labels = sorted(
        key
        for key in policy_desks.keys() & manifest_desks.keys()
        if policy_desks[key] != manifest_desks[key]
    )
    if changed_policy_labels:
        errors.append(
            "coverage manifest changes policy desk labels"
            f"; desks={changed_policy_labels}"
        )
    if parser.main_count != 1 or "daybook" not in parser.ids:
        errors.append("document must contain exactly one <main id=daybook>")
    if parser.header_count < 1 or parser.footer_count < 1:
        errors.append("document must contain header and footer landmarks")
    if not parser.nav_labels or any(not value for value in parser.nav_labels):
        errors.append("every navigation landmark needs a non-empty aria-label")
    if parser.title_count != 1 or " ".join(parser.title_text).strip() != policy.title:
        errors.append("document title must match the edition policy title")
    if parser.h1_count != 1:
        errors.append("document must contain exactly one h1")
    if " ".join(parser.h1_text).strip() != policy.title:
        errors.append("h1 masthead must match the edition policy title")
    if parser.edition_strap_count != 1:
        errors.append("document must contain exactly one edition strap")
    elif "edition-strap" not in parser.edition_strap_classes[0]:
        errors.append("edition strap must use the canonical edition-strap class")
    if parser.edition_tagline_count != 1:
        errors.append("document must contain exactly one edition tagline")
    if " ".join(parser.edition_tagline_text).strip() != policy.tagline:
        errors.append("edition tagline must match the edition policy")
    if parser.department_rail_count != 1:
        errors.append("document must contain exactly one department rail")
    elif "departments" not in parser.department_rail_classes[0]:
        errors.append("department rail must use the canonical departments class")
    if parser.lead_grid_count != 1 or parser.lead_story_count != 1:
        errors.append("document must identify exactly one lead grid and lead story")
    if parser.lead_grid_count == 1 and "front-page" not in parser.lead_grid_classes[0]:
        errors.append("lead grid must use the canonical front-page class")
    if (
        parser.lead_story_count == 1
        and "lead-story" not in parser.lead_story_classes[0]
    ):
        errors.append("lead story must use the canonical lead-story class")
    if parser.lead_story_count == 1 and not parser.lead_story_inside_grid:
        errors.append("lead story must be inside the lead grid")
    if parser.day_ahead_count != 1 or not parser.day_ahead_inside_grid:
        errors.append(
            "document must place exactly one day-ahead rail inside the lead grid"
        )
    if parser.lead_continuation_count > 1:
        errors.append("document must contain at most one operations continuation")
    elif parser.lead_continuation_inside_grid:
        errors.append("operations lead continuation must be outside the lead grid")
    if parser.lead_story_attrs and (
        parser.lead_story_attrs[0].get("data-desk-key") != manifest.lead_desk
    ):
        errors.append("lead story desk must match the selected manifest lead_desk")
    if parser.lead_layouts and parser.lead_layouts[0] not in LEAD_LAYOUTS:
        errors.append("lead grid data-lead-layout must be split")
    for previous, current in zip(parser.heading_levels, parser.heading_levels[1:]):
        if current > previous + 1:
            errors.append("heading levels must not skip")
            break
    if parser.script_count:
        errors.append("Daybook HTML must not contain JavaScript")
    if "editors-note" in parser.ids:
        errors.append("document must omit the editor's note section")
    if {"coverage", "sources"} & parser.ids:
        errors.append("document must omit the desk ledger and Sources sections")

    charset = any("charset" in item for item in parser.meta)
    viewport = any(item.get("name", "").lower() == "viewport" for item in parser.meta)
    description = any(
        item.get("name", "").lower() == "description" and item.get("content", "")
        for item in parser.meta
    )
    color_scheme = any(
        item.get("name", "").lower() == "color-scheme" and item.get("content", "")
        for item in parser.meta
    )
    if not charset or not viewport or not description or not color_scheme:
        errors.append(
            "head must include charset, viewport, description, and color-scheme metadata"
        )

    if parser.stylesheets:
        errors.append("document must not load external stylesheets")
    css = "\n".join(parser.style_chunks)
    compact_css = re.sub(r"\s+", " ", css.lower())
    css_requirements = {
        "local serif font family": "georgia",
        "1200px page width": "max-width: 1200px",
        "lead story grid": "grid-template-columns",
        "balanced operations continuation": "columns: 2 24rem",
        "740px responsive breakpoint": "740px",
        "print stylesheet": "@media print",
        "global border-box sizing": "box-sizing: border-box",
        "visible focus treatment": "focus-visible",
    }
    for label, token in css_requirements.items():
        if token not in compact_css:
            errors.append(f"CSS is missing {label}")
    css_rules = re.findall(r"([^{}]+)\{([^{}]+)\}", compact_css)
    front_page_css = " ".join(
        declarations
        for selector, declarations in css_rules
        if selector.strip() == ".front-page"
    )
    if not re.search(
        r"grid-template-columns\s*:\s*repeat\(2\s*,\s*minmax\(0\s*,\s*1fr\)\)",
        front_page_css,
    ):
        errors.append("CSS must use the canonical equal-column front-page grid")
    if re.search(r"@import\b|url\s*\(", compact_css):
        errors.append("CSS must be embedded and must not fetch assets")
    masthead_css = " ".join(
        declarations
        for selector, declarations in css_rules
        if ".masthead" in selector
        or re.search(r"(?:^|[\s,>])h1(?:[\s,:.#>]|$)", selector)
    )
    if "text-align: center" not in masthead_css or "clamp(" not in masthead_css:
        errors.append("CSS must center the masthead and size it fluidly with clamp")
    tagline_css = " ".join(
        declarations
        for selector, declarations in css_rules
        if ".tagline" in selector or "data-edition-tagline" in selector
    )
    if "text-align: center" not in tagline_css:
        errors.append("CSS must center the edition tagline")
    department_rail_css = " ".join(
        declarations
        for selector, declarations in css_rules
        if ".departments" in selector or "data-department-rail" in selector
    )
    if "double" not in department_rail_css:
        errors.append("CSS must give the department rail a double rule")
    if "min-width: 0" not in compact_css or "overflow-wrap:" not in compact_css:
        errors.append("CSS must prevent grid and long-text overflow")
    image_css = " ".join(
        declarations
        for selector, declarations in re.findall(
            r"([^{}]*\bimg\b[^{}]*)\{([^{}]*)\}", compact_css
        )
        if selector.strip()
    )
    if not re.search(r"max-width\s*:\s*100%", image_css) or not re.search(
        r"height\s*:\s*auto", image_css
    ):
        errors.append(
            "CSS must constrain source images to max-width 100% and auto height"
        )
    if "gradient(" in compact_css:
        errors.append("CSS gradients are not permitted")
    if re.search(r"box-shadow\s*:\s*(?!none\b)[^;}]+", compact_css):
        errors.append("ornamental box shadows are not permitted")
    if re.search(r"border-radius\s*:\s*(?!0(?:px|rem|em|%)?\b)[^;}]+", compact_css):
        errors.append("rounded editorial cards are not permitted")

    expected_keys = {item["key"] for item in manifest.desks}
    statuses = {item["key"]: item.get("status") for item in manifest.desks}
    reported_keys = {attrs.get("data-desk-key", "") for attrs in parser.story_attrs}
    reported_keys.update(parser.day_ahead_attrs)
    if parser.score_rows:
        reported_keys.add("sports")
        if statuses.get("sports") != "covered" or "sports" not in parser.ids:
            errors.append("scoreboard requires a covered Sports section")
        for row in parser.score_rows:
            kind = {"teams": "web", "fantasy": "tool"}.get(row["data-score-row"])
            if not kind or row.get("data-source-kind") != kind:
                errors.append("scoreboard row needs the appropriate source")
            if kind == "tool" and "espn_mcp_server" not in row.get(
                "data-source-ref", ""
            ).split(","):
                errors.append("fantasy row requires ESPN evidence")
    if any(attrs.get("data-desk-key") == "sports" for attrs in parser.story_attrs):
        errors.append("Sports must be a scoreboard")
    for key, status in statuses.items():
        if status == "covered" and key not in reported_keys:
            errors.append(f"covered desk {key} must have reporting")
    if statuses.get(manifest.lead_desk) != "covered":
        errors.append("the selected lead desk must be covered")
    for key in ("weather", "email-calendar"):
        attrs = parser.day_ahead_attrs.get(key, {})
        status = attrs.get("data-coverage-status")
        if status not in {"covered", "unavailable"} or status != statuses.get(key):
            errors.append(f"{key} status must match the coverage manifest")
        if status == "covered" and attrs.get("data-source-kind") not in SOURCE_KINDS:
            errors.append(f"covered desk {key} needs data-source-kind=web or tool")

    for index, attrs in enumerate(parser.story_attrs, start=1):
        key = attrs.get("data-desk-key", "")
        if key not in expected_keys:
            errors.append(f"story {index} references an unknown desk key")
        elif statuses.get(key) != "covered":
            errors.append(f"story {index} desk must have covered status")
        if attrs.get("data-source-kind") not in SOURCE_KINDS:
            errors.append(f"story {index} needs data-source-kind=web or tool")

    for index, source in enumerate(parser.sources, start=1):
        attrs = source.attrs
        source_kind = attrs.get("data-source-kind", "")
        source_url = attrs.get("data-source-url", "")
        source_ref = attrs.get("data-source-ref", "")
        if source_kind not in SOURCE_KINDS:
            errors.append(f"source {index} needs data-source-kind=web or tool")
        if source_kind == "web":
            if not _is_https(source_url):
                errors.append(f"web source {index} needs an HTTPS data-source-url")
            if source_url not in source.links:
                errors.append(f"web source {index} must be linked within its reporting")
        if source_kind == "tool" and not _tool_source_refs(source_ref):
            errors.append(f"tool source {index} needs a safe data-source-ref")
        if source_url and not _is_https(source_url):
            errors.append(f"source {index} URL must be HTTPS")
        if source_ref and not _tool_source_refs(source_ref):
            errors.append(f"source {index} ref is invalid")

    if parser.orphan_images:
        errors.append("every image must be inside a sourced figure")
    image_urls: list[str] = []
    for index, figure in enumerate(parser.figures, start=1):
        source_image = figure.attrs.get("data-image-source-url", "")
        source_page = figure.attrs.get("data-source-page", "")
        credit = figure.attrs.get("data-image-credit", "").strip()
        if not _is_https(source_image) or not _is_https(source_page) or not credit:
            errors.append(f"figure {index} needs HTTPS provenance and a credit")
        if not figure.has_caption:
            errors.append(f"figure {index} needs a visible figcaption")
        if source_page not in figure.caption_links:
            errors.append(f"figure {index} caption must link its source page")
        if credit and credit not in " ".join(figure.caption_text):
            errors.append(f"figure {index} caption must repeat its image credit")
        if len(figure.images) != 1:
            errors.append(f"figure {index} must contain exactly one image")
            continue
        image = figure.images[0]
        image_url = image.get("src", "")
        image_urls.append(source_image)
        if error := _embedded_image_error(image_url):
            errors.append(f"figure {index}: {error}")
        if not image.get("alt", "").strip():
            errors.append(f"figure {index} image needs meaningful alt text")
        if image.get("loading") not in {"eager", "lazy"}:
            errors.append(f"figure {index} image needs eager or lazy loading")
        if image.get("decoding") != "async":
            errors.append(f"figure {index} image needs decoding=async")
        if image.get("referrerpolicy") != "no-referrer":
            errors.append(f"figure {index} image needs referrerpolicy=no-referrer")
    if len(image_urls) != len(set(image_urls)):
        errors.append("source image URLs must not be duplicated")

    for index, link in enumerate(parser.links, start=1):
        href = link.get("href", "")
        if href.startswith("#") and href[1:] not in parser.ids:
            errors.append(f"internal link {index} has no target")
        elif not href.startswith(("#", "https://")):
            errors.append(f"link {index} must use an internal anchor or HTTPS")
        if href.startswith(("http://", "https://")):
            if not _is_https(href):
                errors.append(f"external link {index} must use HTTPS")
            rel = set(link.get("rel", "").split())
            if link.get("target") != "_blank" or not {"noopener", "noreferrer"} <= rel:
                errors.append(
                    f"external link {index} needs target=_blank and safe rel values"
                )

    words = re.findall(r"\b[\w'’-]+\b", " ".join(parser.text_chunks))
    # Opening length is editorial guidance, not a reason to discard a sourced
    # edition or spend another model turn. Include captions and credits in this
    # diagnostic count without treating them as invalid reporting.
    lead_words = re.findall(r"\b[\w'’-]+\b", " ".join(parser.lead_story_text))
    return {
        "passed": not errors,
        "errors": errors,
        "metrics": {
            "manifest_desks": len(expected_keys),
            "required_policy_desks": len(policy.desks),
            "coverage_items": len(manifest.desks),
            "stories": len(parser.story_attrs),
            "source_images": len(image_urls),
            "words": len(words),
            "lead_words": len(lead_words),
        },
    }


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print(
            json.dumps(
                {
                    "passed": False,
                    "errors": [
                        "usage: validate_daybook.py "
                        "DAILY_DAEDALUS_HTML COVERAGE_JSON EDITION_POLICY_JSON"
                    ],
                }
            )
        )
        return 2
    result = validate_daybook(Path(argv[1]), Path(argv[2]), Path(argv[3]))
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
