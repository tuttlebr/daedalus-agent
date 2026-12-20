"""Validated contracts for responsibility-driven autonomy.

These contracts deliberately do not accept the retired research-feed output or
configuration. External observations are data; only operator configuration can
enable a responsibility or change its authority.
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationInfo,
    field_validator,
    model_validator,
)

TIMEZONE = "America/Detroit"
EASTERN = ZoneInfo(TIMEZONE)
Text = Annotated[str, StringConstraints(min_length=1, max_length=4000, pattern=r"\S")]
Identifier = Annotated[
    str, StringConstraints(min_length=1, max_length=160, pattern=r"^[a-zA-Z0-9_.:-]+$")
]
Responsibility = Literal["calendar", "lighting", "cluster", "evolution", "automations"]
TaskKind = Literal[
    "automation",
    "calendar_discovery",
    "calendar_event",
    "sports_discovery",
    "game_lighting",
    "cluster_maintenance",
    "evolution",
]
OutcomeStatus = Literal["completed", "partial", "failed", "deferred", "uncertain"]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


class ResponsibilityConfig(Contract):
    enabled: bool = True
    intervalSeconds: int = Field(default=3600, ge=300, le=604800)
    instructions: str = Field(default="", max_length=4000)
    # Python weekday numbering: Monday=0, Sunday=6. Months are inclusive.
    weekdays: list[Annotated[int, Field(ge=0, le=6)]] = Field(
        default_factory=lambda: list(range(7)), min_length=1, max_length=7
    )
    months: list[Annotated[int, Field(ge=1, le=12)]] = Field(
        default_factory=lambda: list(range(1, 13)), min_length=1, max_length=12
    )

    @field_validator("weekdays", "months")
    @classmethod
    def unique_window(cls, values: list[int]) -> list[int]:
        if len(set(values)) != len(values):
            raise ValueError("Window values must be unique")
        return values


class CalendarConfig(ResponsibilityConfig):
    intervalSeconds: int = Field(default=21600, ge=300, le=604800)
    calendarId: str = Field(default="", max_length=512)
    sources: list[str] = Field(
        default_factory=lambda: ["https://www.salinemi.gov/newslist.php"],
        min_length=1,
        max_length=30,
    )
    preferences: str = Field(default="", max_length=4000)
    reminderMinutes: list[int] = Field(default_factory=list, max_length=5)

    @field_validator("sources")
    @classmethod
    def public_sources(cls, values: list[str]) -> list[str]:
        for value in values:
            validate_source_url(value)
        return list(dict.fromkeys(values))

    @field_validator("reminderMinutes")
    @classmethod
    def reminder_bounds(cls, values: list[int]) -> list[int]:
        if any(value < 0 or value > 40320 for value in values):
            raise ValueError("Reminder minutes must be between zero and four weeks")
        return sorted(set(values))


class GameLightingConfig(ResponsibilityConfig):
    intervalSeconds: int = Field(default=21600, ge=300, le=604800)
    scene: str = Field(default="Go Green!", min_length=1, max_length=160)
    catchUpMinutes: int = Field(default=15, ge=0, le=60)
    # Empty means all household lights discoverable through the configured tool.
    lightIds: list[str] = Field(default_factory=list, max_length=500)
    team: str = Field(default="Michigan State", min_length=1, max_length=160)
    sports: list[Literal["football", "mens_basketball"]] = Field(
        default_factory=lambda: ["football", "mens_basketball"],
        min_length=1,
        max_length=2,
    )


class LightingRule(GameLightingConfig):
    id: Identifier
    title: Annotated[str, StringConstraints(min_length=1, max_length=80)]


class LightingConfig(GameLightingConfig):
    rules: list[LightingRule] = Field(default_factory=list, max_length=20)

    @field_validator("rules")
    @classmethod
    def unique_rules(cls, rules: list[LightingRule]) -> list[LightingRule]:
        if len({rule.id for rule in rules}) != len(rules):
            raise ValueError("Lighting rule IDs must be unique")
        return rules


AutomationTools = Annotated[
    list[
        Annotated[
            str,
            StringConstraints(
                min_length=1, max_length=200, pattern=r"^[a-zA-Z0-9_.:-]+$"
            ),
        ]
    ],
    Field(min_length=1, max_length=100),
]


class AutomationRule(ResponsibilityConfig):
    id: Identifier
    title: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    instructions: Text
    allowedTools: AutomationTools
    # Empty means interval-based checks. Otherwise run at these local times.
    dailyTimes: list[
        Annotated[str, StringConstraints(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]
    ] = Field(default_factory=list, max_length=24)
    catchUpMinutes: int = Field(default=15, ge=1, le=60)

    @field_validator("allowedTools", "dailyTimes")
    @classmethod
    def unique_values(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values):
            raise ValueError("Automation values must be unique")
        return values


class AutomationsConfig(Contract):
    enabled: bool = True
    rules: list[AutomationRule] = Field(default_factory=list, max_length=50)

    @field_validator("rules")
    @classmethod
    def unique_rules(cls, rules: list[AutomationRule]) -> list[AutomationRule]:
        if len({rule.id for rule in rules}) != len(rules):
            raise ValueError("Automation IDs must be unique")
        return rules


class ClusterConfig(ResponsibilityConfig):
    intervalSeconds: int = Field(default=900, ge=300, le=604800)
    contexts: list[str] = Field(default_factory=list, max_length=30)
    excludedNamespaces: list[str] = Field(default_factory=list, max_length=100)
    configurationSource: Literal["cluster_managed"] = "cluster_managed"
    lanVerificationSource: str = Field(default="", max_length=2000)
    maintenancePolicy: str = Field(default="", max_length=4000)


class Responsibilities(Contract):
    automations: AutomationsConfig = Field(default_factory=AutomationsConfig)
    calendar: CalendarConfig = Field(default_factory=CalendarConfig)
    lighting: LightingConfig = Field(default_factory=LightingConfig)
    cluster: ClusterConfig = Field(default_factory=ClusterConfig)
    evolution: ResponsibilityConfig = Field(
        default_factory=lambda: ResponsibilityConfig(intervalSeconds=86400)
    )


class CharterConfig(Contract):
    version: Literal[2] = 2
    enabled: bool = True
    timezone: Literal["America/Detroit"] = TIMEZONE
    responsibilities: Responsibilities = Field(default_factory=Responsibilities)
    # New kinds of actions require user activation. Model output cannot set this.
    expansionPolicy: Literal["propose"] = "propose"
    maxToolCalls: int = Field(default=40, ge=5, le=100)
    maxRunSeconds: int = Field(default=600, ge=60, le=1800)
    maxAttempts: int = Field(default=3, ge=1, le=5)
    maxPendingActions: int = Field(default=500, ge=10, le=2000)
    maxRunsStored: int = Field(default=500, ge=10, le=2000)

    @model_validator(mode="before")
    @classmethod
    def retire_briefing_settings(cls, value):
        # Read existing configuration without reviving the removed briefing.
        if isinstance(value, dict):
            return {
                key: item
                for key, item in value.items()
                if key not in {"summary", "maxSummariesStored"}
            }
        return value

    @model_validator(mode="after")
    def queue_capacity(self) -> CharterConfig:
        if self.maxPendingActions <= (
            len(self.responsibilities.lighting.rules)
            + len(self.responsibilities.automations.rules)
            + 4
        ):
            raise ValueError("Leave queue capacity for discovery and game actions")
        return self


def validate_source_url(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or len(value) > 2048
    ):
        raise ValueError("A source must have an HTTP(S) URL without credentials")
    return value


def instant(value: str) -> datetime:
    """Reject naive instants rather than silently applying the host timezone."""
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None or result.utcoffset() is None:
        raise ValueError("A timed event must include its UTC offset")
    return result


class CalendarEvent(Contract):
    sourceKey: Identifier
    sourceUrl: str
    title: Annotated[str, StringConstraints(min_length=1, max_length=300)]
    description: str = Field(default="", max_length=4000)
    applicability: Text
    allDay: bool
    # Date-only strings for all-day events; explicit offsets for timed events.
    # End is exclusive, including for multi-day collection windows.
    start: str
    end: str
    cancelled: bool = False

    _source = field_validator("sourceUrl")(validate_source_url)

    @model_validator(mode="after")
    def valid_dates(self) -> CalendarEvent:
        if self.allDay:
            start, end = date.fromisoformat(self.start), date.fromisoformat(self.end)
            if self.start != start.isoformat() or self.end != end.isoformat():
                raise ValueError("All-day events require ISO dates")
        else:
            start, end = instant(self.start), instant(self.end)
        if end <= start:
            raise ValueError("Event end must follow its start")
        return self

    def is_past(self, timestamp: int) -> bool:
        local = datetime.fromtimestamp(timestamp / 1000, EASTERN)
        if self.allDay:
            return date.fromisoformat(self.end) <= local.date()
        return instant(self.end) <= local

    def calendar_times(self) -> dict:
        if self.allDay:
            return {"start": {"date": self.start}, "end": {"date": self.end}}
        return {
            field: {
                "dateTime": instant(getattr(self, field))
                .astimezone(EASTERN)
                .isoformat(),
                "timeZone": TIMEZONE,
            }
            for field in ("start", "end")
        }


class Game(Contract):
    sourceKey: Identifier
    sourceUrl: str
    sport: Literal["football", "mens_basketball"]
    opponent: Annotated[str, StringConstraints(min_length=1, max_length=160)]
    start: str = Field(
        description="Verified ISO 8601 start time with an explicit UTC offset. Leave games with unconfirmed times in skipped."
    )
    status: Literal["scheduled", "cancelled", "completed", "postponed"]

    _source = field_validator("sourceUrl")(validate_source_url)

    @field_validator("start")
    @classmethod
    def valid_start(cls, value: str) -> str:
        instant(value)
        return value


class Evidence(Contract):
    description: Text
    reference: str = Field(default="", max_length=2048)


class SummaryFormatError(ValueError):
    """Correction text built exclusively from the violated rules' fixed hints."""


class ActionOutcome(Contract):
    status: OutcomeStatus
    summary: Annotated[
        str, StringConstraints(min_length=1, max_length=600, pattern=r"\S")
    ] = Field(
        description="Give the result in one sentence. For a blocker or partial result, include the gap, the next step and how to verify it. Use one line, at most three sentences and 80 words. Keep diagnostics in evidence or notes."
    )
    reportVersion: Literal[1] = 1
    # The runtime overwrites this field from actual dispatch history.
    mutationAttempted: bool = False
    evidence: list[Evidence] = Field(
        default_factory=list,
        max_length=30,
        validate_default=True,
        description="Required for completed and partial outcomes. Include at least one observation from an actual check, with a reference when available.",
    )
    externalId: str = Field(default="", max_length=512)
    # Captured remote state enables reconciliation while respecting user edits.
    observedState: dict = Field(default_factory=dict)
    skipped: list[str] = Field(default_factory=list, max_length=500)
    recommendations: list[Text] = Field(default_factory=list, max_length=20)

    @field_validator("summary")
    @classmethod
    def concise_summary(cls, value: str) -> str:
        # The runtime compares diagnostics to detect a repeated failed repair.
        # Keep one stable hint per violated rule, independent of the input text.
        hints = []
        if "\n" in value or "\r" in value:
            hints.append("Put the handoff on one line.")
        if len(value.split()) > 80:
            hints.append("Shorten the handoff to at most 80 words.")
        # A time or title inside a sentence is not a sentence boundary.
        # Keep a final period, and count "p.m. The ..." as two sentences.
        prose = re.sub(
            r"\b(?:[ap]\.m|e\.g|i\.e)\.(?=\s+(?:[a-z0-9]|Eastern\b|[ECMP][SD]?T\b))"
            r"|\b(?:Mr|Mrs|Ms|Dr|Prof|St)\.(?=\s+[A-Z])",
            "",
            value,
        )
        if len(re.findall(r"[.!?](?:\s+|$)", prose)) > 3:
            hints.append("Use at most three sentences.")
        if hints:
            raise SummaryFormatError(" ".join(hints))
        return value

    @field_validator("evidence")
    @classmethod
    def verified_completion(
        cls, value: list[Evidence], info: ValidationInfo
    ) -> list[Evidence]:
        if info.data.get("status") in {"completed", "partial"} and not value:
            raise ValueError("Completion requires verification evidence")
        return value

    @field_validator("observedState")
    @classmethod
    def bounded_state(cls, value: dict) -> dict:
        if len(json.dumps(value, ensure_ascii=False).encode()) > 32768:
            raise ValueError("Observed state exceeds 32768 serialized UTF-8 bytes")
        return value


class Proposal(Contract):
    id: Identifier
    title: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    benefit: Annotated[
        str, StringConstraints(min_length=1, max_length=240, pattern=r"\S")
    ]
    trigger: Text
    requiredAccess: Text
    actions: Text
    limits: Text

    @field_validator("title", "benefit")
    @classmethod
    def concise_proposal(cls, value: str, info) -> str:
        maximum = 10 if info.field_name == "title" else 35
        if len(value.split()) > maximum or "\n" in value or "\r" in value:
            raise ValueError("Write a short title and one-sentence benefit")
        return value


class ObservationError(ValueError):
    """A task cannot commit this result. Messages must omit model and service data."""


class CharterOutput(Contract):
    outcome: ActionOutcome
    calendarEvents: list[CalendarEvent] = Field(default_factory=list, max_length=50)
    games: list[Game] = Field(default_factory=list, max_length=100)
    proposals: list[Proposal] = Field(default_factory=list, max_length=5)
    notes: str = Field(default="", max_length=4000)

    def check_task(self, kind: str) -> None:
        """Check what the publisher and scheduler can verify without stored state."""
        if self.calendarEvents and kind != "calendar_discovery":
            raise ObservationError(
                "Only calendar discovery may schedule calendar events"
            )
        if self.proposals and kind != "evolution":
            raise ObservationError(
                "Only evolution may publish responsibility proposals"
            )
        if self.games and kind != "sports_discovery":
            if kind != "game_lighting":
                raise ObservationError(
                    "Only sports discovery may schedule game lighting"
                )
            if (
                len(self.games) != 1
                or self.outcome.status != "deferred"
                or self.outcome.mutationAttempted
            ):
                raise ObservationError(
                    "A game schedule correction requires one unattempted deferred activation"
                )
        if kind == "calendar_event" and self.outcome.status == "completed":
            if not self.outcome.externalId or not self.outcome.observedState:
                raise ObservationError(
                    "Calendar completion requires the verified externalId and observedState"
                )

    @model_validator(mode="after")
    def unique_observations(self) -> CharterOutput:
        for identities in (
            [event.sourceKey for event in self.calendarEvents],
            [(game.sport, game.sourceKey) for game in self.games],
            [proposal.id for proposal in self.proposals],
        ):
            if len(identities) != len(set(identities)):
                raise ValueError("Each observation identity must occur once per result")
        return self


def stable_id(kind: str, identity: str) -> str:
    digest = hashlib.sha256(f"{kind}:{identity}".encode()).hexdigest()[:32]
    return f"{kind}:{digest}"


def revision(value: dict) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()[:32]


TASK_RESPONSIBILITY: dict[str, str] = {
    "automation": "automations",
    "calendar_discovery": "calendar",
    "calendar_event": "calendar",
    "sports_discovery": "lighting",
    "game_lighting": "lighting",
    "cluster_maintenance": "cluster",
    "evolution": "evolution",
}


def task_settings(config: CharterConfig, kind: str, payload: dict | None = None):
    name = TASK_RESPONSIBILITY.get(kind)
    if not name:
        return None
    settings = getattr(config.responsibilities, name)
    rule_id = (payload or {}).get("ruleId")
    if name in {"lighting", "automations"} and rule_id:
        return next((rule for rule in settings.rules if rule.id == rule_id), None)
    return None if name == "automations" else settings


def in_window(settings: ResponsibilityConfig, timestamp: int) -> bool:
    local = datetime.fromtimestamp(timestamp / 1000, EASTERN)
    return local.weekday() in settings.weekdays and local.month in settings.months


def task_note_key(task: dict) -> str:
    rule_id = task.get("payload", {}).get("ruleId")
    return f"{task['responsibility']}:{rule_id}" if rule_id else task["responsibility"]


def task_enabled(
    config: CharterConfig,
    kind: str,
    payload: dict | None = None,
    timestamp: int | None = None,
) -> bool:
    if not config.enabled:
        return False
    name = TASK_RESPONSIBILITY.get(kind)
    settings = task_settings(config, kind, payload)
    return bool(
        name
        and getattr(config.responsibilities, name).enabled
        and settings
        and settings.enabled
        and (
            kind != "automation"
            or (payload or {}).get("ruleRevision") == revision(settings.model_dump())
        )
        and (
            timestamp is None
            or in_window(
                settings,
                (payload or {}).get("scheduledAt", timestamp)
                if kind == "automation" and settings.dailyTimes
                else timestamp,
            )
        )
    )
