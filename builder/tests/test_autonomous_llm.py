"""Only trusted metadata can identify an autonomous job."""

import pytest
from nat_helpers.autonomous_llm import is_authenticated_autonomy_request
from nat_helpers.model_routing import ModelRequest


@pytest.mark.parametrize("main", ["daedalus", "standalone"])
@pytest.mark.parametrize("explicit", [None, "max"])
def test_job_uses_the_main_connection_and_ignores_caller_pins(
    monkeypatch, main, explicit
):
    monkeypatch.setenv("AUTONOMOUS_LLM_MODEL_MODEL", "daedalus/max")
    monkeypatch.setenv("AUTONOMOUS_LLM_MODEL_BASE_URL", "https://unrelated.invalid/v1")
    props = {"model_profile": explicit} if explicit else {}
    job = ModelRequest.from_request(main, frozenset({"max"}), props, autonomy=True)
    assert job.name == ("daedalus/autonomy" if main == "daedalus" else main)
    assert job.metadata()["effective_model_profile"] == "automatic"
    assert job.metadata()["model_selection_source"] == "autonomous"


@pytest.mark.parametrize(
    "scope,expected",
    [("autonomy", True), ("AUTONOMY", True), ("", False), ("chat", False)],
)
def test_selection_requires_trusted_scope(monkeypatch, scope, expected):
    monkeypatch.setattr(
        "nat_helpers.identity.trusted_request_header_from_context", lambda _: scope
    )
    assert is_authenticated_autonomy_request() is expected


def test_untrusted_scope_cannot_identify_an_autonomous_job(monkeypatch):
    def reject(_):
        raise ValueError("valid x-daedalus-internal-token is required")

    monkeypatch.setattr(
        "nat_helpers.identity.trusted_request_header_from_context", reject
    )
    assert not is_authenticated_autonomy_request()
