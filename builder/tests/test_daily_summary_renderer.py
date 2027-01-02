"""Tests for the deterministic Daily Daedalus v4 renderer."""

import copy
import importlib.util
import json
import runpy
import sys
from html import escape
from html.parser import HTMLParser
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / "skills" / "daily-summary"
RENDERER = SKILL / "scripts" / "render_daybook.py"
POLICY = SKILL / "references" / "edition-policy.json"
TEMPLATE = SKILL / "assets" / "daybook-v4.html"
DENSE_EDITION = Path(__file__).parent / "fixtures" / "daily_summary_dense_edition.json"

_spec = importlib.util.spec_from_file_location("daily_summary_renderer_tests", RENDERER)
assert _spec and _spec.loader
renderer = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = renderer
_spec.loader.exec_module(renderer)
validator = runpy.run_path(str(SKILL / "scripts" / "validate_daybook.py"))


def _edition() -> dict:
    return json.loads(DENSE_EDITION.read_text(encoding="utf-8"))


def _policy() -> dict:
    return json.loads(POLICY.read_text(encoding="utf-8"))


def _render(edition: dict | None = None):
    return renderer.render_daybook(
        edition or _edition(),
        _policy(),
        TEMPLATE.read_text(encoding="utf-8"),
    )


def test_word_count_ignores_scripts_styles_and_comments():
    text = renderer.VisibleText()
    text.feed(
        '<STYLE media="screen">hidden rule</STYLE><!-- hidden comment -->'
        '<p>First &amp; second.</p><script data-id=">">hidden code</script>'
        "<strong>Third</strong>"
    )
    text.close()
    assert text.parts == ["First & second.", "Third"]


class _Anchors(HTMLParser):
    def __init__(self, document):
        super().__init__()
        self.ids = []
        self.targets = []
        self.departments = {}
        self.feed(document)

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if "id" in values:
            self.ids.append(values["id"])
        if values.get("href", "").startswith("#"):
            self.targets.append(values["href"][1:])
        self.targets.extend(values.get("aria-labelledby", "").split())
        if "data-department" in values:
            self.departments[values["data-department"]] = values


def _append_department(edition, key):
    story = {
        "headline": f"Synthetic reporting for {key}",
        "dek": f"New information on {key}.",
        "source": {
            "kind": "web",
            "label": "Fixture",
            "url": f"https://example.org/{key}",
        },
        "blocks": [{"type": "paragraph", "text": f"Update for {key}."}],
    }
    edition["departments"].append(
        {"desk_key": key, "title": key.title(), "stories": [story]}
    )
    coverage = next(
        (item for item in edition["coverage"] if item["desk_key"] == key), None
    )
    if coverage is None:
        edition["coverage"].append(
            {"desk_key": key, "label": key.title(), "status": "covered"}
        )
    else:
        coverage["status"] = "covered"


def _validate(tmp_path, document, manifest):
    html_path = tmp_path / "daybook.html"
    manifest_path = tmp_path / "coverage.json"
    html_path.write_text(document, encoding="utf-8")
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return validator["validate_daybook"](html_path, manifest_path, POLICY)


def test_pending_sports_date_preserves_copy_and_source_without_guessing(tmp_path):
    edition = _edition()
    story = edition["scoreboard"]["teams"][0]
    story["next"] = "Next games in Jan. (TBD) and February 8 (TBD)."
    story["source"] = {
        "kind": "web",
        "label": "Schedule",
        "url": "https://example.org/todo/schedule?time=TBD",
    }
    original = copy.deepcopy(edition)
    document, manifest, _ = _render(edition)

    assert edition == original
    assert (
        "Next games in Jan. (details pending) and February 8 (details pending)."
        in document
    )
    assert f'href="{story["source"]["url"]}"' in document
    assert _validate(tmp_path, document, manifest)["passed"]


def test_unfinished_copy_reports_original_paths_together_without_private_values():
    edition = _edition()
    edition["lead"]["dek"] = "TODO: private note"
    edition["lead"]["source"]["url"] = "https://example.org/{{id{private}}"
    edition["departments"][0]["stories"][0]["blocks"][0]["text"] = "Jan. (TBD)"
    edition["day_ahead"]["email_calendar"]["agenda"][0]["event"] = "{{private}}"
    edition["scoreboard"]["teams"][0]["next"] = "TBD"

    with pytest.raises(renderer.RenderError) as exc:
        _render(edition)

    errors = exc.value.errors
    assert errors.error_count == 5
    assert any(
        "edition.lead.source.url contains an unresolved template" in e for e in errors
    )
    assert any("edition.lead.dek contains TODO" in e for e in errors)
    assert any(
        "edition.departments[0].stories[0].blocks[0].text contains TBD" in e
        for e in errors
    )
    assert any("edition.day_ahead.email_calendar.agenda[0].event" in e for e in errors)
    assert any(".scoreboard.teams[0].next contains TBD" in e for e in errors)
    assert "private" not in str(exc.value)


def test_bundled_personal_example_passes_both_publication_gates(tmp_path):
    from jsonschema import validate
    from nat_helpers.briefing_renderer import briefing_input_schema

    guide = (SKILL / "references/edition-format.md").read_text()
    example = json.loads(guide.split("```json", 1)[1].split("```", 1)[0])
    schema = briefing_input_schema(str(SKILL)).model_json_schema()
    validate({"edition": example}, schema)
    document, manifest, _ = _render(example)
    report = _validate(tmp_path, document, manifest)
    assert report["passed"], report["errors"]
    assert report["metrics"]["stories"] == 1
    assert document.count(example["lead"]["headline"]) == 1
    assert "Holiday next Friday" in document
    assert "Next game (ET)" in document and "Projected final" in document
    assert document.count('data-score-row="fantasy"') == 2
    assert "Example league A" in document and "Example league B" in document
    assert "No matchup" in document and 'class="fantasy-alert"' not in document
    assert "figure" not in example["lead"]
    assert "title" not in example
    misplaced = copy.deepcopy(example)
    day = misplaced["day_ahead"]
    day["email_calendar"]["follow_ups"] = day.pop("follow_ups")
    with pytest.raises(renderer.RenderError, match="follow_ups"):
        _render(misplaced)
    example["title"] = "Not an edition key"
    with pytest.raises(renderer.RenderError, match="unsupported field"):
        _render(example)
    assert "No scheduled items." not in document
    assert "No action-needed mail." not in document


@pytest.mark.parametrize(
    "key",
    [
        "email-calendar",
        "weather",
        "lead",
        "daybook",
        "day-ahead-continuation",
        "day-ahead-continuation-heading",
        "operations-continuation",
        "operations-continuation-heading",
        "business-heading",
        "health-heading",
        "opinion-heading",
    ],
)
def test_department_keys_cannot_duplicate_emitted_ids(tmp_path, key):
    edition = _edition()
    _append_department(edition, key)

    document, manifest, _ = _render(edition)

    result = _validate(tmp_path, document, manifest)
    assert result["passed"], result["errors"]
    anchors = _Anchors(document)
    assert len(anchors.ids) == len(set(anchors.ids))
    assert set(anchors.targets) <= set(anchors.ids)
    for desk, values in anchors.departments.items():
        anchor = values["id"]
        assert values["aria-labelledby"] == f"{anchor}-heading"
        assert f'id="{anchor}-heading"' in document
        if desk != edition["lead"]["desk_key"]:
            assert f'href="#{anchor}"' in document
        assert f'data-desk-key="{desk}"' in document
    assert 'href="#weather">The Day Ahead</a>' in document
    assert 'href="#lead">Technology</a>' in document


def test_department_anchor_fallback_avoids_other_department_slugs(tmp_path):
    edition = _edition()
    for key in ("department-email-calendar", "email-calendar"):
        _append_department(edition, key)

    document, manifest, _ = _render(edition)

    result = _validate(tmp_path, document, manifest)
    assert result["passed"], result["errors"]
    anchors = _Anchors(document)
    assert anchors.departments["department-email-calendar"]["id"] == (
        "department-email-calendar"
    )
    assert anchors.departments["email-calendar"]["id"] == (
        "department-email-calendar-2"
    )
    assert len(anchors.ids) == len(set(anchors.ids))
    assert set(anchors.targets) <= set(anchors.ids)


@pytest.mark.parametrize("variant", ["dense", "ordinary", "weather_unavailable"])
def test_redesigned_editions_preserve_reporting_and_validation(tmp_path, variant):
    edition = _edition()
    if variant == "ordinary":
        edition["operations_details"] = []
        next(
            item
            for item in edition["coverage"]
            if item["desk_key"] == "cluster-infrastructure"
        )["status"] = "quiet"
    elif variant == "weather_unavailable":
        weather = edition["day_ahead"]["weather"]
        weather.update(
            {"status": "unavailable", "rows": [], "note": "Weather source unavailable."}
        )
        weather.pop("source")
        next(item for item in edition["coverage"] if item["desk_key"] == "weather")[
            "status"
        ] = "unavailable"
    document, manifest, _ = _render(edition)

    result = _validate(tmp_path, document, manifest)
    assert result["passed"], result["errors"]
    for paragraph in edition["lead"]["paragraphs"]:
        assert escape(paragraph) in document
    for department in edition["departments"]:
        for story in department["stories"]:
            assert escape(story["headline"]) in document
    if variant == "weather_unavailable":
        assert "data-weather-day" not in document
        assert "data-weather-icon=" not in document
    else:
        assert document.count("data-weather-day") == 4
        for row in edition["day_ahead"]["weather"]["rows"]:
            for value in row.values():
                assert escape(value) in document


@pytest.mark.parametrize(
    ("conditions", "icon"),
    [
        ("Sunny", "sunny"),
        ("Clear", "sunny"),
        ("Mostly sunny", "partly-cloudy"),
        ("Partly cloudy", "partly-cloudy"),
        ("Overcast", "cloudy"),
        ("Showers late", "rain"),
        ("Partly sunny with thunderstorms", "storm"),
        ("Rain and snow", "snow"),
        ("Freezing drizzle", "snow"),
        ("Patchy fog", "fog"),
        ("Windy", "wind"),
        ("Outlook pending", "unknown"),
        ("", "unknown"),
    ],
)
def test_weather_symbols_are_decorative_and_follow_forecast_text(conditions, icon):
    edition = _edition()
    edition["day_ahead"]["weather"]["rows"][0]["conditions"] = conditions

    document, _, _ = _render(edition)

    assert f'data-weather-icon="{icon}" aria-hidden="true"' in document
    assert (
        f'class="forecast-conditions">{conditions or "Conditions unavailable"}</p>'
        in document
    )
    assert 'aria-label="Four-day forecast" role="list"' in document
    assert "<dt>High</dt><dd>81°F</dd>" in document
    assert "<dt>Low</dt><dd>63°F</dd>" in document


def test_weather_grid_escapes_values_and_preserves_missing_measurements():
    edition = _edition()
    row = edition["day_ahead"]["weather"]["rows"][0]
    row.update(
        {"conditions": '<img src=x onerror="alert(1)">', "high": "", "wind": "N & E"}
    )

    document, _, _ = _render(edition)

    assert "<img src=x" not in document
    assert escape(row["conditions"]) in document
    assert "<dt>Wind</dt><dd>N &amp; E</dd>" in document
    assert "<dt>High</dt><dd>—</dd>" in document


def test_absent_optional_sections_do_not_reserve_department_ids():
    edition = _edition()
    edition["operations_details"] = []
    next(
        item
        for item in edition["coverage"]
        if item["desk_key"] == "cluster-infrastructure"
    )["status"] = "quiet"
    personal = edition["day_ahead"]["email_calendar"]
    personal["agenda"] = personal["agenda"][:4]
    personal["actions"] = personal["actions"][:2]
    personal["lookahead"] = []
    for key in ("operations-continuation", "day-ahead-continuation"):
        _append_department(edition, key)

    document, _, _ = _render(edition)

    anchors = _Anchors(document)
    for key in ("operations-continuation", "day-ahead-continuation"):
        assert anchors.departments[key]["id"] == key


def test_unrelated_duplicate_ids_still_fail_validation(tmp_path):
    template = TEMPLATE.read_text(encoding="utf-8").replace(
        "</footer>", '<span id="daybook"></span></footer>'
    )
    document, manifest, _ = renderer.render_daybook(_edition(), _policy(), template)

    result = _validate(tmp_path, document, manifest)

    assert not result["passed"]
    assert any("duplicate IDs" in error for error in result["errors"])


def test_duplicate_department_keys_are_still_invalid():
    edition = _edition()
    edition["departments"].append(copy.deepcopy(edition["departments"][0]))

    with pytest.raises(renderer.RenderError, match="duplicate desk key"):
        _render(edition)


def test_duplicate_headline_and_coverage_errors_are_reported_together(tmp_path):
    edition = _edition()
    story = edition["departments"][0]["stories"][0]
    story["headline"] = edition["lead"]["headline"].upper().replace(",", "  ") + "!"
    edition["departments"].pop()
    original = copy.deepcopy(edition)

    with pytest.raises(renderer.RenderError) as exc:
        _render(edition)

    assert edition == original
    assert "covered desk opinion must have reporting" in exc.value.errors
    assert "edition.departments[0].stories[0] duplicates edition.lead" in str(exc.value)
    assert story["headline"] not in str(exc.value)
    assert story["source"]["url"] not in str(exc.value)

    # The lead alone covers Technology, even without a department.
    edition["departments"].pop(0)
    next(x for x in edition["coverage"] if x["desk_key"] == "opinion")["status"] = (
        "quiet"
    )
    document, manifest, _ = _render(edition)
    assert document.count(edition["lead"]["headline"]) == 1
    assert 'data-department="technology"' not in document
    assert _validate(tmp_path, document, manifest)["passed"]


def test_same_article_reworded_across_desks_but_distinct_updates_are_allowed():
    edition = _edition()
    edition["lead"].update(
        headline="River County approves a new library",
        dek="The project will replace the branch on Oak Street.",
        paragraphs=["The county vote sets construction in motion."],
        source={
            "kind": "web",
            "label": "Council",
            "url": "https://county.example/news?id=41",
        },
    )
    story = edition["departments"][1]["stories"][0]
    story.update(
        headline="Funding secured for Oak Street branch",
        dek="The vote unlocks county construction funds.",
        blocks=[
            {"type": "paragraph", "text": "Council members agreed to build a library."}
        ],
        source={
            "kind": "web",
            "label": "News desk",
            "url": "https://COUNTY.example:443/news/?utm_source=rss&id=41#vote",
        },
    )
    with pytest.raises(
        renderer.RenderError,
        match=r"departments\[1\].stories\[0\] duplicates edition.lead",
    ):
        _render(edition)

    story["source"]["url"] = "https://county.example/news?id=42"
    story["blocks"][0]["text"] = "A contractor won the library furnishing contract."
    story["headline"] = "Oak Street branch awards contract"
    assert "news?id=42" in _render(edition)[0]

    # Two unrelated votes can share one minutes page.
    story["source"]["url"] = edition["lead"]["source"]["url"]
    story["headline"] = "Zoning changes near the waterfront"
    story["blocks"][0]["text"] = "The east bank now allows shops."
    assert story["headline"] in _render(edition)[0]


def test_similar_reporting_on_different_pages_cannot_move_to_a_rail_or_brief():
    edition = _edition()
    story = edition["departments"][1]["stories"][0]
    story["headline"] = "Pine Valley adds a Saturday bus"
    story["dek"] = "The service begins in May."
    story["blocks"] = [
        {
            "type": "paragraph",
            "text": (
                "Starting in May, a free Saturday bus connects Pine Valley station "
                "with the county clinic every hour."
            ),
        }
    ]
    health = edition["departments"][2]["stories"][0]
    assert edition["departments"][2]["desk_key"] == "health"
    health["headline"] = "Free trips to the county clinic"
    health["dek"] = "The service begins in May."
    health["blocks"] = [
        {
            "type": "paragraph",
            "text": (
                "From May, the Saturday bus runs hourly from Pine Valley station "
                "to the county clinic at no charge."
            ),
        }
    ]
    brief = edition["operations_details"][0]["blocks"]
    brief.append(
        {
            "type": "briefs",
            "items": [
                {
                    "title": "Rail passengers get a clinic shuttle",
                    "body": health["blocks"][0]["text"],
                }
            ],
        }
    )
    with pytest.raises(renderer.RenderError) as exc:
        _render(edition)
    errors = exc.value.errors
    assert len(errors) == 2
    assert (
        "departments[2].stories[0] duplicates edition.departments[1].stories[0]"
        in errors[0]
    )
    assert (
        f"operations_details[0].blocks[{len(brief)-1}].items[0] duplicates" in errors[1]
    )


def test_distinct_reports_can_share_a_tool():
    edition = _edition()
    first, second = edition["departments"][0]["stories"][:2]
    first["source"] = second["source"] = edition["operations_details"][0]["source"]
    document, _, _ = _render(edition)
    assert all(story["headline"] in document for story in (first, second))


def test_story_ids_are_not_accepted_as_an_anchor_override():
    edition = _edition()
    edition["departments"][0]["stories"][0]["id"] = "email-calendar"

    with pytest.raises(renderer.RenderError, match="unsupported field"):
        _render(edition)


def test_renderer_builds_v4_split_layout_and_derived_manifest():
    document, manifest, metrics = _render()

    assert document.startswith("<!DOCTYPE html>")
    assert document.rstrip().endswith("</html>")
    assert 'data-daybook-version="4"' in document
    assert 'data-template-version="daybook-v4"' in document
    assert 'class="front-page"' in document
    assert "data-lead-grid" in document
    assert 'data-lead-layout="split"' in document
    assert 'class="edition-strap" data-edition-strap' in document
    assert 'class="departments"' in document
    assert "data-department-rail" in document
    assert document.index('id="day-ahead-continuation"') > document.index(
        'data-layout-slot="day-ahead"'
    )
    assert 'id="operations-continuation" data-lead-continuation' in document
    assert "More on today’s agenda" in document
    assert "Three-day look-ahead" in document
    assert len(manifest["desks"]) == len(_policy()["desks"])
    assert manifest["lead_desk"] == "technology"
    assert metrics["departments"] == 8


def test_renderer_omits_sources_and_ledger_with_compact_internal_coverage():
    edition = _edition()
    assert all(
        set(item) == {"desk_key", "status"}
        for item in edition["coverage"]
        if item["desk_key"] != "health"
    )

    document, manifest, _ = _render(edition)

    assert 'id="sources"' not in document
    assert 'id="coverage"' not in document
    assert 'class="ledger"' not in document
    assert "Markets &amp; Finance" not in document
    assert manifest["desks"][0] == {
        "key": "technology",
        "label": "Technology",
        "status": "covered",
    }
    story = edition["departments"][0]["stories"][0]
    assert (
        renderer._external_link(story["source"]["url"], story["headline"]) in document
    )


def test_renderer_accepts_additional_desk_without_ledger_copy():
    edition = _edition()
    edition["coverage"].append(
        {"desk_key": "books", "label": "Books", "status": "quiet"}
    )

    document, manifest, _ = _render(edition)

    assert manifest["desks"][-1] == {
        "key": "books",
        "label": "Books",
        "status": "quiet",
    }
    assert 'data-desk-key="books"' not in document


def test_renderer_requires_reporting_for_a_covered_desk():
    edition = _edition()
    edition["departments"].pop()

    with pytest.raises(
        renderer.RenderError, match="covered desk opinion must have reporting"
    ):
        _render(edition)


def test_renderer_escapes_all_editor_supplied_text():
    edition = _edition()
    edition["lead"]["headline"] = '<script>alert("x")</script> & recovery'
    edition["day_ahead"]["email_calendar"]["actions"][0]["body"] = (
        '<img src=x onerror="alert(1)"> & review'
    )

    document, _, _ = _render(edition)

    assert "<script>alert" not in document
    assert "<img src=x" not in document
    assert "&lt;script&gt;alert" in document
    assert "&lt;img src=x onerror=" in document
    assert "&amp; recovery" in document


@pytest.mark.parametrize("paragraph_words", [220, 260])
@pytest.mark.parametrize("extra", ["snapshot", "figure", "source"])
def test_opening_length_does_not_reject_or_drop_sourced_reporting(
    tmp_path, paragraph_words, extra
):
    edition = _edition()
    paragraph = " ".join(f"evidence{index}" for index in range(paragraph_words))
    edition["lead"]["paragraphs"] = [paragraph]
    detail = " ".join(f"detail{index}" for index in range(130))
    if extra == "snapshot":
        edition["lead"]["snapshot"] = {
            "columns": ["Condition", "Result"],
            "rows": [["Synthetic measurement", detail]],
        }
    elif extra == "figure":
        edition["lead"]["figure"] = {
            "type": "figure",
            "url": "https://example.org/source-photo.png",
            "data_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
            "source_page": edition["lead"]["source"]["url"],
            "credit": "Synthetic source photographer",
            "caption": detail,
        }
    else:
        edition["lead"]["source"]["detail"] = detail
    original = copy.deepcopy(edition)

    document, manifest, _ = _render(edition)
    result = _validate(tmp_path, document, manifest)

    assert result["passed"], result["errors"]
    assert result["metrics"]["lead_words"] > 340
    assert paragraph in document
    assert detail in document
    assert f'href="{edition["lead"]["source"]["url"]}"' in document
    assert edition == original


def test_renderer_rejects_unknown_fields_and_raw_html_shortcuts():
    edition = _edition()
    edition["lead"]["raw_html"] = "<p>Bypass</p>"

    with pytest.raises(renderer.RenderError, match="unsupported field"):
        _render(edition)


@pytest.mark.parametrize(
    "url", ["http://weather.example", "https://[broken", "https://exam／ple.org"]
)
def test_renderer_rejects_unsafe_source_urls_and_tool_refs(url):
    unsafe_url = _edition()
    unsafe_url["day_ahead"]["weather"]["source"]["url"] = url
    with pytest.raises(renderer.RenderError, match="must be an HTTPS URL"):
        _render(unsafe_url)

    unsafe_ref = _edition()
    unsafe_ref["lead"]["source"] = {
        "kind": "tool",
        "label": "Bad refs",
        "refs": ["k8s; rm -rf data"],
    }
    with pytest.raises(renderer.RenderError, match=r"refs\[0\] is invalid"):
        _render(unsafe_ref)


def test_renderer_emits_complete_source_figure_provenance():
    edition = _edition()
    edition["departments"][0]["stories"][0]["blocks"].append(
        {
            "type": "figure",
            "data_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
            "url": "https://images.example/recovery.jpg",
            "source_page": "https://primary.example/recovery",
            "credit": "Example Research Lab",
            "alt": "A recovery-time chart comparing two serving paths",
            "caption": "The pre-warmed path restores service sooner.",
        }
    )

    document, _, metrics = _render(edition)

    assert 'data-image-source-url="https://images.example/recovery.jpg"' in document
    assert 'data-source-page="https://primary.example/recovery"' in document
    assert 'data-image-credit="Example Research Lab"' in document
    assert 'loading="lazy" decoding="async" referrerpolicy="no-referrer"' in document
    assert (
        renderer._external_link(
            "https://primary.example/recovery", "Example Research Lab"
        )
        in document
    )
    assert metrics["sources"] == _render()[2]["sources"] + 1


def test_renderer_handles_unavailable_front_sources_without_filler():
    edition = copy.deepcopy(_edition())
    weather = edition["day_ahead"]["weather"]
    weather.update(
        {"status": "unavailable", "rows": [], "note": "Weather source unavailable."}
    )
    weather.pop("source")
    weather_coverage = next(
        item for item in edition["coverage"] if item["desk_key"] == "weather"
    )
    weather_coverage["status"] = "unavailable"

    document, _, _ = _render(edition)

    assert '<p class="status status-unavailable">Unavailable</p>' in document
    assert "Weather source unavailable." in document


@pytest.mark.parametrize("available", ["gmail", "calendar", "both"])
def test_empty_results_are_distinct_from_missing_personal_sources(tmp_path, available):
    edition = _edition()
    personal = edition["day_ahead"]["email_calendar"]
    personal.update(agenda=[], actions=[], lookahead=[])
    if available != "both":
        personal["source"]["refs"] = [f"{available}_mcp_server"]
    document, manifest, _ = _render(edition)
    assert _validate(tmp_path, document, manifest)["passed"]
    assert ("No scheduled items." in document) == (available != "gmail")
    assert ("No action-needed mail." in document) == (available != "calendar")
    assert ("Calendar unavailable." in document) == (available == "gmail")
    assert ("Gmail unavailable." in document) == (available == "calendar")


@pytest.mark.parametrize(
    "available, missing",
    [("calendar", ["actions"]), ("gmail", ["agenda", "lookahead"])],
)
def test_partial_personal_coverage_keeps_only_supported_items(
    tmp_path, available, missing
):
    edition = _edition()
    personal = edition["day_ahead"]["email_calendar"]
    personal["source"]["refs"] = [f"{available}_mcp_server"]
    with pytest.raises(renderer.RenderError) as invalid:
        _render(edition)
    for field in missing:
        assert f"email_calendar.{field}" in str(invalid.value)
        personal[field] = []
    document, manifest, _ = _render(edition)
    assert _validate(tmp_path, document, manifest)["passed"]
    assert ("Travel document reminder" in document) == (available == "gmail")
    assert ("Gym" in document) == (available == "calendar")


def test_renderer_rejects_coverage_and_department_drift():
    edition = _edition()
    next(item for item in edition["coverage"] if item["desk_key"] == "sports")[
        "status"
    ] = "quiet"

    with pytest.raises(
        renderer.RenderError, match="department sports must have covered"
    ):
        _render(edition)


@pytest.mark.parametrize(
    "desk",
    [
        "technology",
        "business",
        "health",
        "outdoors-field",
        "culture-leisure",
        "michigan-region",
        "world",
        "us",
    ],
)
def test_editor_selects_lead_and_omits_routine_operations(desk):
    edition = _edition()
    edition["lead"]["desk_key"] = desk
    edition["operations_details"] = []
    for item in edition["coverage"]:
        if item["desk_key"] == desk:
            item["status"] = "covered"
        if item["desk_key"] == "cluster-infrastructure":
            item["status"] = "quiet"
    document, manifest, _ = _render(edition)
    assert manifest["lead_desk"] == desk
    assert 'id="operations-continuation"' not in document
    assert ">Operations</a>" not in document
    assert "verdict-" not in document.split("</style>")[1]
    assert "<link" not in document


@pytest.mark.parametrize("desk", ["opinion", "unknown", "email-calendar", "sports"])
def test_non_news_lead_is_rejected(desk):
    edition = _edition()
    edition["lead"]["desk_key"] = desk
    with pytest.raises(renderer.RenderError, match="policy news desk"):
        _render(edition)


def test_operations_cannot_claim_a_quiet_desk():
    edition = _edition()
    next(
        item
        for item in edition["coverage"]
        if item["desk_key"] == "cluster-infrastructure"
    )["status"] = "quiet"
    with pytest.raises(renderer.RenderError, match="requires covered"):
        _render(edition)


def test_editor_note_is_not_part_of_the_edition_contract():
    document, _, _ = _render()
    assert 'id="editors-note"' not in document
    value = _edition()
    value["editors_note"] = "Unwanted summary."
    with pytest.raises(renderer.RenderError, match="unsupported field"):
        _render(value)


def test_figure_without_source_description_uses_neutral_credit_label():
    value = _edition()
    value["lead"]["figure"] = {
        "type": "figure",
        "url": "https://images.example/photo.png",
        "source_page": "https://primary.example/article",
        "credit": "Publisher",
        "data_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    }
    document, _, _ = _render(value)
    assert 'alt="Photo from Publisher"' in document
    assert "</figcaption>" in document


def _plan(kind="birthday", day="2026-10-09", **extra):
    return {
        "kind": kind,
        "date": day,
        "title": "A date to remember",
        "body": "One idea for the occasion.",
        "sources": [
            {"kind": "tool", "label": "Calendar", "refs": ["calendar_mcp_server"]}
        ],
        **extra,
    }


@pytest.mark.parametrize("kind", ["birthday", "holiday"])
@pytest.mark.parametrize("day", ["2026-10-02", "2026-10-09"])
def test_occasion_reminders_use_local_day_and_seven_day_milestones(tmp_path, kind, day):
    edition = _edition()
    edition["day_ahead"]["follow_ups"] = [_plan(kind, day)]
    document, manifest, _ = _render(edition)
    assert _validate(tmp_path, document, manifest)["passed"]
    assert document.count("A date to remember") == 1
    assert 'href="#follow-ups"' in document
    assert document.index("A date to remember") < document.index("Three-day look-ahead")


@pytest.mark.parametrize("kind", ["conference", "travel", "outdoor", "ticket", "plan"])
def test_upcoming_or_ongoing_plans_keep_each_source_with_the_item(tmp_path, kind):
    edition = _edition()
    row = _plan(
        kind, "2026-09-30", end_date="2026-10-04", body="Hall <B> & a rainy walk"
    )
    row["sources"] += [
        {"kind": "web", "url": "https://example.org/venue", "label": "Organizer"},
        {"kind": "web", "url": "https://example.org/forecast", "label": "Forecast"},
    ]
    edition["day_ahead"]["follow_ups"] = [row]
    document, manifest, _ = _render(edition)
    section = document.split('id="follow-ups"', 1)[1].split("</section>", 1)[0]
    assert "Hall &lt;B&gt; &amp; a rainy walk" in section
    assert 'href="https://example.org/venue"' in section
    assert 'href="https://example.org/forecast"' in section
    assert _validate(tmp_path, document, manifest)["passed"]


@pytest.mark.parametrize(
    "row",
    [
        _plan(day="2026-10-06"),
        _plan("travel", "2026-10-10"),
        _plan("conference", "2026-09-28", end_date="2026-10-01"),
        _plan("plan", end_date="2026-10-03"),
        _plan(sources=[{"kind": "tool", "refs": ["get_memory"], "label": "Memory"}]),
        _plan("ticket", "2026-10-32"),
    ],
)
def test_stale_mistimed_or_unconfirmed_follow_ups_fail_closed(row):
    edition = _edition()
    edition["day_ahead"]["follow_ups"] = [row]
    with pytest.raises(renderer.RenderError, match="follow_ups"):
        _render(edition)


def test_plan_cannot_cite_unavailable_calendar():
    edition = _edition()
    personal = edition["day_ahead"]["email_calendar"]
    personal.update(agenda=[], lookahead=[])
    personal["source"]["refs"] = ["gmail_mcp_server"]
    edition["day_ahead"]["follow_ups"] = [_plan()]
    with pytest.raises(renderer.RenderError, match="checked Gmail or Calendar"):
        _render(edition)
    edition["day_ahead"]["follow_ups"][0]["sources"] = [personal["source"]]
    assert "A date to remember" in _render(edition)[0]


def test_scoreboard_links_teams_and_separates_fantasy_action_from_scores(tmp_path):
    edition = _edition()
    edition["scoreboard"]["teams"][0]["live"] = "vs. Jets 10–7, Q2 · 1:42 p.m. ET"
    document, manifest, _ = _render(edition)
    assert document.count('data-score-row="teams"') == 2
    assert document.count('data-score-row="fantasy"') == 2
    assert document.count('class="fantasy-alert"') == 1
    assert 'href="https://example.org/steelers"' in document
    assert "Live · vs. Jets 10–7" in document
    assert "Next game (ET)" in document and "Projected final" in document
    assert _validate(tmp_path, document, manifest)["passed"]
    forged = document.replace(
        'data-source-ref="espn_mcp_server"', 'data-source-ref="other_tool"'
    )
    assert not _validate(tmp_path, forged, manifest)["passed"]
    edition["scoreboard"]["fantasy"] = []
    assert "Projected final" not in _render(edition)[0]
    edition["scoreboard"]["teams"] = []
    with pytest.raises(renderer.RenderError, match="both arrays"):
        _render(edition)


def test_rejects_unrelated_health_missing_takeaway_and_unsupported_score():
    edition = _edition()
    health = next(x for x in edition["coverage"] if x["desk_key"] == "health")
    del health["personal_alert"]
    with pytest.raises(renderer.RenderError, match="personal_alert"):
        _render(edition)
    health["status"] = "quiet"
    edition["departments"].pop(2)
    assert 'data-department="health"' not in _render(edition)[0]
    edition["scoreboard"]["fantasy"][0]["source"]["refs"] = ["get_memory"]
    with pytest.raises(renderer.RenderError, match="espn_mcp_server"):
        _render(edition)
    edition["scoreboard"]["fantasy"] = []
    del edition["departments"][0]["stories"][0]["dek"]
    with pytest.raises(renderer.RenderError, match="dek is required"):
        _render(edition)


def test_daily_discovery_covers_interests_without_routine_market_or_health_checks():
    policy = {desk["key"]: desk for desk in _policy()["desks"]}
    for key in (
        "technology",
        "michigan-region",
        "outdoors-field",
        "culture-leisure",
        "cluster-infrastructure",
    ):
        assert policy[key]["cadence"] == "daily-signal-check"
        assert policy[key]["priority"] == "high"
    for key in ("business", "health"):
        assert policy[key]["cadence"] == "conditional"
