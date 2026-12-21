"""Behavioral tests for the sandboxed Daily Daedalus HTML quality gate."""

import copy
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / "skills" / "daily-summary"
VALIDATOR = SKILL / "scripts" / "validate_daybook.py"
RENDERER = SKILL / "scripts" / "render_daybook.py"
POLICY = SKILL / "references" / "edition-policy.json"
TEMPLATE = SKILL / "assets" / "daybook-v4.html"
DENSE_EDITION = Path(__file__).parent / "fixtures" / "daily_summary_dense_edition.json"
FONT_STYLESHEET = (
    "https://g1.nyt.com/fonts/css/"
    "web-fonts.c851560786173ad206e1f76c1901be7e096e8f8b.css"
)

_spec = importlib.util.spec_from_file_location("daily_summary_renderer", RENDERER)
assert _spec and _spec.loader
_renderer = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _renderer
_spec.loader.exec_module(_renderer)


def _policy() -> dict:
    return json.loads(POLICY.read_text(encoding="utf-8"))


def _edition(*, with_figure: bool = True) -> dict:
    edition = json.loads(DENSE_EDITION.read_text(encoding="utf-8"))
    if with_figure:
        edition["departments"][0]["stories"][0]["blocks"].append(
            {
                "type": "figure",
                "data_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
                "url": "https://images.example/photo.jpg",
                "source_page": "https://images.example/source-page",
                "credit": "A. Photographer / Publisher",
                "alt": "Engineers examining a data center system",
                "caption": "A sourced view of the reported system.",
            }
        )
    return edition


def _render(*, with_figure: bool = True) -> tuple[str, dict]:
    document, manifest, _ = _renderer.render_daybook(
        _edition(with_figure=with_figure),
        _policy(),
        TEMPLATE.read_text(encoding="utf-8"),
    )
    return document, manifest


def _run_validator(
    tmp_path: Path,
    html: str,
    manifest: dict | None = None,
    policy: dict | None = None,
):
    html_path = tmp_path / "daybook.html"
    manifest_path = tmp_path / "coverage.json"
    policy_path = tmp_path / "edition-policy.json"
    _, generated_manifest = _render()
    html_path.write_text(html, encoding="utf-8")
    manifest_path.write_text(
        json.dumps(manifest or generated_manifest), encoding="utf-8"
    )
    policy_path.write_text(json.dumps(policy or _policy()), encoding="utf-8")

    result = subprocess.run(
        [
            sys.executable,
            str(VALIDATOR),
            str(html_path),
            str(manifest_path),
            str(policy_path),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    return result, json.loads(result.stdout)


def test_validator_accepts_renderer_output_with_source_image(tmp_path):
    html, _ = _render()
    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 0
    assert report["passed"] is True
    assert report["errors"] == []
    assert report["metrics"]["coverage_items"] == len(_policy()["desks"])
    assert report["metrics"]["manifest_desks"] == len(_policy()["desks"])
    assert report["metrics"]["required_policy_desks"] == len(_policy()["desks"])
    assert report["metrics"]["source_images"] == 1
    assert report["metrics"]["stories"] == 13
    assert report["metrics"]["words"] > 500


@pytest.mark.parametrize(
    "replacement",
    [
        "<p>T&#66;D</p>",
        '<p title="TODO">Details</p>',
        '<meta name="description" content="lorem ipsum">',
        '<p aria-label="[placeholder]">Details</p>',
        '<img alt="TBD">',
        "<!-- @@UNRESOLVED@@ -->",
        '<div data-test="{{unknown}}"></div>',
    ],
)
def test_validator_rechecks_decoded_copy_and_raw_template_tokens(tmp_path, replacement):
    html, _ = _render()
    result, report = _run_validator(
        tmp_path, html.replace("</footer>", replacement + "</footer>")
    )
    assert result.returncode == 1
    assert any("HTML line" in e or "template token" in e for e in report["errors"])


def test_validator_ignores_editorial_markers_in_base64_payloads(tmp_path):
    html, _ = _render()
    # Preserve the PNG signature and append a valid base64 quartet sequence.
    html = html.replace("RZkAAAAASUVORK5CYII=", "RZkAAAAASUVORK5CYII/TBD/QUJD")
    assert "/TBD/" in html
    result, report = _run_validator(tmp_path, html)
    assert result.returncode == 0, report["errors"]


def test_validator_rejects_desk_coverage_drift(tmp_path):
    html, _ = _render()
    html = html.replace('data-desk-key="culture-leisure"', 'data-desk-key="baseball"')

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("references an unknown desk key" in error for error in report["errors"])


@pytest.mark.parametrize("url", ["https://[broken", "https://exam／ple.org"])
def test_validator_reports_malformed_source_urls(tmp_path, url):
    html, _ = _render()
    html = html.replace("https://images.example/source-page", url)

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert report["passed"] is False
    assert any("HTTPS" in error for error in report["errors"])


@pytest.mark.parametrize("desks", [1, True])
def test_validator_reports_invalid_policy_desks(tmp_path, desks):
    html, _ = _render()
    policy = _policy()
    policy["desks"] = desks

    result, report = _run_validator(tmp_path, html, policy=policy)

    assert result.returncode == 1
    assert report["passed"] is False
    assert any("non-empty desks list" in error for error in report["errors"])


@pytest.mark.parametrize("section", ["coverage", "sources"])
def test_validator_rejects_reintroduced_ledger_or_sources(tmp_path, section):
    html, _ = _render()
    html = html.replace(
        "</main>", f'<section id="{section}"><h2>{section}</h2></section></main>'
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any(
        "must omit the desk ledger and Sources" in error for error in report["errors"]
    )


def test_validator_requires_source_link_within_its_reporting(tmp_path):
    html, _ = _render()
    source = _edition()["departments"][0]["stories"][0]["source"]["url"]
    html = html.replace(f'href="{source}"', 'href="https://example.org/other"')
    html = html.replace(
        "</footer>",
        f'<a href="{source}" target="_blank" rel="noopener noreferrer">Elsewhere</a></footer>',
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any(
        "must be linked within its reporting" in error for error in report["errors"]
    )


@pytest.mark.parametrize("status", [None, "unknown", []])
def test_validator_rejects_invalid_internal_coverage_status(tmp_path, status):
    html, manifest = _render()
    manifest["desks"][0]["status"] = status

    result, report = _run_validator(tmp_path, html, manifest=manifest)

    assert result.returncode == 1
    assert any("has invalid status" in error for error in report["errors"])


def test_validator_rejects_front_status_drift(tmp_path):
    html, _ = _render()
    html = html.replace(
        'id="weather" data-coverage-status="covered"',
        'id="weather" data-coverage-status="unavailable"',
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("weather status must match" in error for error in report["errors"])


def test_validator_rejects_an_incomplete_policy_manifest(tmp_path):
    html, manifest = _render()
    incomplete = copy.deepcopy(manifest)
    incomplete["desks"] = incomplete["desks"][:-1]

    result, report = _run_validator(tmp_path, html, manifest=incomplete)

    assert result.returncode == 1
    assert any(
        "coverage manifest omits required policy desks" in error
        for error in report["errors"]
    )


def test_validator_rejects_identity_policy_or_fixed_lead_drift(tmp_path):
    html, _ = _render()
    html = (
        html.replace(
            '<h1 class="masthead">The Daily Daedalus</h1>',
            '<h1 class="masthead">A Generic Briefing</h1>',
        )
        .replace("One reader. One editor. No filler.", "Everything, every day.")
        .replace(
            'data-desk-key="technology"',
            'data-desk-key="culture-leisure"',
            1,
        )
        .replace(
            f'data-policy-version="{_policy()["policy_version"]}"',
            'data-policy-version="old"',
        )
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("masthead must match" in error for error in report["errors"])
    assert any("tagline must match" in error for error in report["errors"])
    assert any("lead story desk must match" in error for error in report["errors"])
    assert any("data-policy-version must match" in error for error in report["errors"])


def test_validator_accepts_live_tool_provenance_for_operations(tmp_path):
    html, _ = _render()
    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 0
    assert 'data-source-ref="k8s_mcp_server,unifi_mcp_server"' in html
    assert report["passed"] is True


def test_validator_rejects_an_unsafe_tool_source(tmp_path):
    html, _ = _render()
    html = html.replace(
        'data-source-ref="k8s_mcp_server,unifi_mcp_server"',
        'data-source-ref="k8s; unsafe"',
        1,
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("needs a safe data-source-ref" in error for error in report["errors"])


def test_validator_rejects_generated_or_uncredited_images(tmp_path):
    html, _ = _render()
    html = html.replace(
        "https://images.example/photo.jpg", "/api/generated-image/example"
    ).replace(' data-image-credit="A. Photographer / Publisher"', "")

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("generated-image" in error for error in report["errors"])
    assert any(
        "needs HTTPS provenance and a credit" in error for error in report["errors"]
    )


def test_validator_rejects_missing_editorial_and_accessibility_contracts(tmp_path):
    html, _ = _render()
    html = (
        html.replace("max-width: 1200px", "max-width: 900px")
        .replace(":focus-visible", ":hover")
        .replace("text-align: center;", "text-align: left;")
        .replace(' alt="Engineers examining a data center system"', "")
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("1200px page width" in error for error in report["errors"])
    assert any("visible focus treatment" in error for error in report["errors"])
    assert any("center the edition tagline" in error for error in report["errors"])
    assert any("meaningful alt text" in error for error in report["errors"])


def test_validator_rejects_unbounded_source_images(tmp_path):
    html, _ = _render()
    html = html.replace("max-width: 100%;", "max-width: 90%;")

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("constrain source images" in error for error in report["errors"])


def test_validator_rejects_an_unapproved_stylesheet(tmp_path):
    html, _ = _render()
    html = html.replace(
        "</head>",
        '<link rel="stylesheet" href="https://fonts.example/style.css"></head>',
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any(
        "must not load external stylesheets" in error for error in report["errors"]
    )


def test_validator_rejects_missing_canonical_class_wiring(tmp_path):
    html, _ = _render()
    html = html.replace(
        'class="edition-strap" data-edition-strap', "data-edition-strap"
    )
    html = html.replace('class="departments"', 'class="unstyled"', 1)

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("canonical edition-strap class" in error for error in report["errors"])
    assert any("canonical departments class" in error for error in report["errors"])


def test_validator_rejects_weak_hierarchy_and_missing_serif_type(tmp_path):
    html, _ = _render()
    html = (
        html.replace(" data-edition-strap", "", 1)
        .replace(" data-lead-story", "", 1)
        .replace("Georgia", "Arial")
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("exactly one edition strap" in error for error in report["errors"])
    assert any(
        "exactly one lead grid and lead story" in error for error in report["errors"]
    )
    assert any("local serif font family" in error for error in report["errors"])


def test_validator_rejects_an_undeclared_lead_layout(tmp_path):
    html, _ = _render()
    html = html.replace(' data-lead-layout="split"', "")

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any("data-lead-layout must be split" in error for error in report["errors"])


def test_validator_accepts_news_edition_without_operations(tmp_path):
    edition = _edition()
    edition["operations_details"] = []
    next(
        item
        for item in edition["coverage"]
        if item["desk_key"] == "cluster-infrastructure"
    )["status"] = "quiet"
    html, manifest, _ = _renderer.render_daybook(
        edition, _policy(), TEMPLATE.read_text()
    )
    result, report = _run_validator(tmp_path, html, manifest=manifest)
    assert result.returncode == 0, report
    assert report["passed"] is True


def test_validator_requires_canonical_front_page_ratio(tmp_path):
    html, _ = _render()
    html = html.replace(
        ".front-page {\n        display: grid;\n        grid-template-columns: repeat(2, minmax(0, 1fr))",
        ".front-page {\n        display: grid;\n        grid-template-columns: 25% 45% 30%",
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any(
        "canonical equal-column front-page grid" in error for error in report["errors"]
    )


def test_validator_requires_image_provenance_in_caption(tmp_path):
    html, _ = _render()
    html = html.replace(
        'href="https://images.example/source-page"',
        'href="https://images.example/other"',
    )

    result, report = _run_validator(tmp_path, html)

    assert result.returncode == 1
    assert any(
        "caption must link its source page" in error for error in report["errors"]
    )


@pytest.mark.parametrize(
    "asset",
    [
        '<img src="https://example.org/remote.png">',
        '<iframe src="https://example.org/embed"></iframe>',
        "<style>body { background: url(https://example.org/bg.png); }</style>",
        '<style>@import "https://example.org/fonts.css";</style>',
        '<video poster="https://example.org/poster.jpg"></video>',
        '<div onclick="alert(1)">Active content</div>',
    ],
)
def test_validator_rejects_external_assets_and_active_content(tmp_path, asset):
    html, _ = _render()
    result, report = _run_validator(
        tmp_path, html.replace("</body>", asset + "</body>")
    )
    assert result.returncode == 1
    assert report["passed"] is False


@pytest.mark.parametrize(
    "replacement",
    [
        "https://example.org/photo.png",
        "data:image/svg+xml;base64,PHN2Zy8+",
        "data:image/png;base64,bm90IGEgcG5n",
    ],
)
def test_validator_rejects_nonembedded_or_invalid_raster_bytes(tmp_path, replacement):
    html, _ = _render()
    import re

    html = re.sub(r'(<img src=")[^"]+', lambda match: match[1] + replacement, html)
    result, report = _run_validator(tmp_path, html)
    assert result.returncode == 1
    assert any("raster" in error for error in report["errors"])


def test_validator_rejects_reintroduced_editor_note(tmp_path):
    html, _ = _render()
    html = html.replace(
        "</main>", '<section id="editors-note"><h2>Editor’s Note</h2></section></main>'
    )
    result, report = _run_validator(tmp_path, html)
    assert result.returncode == 1
    assert any("must omit the editor's note" in error for error in report["errors"])
