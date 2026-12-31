"""Validate client choices and identify requests sent to Switchyard."""

from dataclasses import dataclass
from typing import cast

from nat_helpers.model_profile_types import MODEL_PROFILES, ModelProfile


def validate_automatic_model(main: str) -> None:
    """Prevent a server setting from passing off a Switchyard alias as the main model."""
    if main.strip().startswith("daedalus/"):
        raise ValueError(
            "Use daedalus for the main model and configure routing in Switchyard"
        )


def client_profiles(workflow: dict, main: str) -> frozenset[str]:
    """Accept an older mounted alias table only if it cannot remap a choice."""
    validate_automatic_model(main)
    for field in ("request_model_profiles", "skill_model_profiles"):
        if workflow.get(field, {}) != {}:
            raise ValueError(
                f"Remove workflow.{field} and configure routing in Switchyard"
            )
    profiles = workflow.get("model_profiles", [])
    if "model_routes" in workflow:
        routes = workflow["model_routes"]
        if (
            "model_profiles" in workflow
            or not isinstance(routes, dict)
            or any(value != f"{main}/{key}" for key, value in routes.items())
        ):
            raise ValueError(
                "Use workflow.model_profiles for client choices and configure routes in Switchyard"
            )
        profiles = list(routes)
    if (
        not isinstance(profiles, list)
        or any(name not in MODEL_PROFILES for name in profiles)
        or len(set(profiles)) != len(profiles)
    ):
        raise ValueError("Invalid workflow.model_profiles")
    return frozenset(profiles)


def requested_profile(additional_props: object) -> ModelProfile | None:
    if additional_props is None:
        return None
    if not isinstance(additional_props, dict):
        raise ValueError("additional_props must be an object")
    if "model_profile" not in additional_props:
        return None
    value = additional_props["model_profile"]
    if not isinstance(value, str) or value not in MODEL_PROFILES:
        raise ValueError("model_profile must be one of: " + ", ".join(MODEL_PROFILES))
    return cast(ModelProfile, value)


@dataclass(frozen=True)
class ModelRequest:
    name: str
    requested: ModelProfile | None
    autonomy: bool

    @classmethod
    def from_request(
        cls,
        main: str,
        profiles: frozenset[str],
        additional_props: object,
        *,
        autonomy: bool,
    ):
        requested = requested_profile(additional_props)
        if requested is not None and requested not in profiles:
            raise ValueError(f"model_profile '{requested}' is not configured")
        name = main
        if autonomy:
            if main == "daedalus":
                name = "daedalus/autonomy"
        elif requested:
            name = f"{main}/{requested}"
        return cls(name, requested, autonomy)

    def metadata(self) -> dict:
        profile = self.requested or "automatic"
        return {
            "requested_model_profile": profile,
            "effective_model_profile": "automatic" if self.autonomy else profile,
            "model_selection_source": "autonomous"
            if self.autonomy
            else "explicit"
            if self.requested
            else "automatic",
            "model_promotion_count": 0,
        }
