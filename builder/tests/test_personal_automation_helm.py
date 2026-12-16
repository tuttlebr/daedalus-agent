"""The dashboard and daemon must agree on the exact scheduling policy."""

import json
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.requires_helm
GUEST = {"userId": "alex", "allowedTools": ["nws_weather_tool"]}


def render(settings, *, valid=True):
    result = subprocess.run(
        ["helm", "template", "fixture", "helm/daedalus", "-f", "-"],
        input=json.dumps({"autonomousAgent": {"userId": "owner", **settings}}),
        cwd=ROOT,
        text=True,
        capture_output=True,
        timeout=90,
        check=False,
    )
    if not valid:
        assert result.returncode != 0
        return {}
    assert result.returncode == 0, result.stderr
    return {
        container["name"]: {
            entry["name"]: entry.get("value") for entry in container.get("env", [])
        }
        for doc in yaml.safe_load_all(result.stdout)
        if doc and doc["kind"] == "Deployment"
        for container in doc["spec"]["template"]["spec"]["containers"]
    }


@pytest.mark.parametrize("personal", [False, True])
def test_same_scope_for_worker_and_frontend(personal):
    users = [GUEST] if personal else []
    settings = {"personalUsers": users} if personal else {}
    settings.update(env={"overrides": {"AUTONOMOUS_USER_ID": "existing"}})
    deployments = render(settings)
    for name in ("frontend", "autonomous-agent"):
        env = deployments[name]
        assert env["AUTONOMOUS_USER_ID"] == "existing"
        assert json.loads(env["AUTONOMOUS_PERSONAL_USERS"]) == users
    assert deployments["frontend"]["AUTONOMY_WORKER_SUSPENDED"] == "false"


@pytest.mark.parametrize("settings", [{"enabled": False}, {"suspend": True}])
def test_frontend_knows_when_no_work_can_run(settings):
    assert render(settings)["frontend"]["AUTONOMY_WORKER_SUSPENDED"] == "true"


@pytest.mark.parametrize(
    "users",
    [
        "all",
        [GUEST, GUEST],
        [{**GUEST, "userId": "owner"}],
        [{**GUEST, "allowedTools": []}],
        [{**GUEST, "allowedTools": ["*"]}],
        [{**GUEST, "userId": f"guest-{i}"} for i in range(9)],
    ],
)
def test_malformed_enrollment_fails_render(users):
    render({"personalUsers": users}, valid=False)
