"""Skill link validation includes deleted resources and both skill roots."""

import importlib.util
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "check_skill_links", ROOT / "scripts/check_skill_links.py"
)
links = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(links)


@pytest.mark.parametrize("directory", ["skills", ".agents/skills"])
def test_deleted_resource_is_reported(tmp_path, monkeypatch, directory):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    skill = tmp_path / directory / "demo"
    skill.mkdir(parents=True)
    source = skill / "SKILL.md"
    source.write_text("# Demo\n\n[Resource](resource.txt)\n")
    resource = skill / "resource.txt"
    resource.write_text("valid\n")
    assert links.check(tmp_path / directory) == []
    resource.unlink()
    assert links.check(tmp_path / directory) == [
        f"{directory}/demo/SKILL.md: missing local file {resource}"
    ]


def test_prose_resource_references_resolve_against_the_skill_directory(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    skill = tmp_path / "skills/demo"
    (skill / "references").mkdir(parents=True)
    (skill / "references/guide.md").write_text("# Guide\n")
    (skill / "SKILL.md").write_text(
        "# Demo\n\nLoad `agent_skills_tool` with resource=references/guide.md, "
        "or browse resource=references/ for more. Placeholders such as "
        "`resource=<path>` and `resource=...` are examples.\n\n"
        "Call `agent_skills_tool(operation=load_skill, resource=references/guide.md)`.\n"
        "```text\nresource=fenced-example.md\n```\n"
    )
    assert links.check(tmp_path / "skills") == []

    # The documented call form is inline code: a reference there is checked
    # whether or not the code span wraps onto another line.
    (skill / "references/guide.md").unlink()
    missing = f"skills/demo/SKILL.md: missing resource {(skill / 'references/guide.md').resolve()}"
    assert links.check(tmp_path / "skills") == [missing, missing]


def test_same_file_anchors_are_checked_against_the_linking_file(tmp_path, monkeypatch):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    skill = tmp_path / "skills/demo"
    skill.mkdir(parents=True)
    source = skill / "SKILL.md"
    source.write_text(
        "# Demo\n\n## Usage notes\n\nSee [usage](#usage-notes) and [gone](#gone).\n"
    )

    assert links.check(tmp_path / "skills") == [
        "skills/demo/SKILL.md: missing anchor SKILL.md#gone"
    ]


def test_link_syntax_inside_code_is_not_a_link(tmp_path, monkeypatch):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    skill = tmp_path / "skills/demo"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "# Demo\n\nWrite `[label](relative/path.md)` links.\n\n"
        "1. Nested example:\n\n   ```markdown\n   [example](nested.md)\n   ```\n\n"
        "````markdown\n```\n[quoted](quoted.md)\n```\n````\n\n"
        "A real link: [gone](missing.md)\n"
    )

    assert links.check(tmp_path / "skills") == [
        f"skills/demo/SKILL.md: missing local file {(skill / 'missing.md').resolve()}"
    ]


@pytest.mark.parametrize("directory", ["skills", ".agents/skills"])
def test_hook_entry_point_fails_for_either_skill_root(
    tmp_path, monkeypatch, capsys, directory
):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    for root in ("skills", ".agents/skills"):
        (tmp_path / root / "demo").mkdir(parents=True)
        (tmp_path / root / "demo/SKILL.md").write_text("# Demo\n")
    assert links.main() == 0

    (tmp_path / directory / "demo/SKILL.md").write_text("[Gone](gone.md)\n")

    assert links.main() == 1
    assert f"{directory}/demo/SKILL.md: missing local file" in capsys.readouterr().out


def test_link_hook_runs_without_selected_filenames():
    # pre-commit does not pass deleted paths. This is a selection requirement,
    # separate from the behavioral deletion check above.
    config = yaml.safe_load((ROOT / ".pre-commit-config.yaml").read_text())
    hook = next(
        hook
        for repo in config["repos"]
        if repo["repo"] == "local"
        for hook in repo["hooks"]
        if hook["id"] == "skill-links"
    )
    assert hook["always_run"] is True
    assert hook["pass_filenames"] is False


@pytest.mark.parametrize(
    "instruction",
    [
        "[Other](../../other/SKILL.md)",
        "`agent_skills_tool(operation=load_skill, skill_name=other)`",
        "`resource=../other/SKILL.md`",
        '`resource="../other/SKILL.md"`',
        '```json\n{"operation":"load_skill","skill_name":"other"}\n```',
        '```json\n{"skill_name":"demo","resource":"../other/SKILL.md"}\n```',
    ],
)
def test_installed_neighbor_is_not_a_runtime_dependency(
    tmp_path, monkeypatch, instruction
):
    monkeypatch.setattr(links, "ROOT", tmp_path)
    skills = tmp_path / "skills"
    for name in ("demo", "other"):
        (skills / name).mkdir(parents=True)
        (skills / name / "SKILL.md").write_text(f"# {name}\n")
    refs = skills / "demo/references"
    refs.mkdir()
    (refs / "guide.md").write_text(instruction)
    errors = links.check(skills)
    assert len(errors) == 1
    assert "demo/references/guide.md" in errors[0]
    assert "other" in errors[0]
