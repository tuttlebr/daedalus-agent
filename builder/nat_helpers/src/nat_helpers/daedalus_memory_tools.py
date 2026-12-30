"""Daedalus memory tools with server-authoritative user identity."""

import json
import logging
import re
import uuid
from typing import Any

from daedalus_runtime.tools import (
    ToolConfig,
    ToolDefinition,
    ToolRegistry,
    register_tool,
)
from nat_helpers.identity import (
    authenticated_user_id_from_context,
    execution_id_from_context_or_none,
    request_id_from_context_or_none,
)
from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger(__name__)

_BRIEFING_HEALTH = re.compile(r"\b(?:health|medical|wellness)\b", re.I)
_BRIEFING_POLICY = re.compile(
    r"\b(?:preferences?|rules?|policy|should|how (?:do|to)|quiet|slow|little|nothing|no (?:new|significant)|empty|discreetly)\b",
    re.I,
)
DAILY_BRIEFING_MIN_TOP_K = 24
DAILY_BRIEFING_QUERY_TERMS = (
    "daily summary reader preferences recent changes interests Saline Ann Arbor "
    "birding photography outings science fiction music concerts local news "
    "technical deep dives sports teams fantasy leagues birthdays holidays "
    "upcoming and active travel conferences tickets plans cancellations "
    "recent reminders already reported updates relevant safety alerts"
)
DAILY_BRIEFING_TRIGGERS = (
    "daily summary",
    "daily summaries",
    "daily briefing",
    "daily briefings",
    "daily brief",
    "daily summry",
    "morning briefing",
    "morning brief",
    "catch me up on today",
)


class DaedalusAddMemoryConfig(ToolConfig, name="daedalus_add_memory"):
    """Add memory using the authenticated request identity."""

    description: str = Field(
        default="Store a memory for the authenticated user.",
        description="The description of this function's use for tool calling agents.",
    )


class DaedalusGetMemoryConfig(ToolConfig, name="daedalus_get_memory"):
    """Search memory using the authenticated request identity."""

    description: str = Field(
        default="Retrieve memories for the authenticated user.",
        description="The description of this function's use for tool calling agents.",
    )
    top_k: int = Field(
        default=5,
        ge=1,
        le=50,
        description="Default maximum number of memories to return.",
    )


class AddMemoryInput(BaseModel):
    """LLM-facing add-memory input. User identity is intentionally absent."""

    model_config = ConfigDict(extra="ignore")

    memory: str = Field(description="Single declarative memory sentence to store.")
    tags: list[str] = Field(default_factory=list, description="Optional memory tags.")
    metadata: dict[str, Any] = Field(
        default_factory=dict,
        description="Optional memory metadata.",
    )
    key_value_pairs: dict[str, Any] | None = Field(
        default=None,
        description="Optional structured key/value metadata.",
    )


class GetMemoryInput(BaseModel):
    """LLM-facing memory-search input. User identity is intentionally absent."""

    model_config = ConfigDict(extra="ignore")

    query: str = Field(description="Search query for retrieving relevant memories.")
    top_k: int | None = Field(
        default=None,
        ge=1,
        le=50,
        description="Maximum number of memories to return.",
    )


def _merge_metadata(
    metadata: dict[str, Any],
    key_value_pairs: dict[str, Any] | None,
) -> dict[str, Any]:
    merged = dict(metadata or {})
    if not key_value_pairs:
        return merged

    existing = merged.get("key_value_pairs")
    if isinstance(existing, dict):
        merged["key_value_pairs"] = {**existing, **key_value_pairs}
    else:
        merged["key_value_pairs"] = dict(key_value_pairs)
    return merged


def _memory_to_jsonable(memory: Any) -> Any:
    if hasattr(memory, "model_dump"):
        return memory.model_dump(mode="json")
    if hasattr(memory, "dict"):
        return memory.dict()
    if isinstance(memory, dict):
        return memory
    if hasattr(memory, "__dict__"):
        return dict(memory.__dict__)
    return str(memory)


def _is_daily_briefing_query(query: str) -> bool:
    normalized = " ".join(query.lower().split())
    return any(trigger in normalized for trigger in DAILY_BRIEFING_TRIGGERS)


def _expand_memory_search(query: str, top_k: int) -> tuple[str, int]:
    # A narrow preference lookup does not need a whole edition's topic list.
    if not _is_daily_briefing_query(query) or (
        _BRIEFING_HEALTH.search(query)
        and _BRIEFING_POLICY.search(" ".join(query.split()))
    ):
        return query, top_k

    return (
        f"{query} {DAILY_BRIEFING_QUERY_TERMS}",
        max(top_k, DAILY_BRIEFING_MIN_TOP_K),
    )


@register_tool(config_type=DaedalusAddMemoryConfig)
async def daedalus_add_memory(config: DaedalusAddMemoryConfig, builder: ToolRegistry):
    """Register a memory-add tool that ignores model-supplied user identity."""

    async def _arun(input_data: AddMemoryInput) -> str:
        memory_text = (input_data.memory or "").strip()
        if not memory_text:
            return "Error: memory is required."

        try:
            user_id = authenticated_user_id_from_context()
        except Exception as exc:
            logger.warning("Denied add_memory without trusted identity: %s", exc)
            return f"Error: add_memory denied: {exc}."

        metadata = _merge_metadata(
            input_data.metadata,
            input_data.key_value_pairs,
        )

        reservation = None
        execution_id = execution_id_from_context_or_none()
        if execution_id:
            from nat_helpers.idempotency import reserve_operation

            try:
                reservation = await reserve_operation(
                    user_id=user_id,
                    execution_id=execution_id,
                    operation="add_memory",
                    arguments={
                        "memory": memory_text,
                        "tags": input_data.tags,
                        "metadata": metadata,
                    },
                )
            except Exception as exc:
                logger.exception("Unable to reserve autonomous memory write")
                return f"Error: add_memory idempotency unavailable: {exc}."
            if not reservation.acquired:
                if reservation.state == "completed" and reservation.stored_result:
                    return reservation.stored_result
                return (
                    "Memory write wasn't repeated because the same autonomous "
                    "operation has an existing or ambiguous execution record."
                )

        from nat_helpers.hindsight_client import client_from_env, memory_mode

        try:
            mode = memory_mode()
        except ValueError as exc:
            logger.error("Invalid memory authority configuration")
            return f"Error adding memory: {exc}"

        request_id = (
            request_id_from_context_or_none() or execution_id or str(uuid.uuid4())
        )
        if mode == "disabled":
            return "Durable memory is disabled by the operator."
        try:
            await client_from_env().retain_explicit(
                user_id=user_id,
                content=memory_text,
                tags=input_data.tags,
                metadata=metadata,
                request_id=request_id,
            )
        except Exception:
            logger.exception("Authoritative Hindsight memory write failed")
            return "Error adding memory: durable memory is unavailable."

        from nat_helpers.hindsight_memory_context import retire_session_briefs

        await retire_session_briefs(user_id)
        result = (
            "Memory added successfully. You can continue. Please respond to the user."
        )
        if reservation is not None:
            from nat_helpers.idempotency import complete_operation

            # The memory is already retained. An unavailable receipt store must
            # not turn that success into a tool error (the model could then
            # write it again); the reservation stays in_progress, which still
            # blocks replays. Same as the Rust tool and document ingestion.
            try:
                finalized = await complete_operation(reservation, result)
            except Exception as exc:
                logger.warning(
                    "memory_write_receipt_unavailable error_class=%s",
                    type(exc).__name__,
                )
            else:
                if not finalized:
                    logger.warning("memory_write_receipt_not_owned")
        return result

    yield ToolDefinition.from_fn(
        _arun,
        description=config.description,
        input_schema=AddMemoryInput,
    )


@register_tool(config_type=DaedalusGetMemoryConfig)
async def daedalus_get_memory(config: DaedalusGetMemoryConfig, builder: ToolRegistry):
    """Register a memory-search tool that ignores model-supplied user identity."""

    async def _arun(input_data: GetMemoryInput) -> str:
        query = (input_data.query or "").strip()
        if not query:
            return "Memories as a JSON: \n[]"

        try:
            user_id = authenticated_user_id_from_context()
        except Exception as exc:
            logger.warning("Denied get_memory without trusted identity: %s", exc)
            return f"Error: get_memory denied: {exc}."

        search_query, top_k = _expand_memory_search(
            query,
            input_data.top_k or config.top_k,
        )

        from nat_helpers.hindsight_client import client_from_env, memory_mode

        try:
            mode = memory_mode()
        except ValueError as exc:
            logger.error("Invalid memory authority configuration")
            return f"Error retrieving memory: {exc}"

        if mode == "disabled":
            return "Memories as a JSON: \n[]"
        try:
            memories = (
                await client_from_env().recall(
                    user_id=user_id,
                    query=search_query,
                    budget="mid" if top_k > 10 else "low",
                    max_tokens=min(4096, max(512, top_k * 160)),
                )
            )[:top_k]
        except Exception:
            logger.exception("Authoritative Hindsight recall failed")
            return "Error retrieving memory: durable memory is unavailable."

        memory_payload = [_memory_to_jsonable(memory) for memory in memories]
        return f"Memories as a JSON: \n{json.dumps(memory_payload)}"

    yield ToolDefinition.from_fn(
        _arun,
        description=config.description,
        input_schema=GetMemoryInput,
    )
