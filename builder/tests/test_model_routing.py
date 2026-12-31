"""Deterministic policy, isolation and trusted-dispatch tests."""

import asyncio
from pathlib import Path

import pytest
import yaml
from agent_skills.agent_skills_function import (
    AgentSkillsConfig,
    _list_skills,
    _load_skill,
)
from agent_skills.load_events import SkillLoadEvent, skill_load_scope
from nat_helpers.agent_loop_guard import agent_run_scope, current_agent_run
from nat_helpers.model_profile_types import MODEL_PROFILES
from nat_helpers.model_routing import ModelRequest, client_profiles


def request(props, profiles=frozenset(MODEL_PROFILES)):
    return ModelRequest.from_request("daedalus", profiles, props, autonomy=False)


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "",
        "default",
        "deep",
        "deep_max",
        "none",
        "automatic",
        "daedalus/max",
        "autonomy",
        "hindsight_retain",
        "HIGH",
        " high",
        1,
        True,
        {},
        [],
    ],
)
def test_explicit_selection_rejects_invalid_json(bad):
    with pytest.raises(ValueError, match="model_profile"):
        request({"model_profile": bad})


@pytest.mark.parametrize("profile", MODEL_PROFILES)
def test_client_choice_is_forwarded_verbatim(profile):
    intent = request({"model_profile": profile, "unrelated": 7})
    assert intent.name == f"daedalus/{profile}"
    assert intent.metadata()["model_selection_source"] == "explicit"
    assert intent.metadata()["model_promotion_count"] == 0


def test_no_profile_configuration_allows_only_automatic_requests():
    profiles = client_profiles({}, "daedalus")
    for props in (None, {}, {"autonomy": True, "skill": "heavy"}):
        assert request(props, profiles).name == "daedalus"
    for profile in MODEL_PROFILES:
        with pytest.raises(ValueError, match="not configured"):
            request({"model_profile": profile}, profiles)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"model_profiles": ["high", "high"]},
        {"model_profiles": ["none"]},
        {"model_profiles": ["autonomy"]},
        {"model_routes": {"high": "daedalus/max"}},
        {"model_profiles": ["high"], "model_routes": {"high": "daedalus/high"}},
        {"model_routes": {"default": "alias"}},
        {"model_routes": {"unknown": "alias"}},
        {"model_routes": {"deep": "alias"}},
        {"model_routes": {"deep_max": "alias"}},
        {"model_routes": {"none": "alias"}},
        {"request_model_profiles": {"daily_summary": "none"}},
        {"skill_model_profiles": {"heavy": "none"}},
        {"request_model_profiles": {"daily_summary": "high"}},
        {"skill_model_profiles": {"heavy": "high"}},
        {"model_routes": {"high": "   "}},
        {"model_routes": {"high": 123}},
        {"request_model_profiles": {"research": "default"}},
        {"request_model_profiles": {"daily_summary": "deep"}},
        {"request_model_profiles": {"daily_summary": "deep_max"}},
        {"skill_model_profiles": {"heavy": "deep"}},
        {"skill_model_profiles": {"heavy": "deep_max"}},
    ],
)
def test_invalid_configuration_fails(kwargs):
    with pytest.raises(ValueError):
        client_profiles(kwargs, "daedalus")


def test_legacy_identity_maps_preserve_choices_but_never_set_policy():
    legacy = {"model_routes": {"high": "daedalus/high"}}
    assert client_profiles(legacy, "daedalus") == {"high"}
    for field in ("request_model_profiles", "skill_model_profiles"):
        with pytest.raises(ValueError, match="Switchyard"):
            client_profiles({**legacy, field: {"daily_summary": "high"}}, "daedalus")
    with pytest.raises(ValueError, match="Switchyard"):
        client_profiles({}, "daedalus/high")


def test_concurrent_requests_do_not_share_choices():
    async def scenario():
        async def one(props):
            with agent_run_scope() as run:
                intent = request(props)
                await asyncio.sleep(0)
                assert current_agent_run() is run
                return intent.name

        assert await asyncio.gather(
            one({}), one({"model_profile": "low"}), one({"model_profile": "max"})
        ) == ["daedalus", "daedalus/low", "daedalus/max"]
        assert current_agent_run() is None

    asyncio.run(scenario())


def test_only_successful_main_load_notifies_and_output_is_preserved(
    tmp_path, monkeypatch
):
    directory = tmp_path / "heavy"
    directory.mkdir()
    (directory / "SKILL.md").write_text(
        "---\nname: heavy\ndescription: Test\n---\nInstructions."
    )
    (directory / "reference.md").write_text("Reference.")
    config = AgentSkillsConfig(skills_directory=str(tmp_path))
    parser = config.get_parser()
    events = []

    async def scenario():
        with skill_load_scope(events.append):
            await _list_skills(parser)
            assert await _load_skill(parser, "heavy", "reference.md") == "Reference."
            assert "not found" in await _load_skill(parser, "missing")
            assert "Error:" in await _load_skill(parser, "heavy", "missing.md")
            assert not events
            output = await _load_skill(parser, "heavy")
            assert output.startswith("Instructions.") and "reference.md" in output
            assert events == [SkillLoadEvent("heavy")]
            events.clear()

            def fail(_):
                raise ValueError("Cannot list resources")

            monkeypatch.setattr(parser, "list_skill_resources", fail)
            assert await _load_skill(parser, "heavy") == "Error: Cannot list resources"
            assert not events

    asyncio.run(scenario())


def test_shipped_workflow_leaves_automatic_routing_to_gateway():
    path = Path(__file__).resolve().parents[2] / "backend/tool-calling-config.yaml"
    workflow = yaml.safe_load(path.read_text())["workflow"]
    assert (
        not {"model_routes", "request_model_profiles", "skill_model_profiles"}
        & workflow.keys()
    )
    profiles = client_profiles(workflow, "daedalus")
    assert profiles == {"low", "high", "max"}
    for unavailable in ("instant", "medium", "xhigh"):
        with pytest.raises(ValueError, match="not configured"):
            request({"model_profile": unavailable}, profiles)
    assert request({}, profiles).name == "daedalus"
