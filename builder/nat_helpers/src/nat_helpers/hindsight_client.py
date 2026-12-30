"""Identity-bound Hindsight client used by Daedalus memory surfaces.

The model and browser never receive or choose a Hindsight bank ID. Every call
derives the bank from the trusted authenticated user and applies the shared
service credential inside the backend process.
"""

from __future__ import annotations

import hashlib
import json
import os
import uuid
from functools import lru_cache
from typing import Any, Literal
from urllib.parse import quote

import httpx

MemoryMode = Literal["disabled", "hindsight"]

_BANK_NAMESPACE = uuid.UUID("21b4c9b7-39a3-4c5e-8e31-66e2223e5040")
_VALID_MODES: set[str] = {"disabled", "hindsight"}
_MAX_RETAIN_CHARS = 12_000
_DEFAULT_API_TIMEOUT_SECONDS = 60.0


class HindsightError(RuntimeError):
    """Credential-safe Hindsight client error."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def memory_mode() -> MemoryMode:
    """Return the configured Hindsight availability mode."""

    mode = (os.getenv("DAEDALUS_MEMORY_MODE") or "hindsight").strip().lower()
    if mode not in _VALID_MODES:
        raise ValueError("DAEDALUS_MEMORY_MODE must be disabled or hindsight")
    return mode  # type: ignore[return-value]


def derive_bank_id(user_id: str) -> str:
    """Derive a stable opaque bank ID from a trusted authenticated user ID."""

    normalized = (user_id or "").strip()
    if not normalized:
        raise ValueError("authenticated user identity is required")
    return f"du-{uuid.uuid5(_BANK_NAMESPACE, normalized)}"


def deterministic_document_id(
    *,
    user_id: str,
    source: str,
    request_id: str,
    content: str,
) -> str:
    """Build an idempotent, non-identifying Hindsight document ID."""

    digest = hashlib.sha256()
    for value in (derive_bank_id(user_id), source, request_id, content):
        digest.update(value.encode("utf-8"))
        digest.update(b"\0")
    return f"daedalus-{source}-{digest.hexdigest()}"


def deterministic_operation_id(document_id: str) -> str:
    return str(uuid.uuid5(_BANK_NAMESPACE, document_id))


def _metadata_strings(metadata: dict[str, Any] | None) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for key, value in (metadata or {}).items():
        key_text = str(key).strip()
        if not key_text:
            continue
        if isinstance(value, str):
            normalized[key_text] = value
        else:
            normalized[key_text] = json.dumps(
                value,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            )
    return normalized


def _without_bank_fields(value: Any) -> Any:
    """Remove storage-routing details before returning data to Daedalus callers."""

    if isinstance(value, list):
        return [_without_bank_fields(item) for item in value]
    if isinstance(value, dict):
        return {
            key: _without_bank_fields(item)
            for key, item in value.items()
            if key not in {"bank_id", "tenant_id"}
        }
    return value


class HindsightClient:
    """Small async REST client for the pinned Hindsight contract."""

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        timeout_seconds: float | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = (
            (
                base_url
                or os.getenv("HINDSIGHT_API_URL")
                or "http://hindsight-api.daedalus.svc.cluster.local:8888"
            )
            .strip()
            .rstrip("/")
        )
        self._api_key = (api_key or os.getenv("HINDSIGHT_API_KEY") or "").strip()
        self._timeout = timeout_seconds or float(
            os.getenv("HINDSIGHT_API_TIMEOUT_SECONDS")
            or str(_DEFAULT_API_TIMEOUT_SECONDS)
        )
        self._transport = transport
        # One pooled client per instance. Building an httpx.AsyncClient per
        # request means every memory call pays a fresh TCP (and TLS) handshake,
        # and a chat turn makes several of them before the first token.
        self._client: httpx.AsyncClient | None = None
        if not self._base_url.startswith(("http://", "https://")):
            raise ValueError("HINDSIGHT_API_URL must use http:// or https://")
        if not self._api_key:
            raise ValueError("HINDSIGHT_API_KEY is required")

    def _ensure_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                base_url=self._base_url,
                headers={
                    "Authorization": f"Bearer {self._api_key}",
                    "Accept": "application/json",
                },
                timeout=httpx.Timeout(self._timeout),
                follow_redirects=False,
                transport=self._transport,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    def _bank_path(self, user_id: str, suffix: str) -> str:
        bank_id = quote(derive_bank_id(user_id), safe="")
        return f"/v1/default/banks/{bank_id}/{suffix.lstrip('/')}"

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        headers = (
            {"Content-Type": "application/json"} if json_body is not None else None
        )
        try:
            response = await self._ensure_client().request(
                method,
                path,
                json=json_body,
                params=params,
                headers=headers,
                timeout=httpx.Timeout(timeout_seconds or self._timeout),
            )
        except httpx.RequestError as exc:
            # Includes protocol, proxy, and decoding failures, such as a pooled
            # keep-alive connection that the server closed.
            raise HindsightError("Hindsight is unavailable") from exc
        if response.status_code >= 400:
            raise HindsightError(
                f"Hindsight request failed with status {response.status_code}",
                status_code=response.status_code,
            )
        if response.status_code == 204 or not response.content:
            return {}
        try:
            parsed = response.json()
        except ValueError as exc:
            raise HindsightError("Hindsight returned an invalid response") from exc
        if not isinstance(parsed, dict):
            raise HindsightError("Hindsight returned an invalid response")
        return _without_bank_fields(parsed)

    async def health(self) -> dict[str, Any]:
        return await self._request("GET", "/health", timeout_seconds=3.0)

    async def retain(
        self,
        *,
        user_id: str,
        content: str,
        document_id: str,
        context: str,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        timestamp: str | None = None,
        asynchronous: bool,
    ) -> dict[str, Any]:
        clean_content = (content or "").strip()
        if not clean_content:
            raise ValueError("memory content is required")
        if len(clean_content) > _MAX_RETAIN_CHARS:
            raise ValueError(f"memory content exceeds {_MAX_RETAIN_CHARS} characters")
        item: dict[str, Any] = {
            "content": clean_content,
            "document_id": document_id,
            "context": context,
            "metadata": _metadata_strings(metadata),
            "tags": list(dict.fromkeys(tags or [])),
            "observation_scopes": "shared",
            "update_mode": "replace",
        }
        if timestamp:
            item["timestamp"] = timestamp
        body: dict[str, Any] = {"items": [item], "async": asynchronous}
        if asynchronous:
            body["operation_id"] = deterministic_operation_id(document_id)
        return await self._submit_retain(
            user_id=user_id,
            body=body,
            asynchronous=asynchronous,
        )

    async def retain_batch(
        self,
        *,
        user_id: str,
        items: list[dict[str, Any]],
        operation_id: str,
        asynchronous: bool = True,
    ) -> dict[str, Any]:
        """Retain one idempotent batch, optionally waiting for extraction."""

        if not items:
            raise ValueError("at least one memory item is required")
        normalized_items: list[dict[str, Any]] = []
        document_ids: set[str] = set()
        for raw_item in items:
            content = str(raw_item.get("content") or "").strip()
            if not content:
                raise ValueError("memory content is required")
            if len(content) > _MAX_RETAIN_CHARS:
                raise ValueError(
                    f"memory content exceeds {_MAX_RETAIN_CHARS} characters"
                )
            document_id = str(raw_item.get("document_id") or "").strip()
            if not document_id:
                raise ValueError("document ID is required")
            if document_id in document_ids:
                raise ValueError("batch memory document IDs must be unique")
            document_ids.add(document_id)

            item: dict[str, Any] = {
                "content": content,
                "document_id": document_id,
                "context": str(raw_item.get("context") or ""),
                "metadata": _metadata_strings(raw_item.get("metadata")),
                "tags": list(dict.fromkeys(raw_item.get("tags") or [])),
                "observation_scopes": "shared",
                "update_mode": "replace",
            }
            timestamp = raw_item.get("timestamp")
            if timestamp:
                item["timestamp"] = str(timestamp)
            normalized_items.append(item)

        return await self._submit_retain(
            user_id=user_id,
            body={
                "items": normalized_items,
                "async": asynchronous,
                "operation_id": operation_id,
            },
            asynchronous=asynchronous,
        )

    async def _submit_retain(
        self,
        *,
        user_id: str,
        body: dict[str, Any],
        asynchronous: bool,
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            self._bank_path(user_id, "memories"),
            json_body=body,
            timeout_seconds=15.0 if asynchronous else 120.0,
        )

    async def retain_explicit(
        self,
        *,
        user_id: str,
        content: str,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        request_id: str = "explicit",
    ) -> dict[str, Any]:
        normalized = _metadata_strings(metadata)
        if "preference_key" in normalized:
            # Distinguish equal text written for different scopes in one turn.
            request_id = "\0".join(
                (
                    request_id,
                    normalized["preference_key"],
                    normalized.get("preference_scope", "global"),
                    normalized.get("preference_action", "set"),
                    normalized.get("preference_expires", ""),
                )
            )
        document_id = deterministic_document_id(
            user_id=user_id,
            source="explicit",
            request_id=request_id,
            content=content,
        )
        return await self.retain(
            user_id=user_id,
            content=content,
            document_id=document_id,
            context="Daedalus verified explicit memory",
            tags=["source:explicit", *(tags or [])],
            metadata={"source": "explicit", **(metadata or {})},
            asynchronous=False,
        )

    async def recall(
        self,
        *,
        user_id: str,
        query: str,
        budget: Literal["low", "mid", "high"] = "low",
        max_tokens: int = 800,
        rerank_limit: int | None = None,
    ) -> list[dict[str, Any]]:
        clean_query = (query or "").strip()
        if not clean_query:
            return []
        response = await self._request(
            "POST",
            self._bank_path(user_id, "memories/recall"),
            json_body={
                "query": clean_query,
                "budget": budget,
                "max_tokens": max(128, min(max_tokens, 4096)),
                **({"rerank_limit": rerank_limit} if rerank_limit is not None else {}),
                "types": ["world", "experience", "observation"],
                "prefer_observations": True,
                "include": {"entities": None, "chunks": None, "source_facts": None},
                "trace": False,
            },
        )
        results = response.get("results", [])
        return [item for item in results if isinstance(item, dict)]

    async def reflect(
        self,
        *,
        user_id: str,
        query: str,
        max_tokens: int = 800,
    ) -> str:
        """Synthesize a bounded answer from one authenticated user's memory."""

        clean_query = (query or "").strip()
        if not clean_query:
            return ""
        response = await self._request(
            "POST",
            self._bank_path(user_id, "reflect"),
            json_body={
                "query": clean_query,
                "budget": "low",
                "max_tokens": max(128, min(max_tokens, 1200)),
                "include": {"facts": None, "tool_calls": None},
                "fact_types": ["world", "experience", "observation"],
            },
            timeout_seconds=30.0,
        )
        return str(response.get("text") or "").strip()

    async def get_bank_config(self, *, user_id: str) -> dict[str, Any]:
        return await self._request(
            "GET",
            self._bank_path(user_id, "config"),
        )

    async def update_bank_config(
        self,
        *,
        user_id: str,
        updates: dict[str, Any],
    ) -> dict[str, Any]:
        if not updates:
            return await self.get_bank_config(user_id=user_id)
        return await self._request(
            "PATCH",
            self._bank_path(user_id, "config"),
            json_body={"updates": updates},
        )

    async def knowledge_tree(self, *, user_id: str) -> list[dict[str, Any]]:
        response = await self._request(
            "GET",
            self._bank_path(user_id, "knowledge-base/tree"),
        )
        roots = response.get("roots", [])
        return [item for item in roots if isinstance(item, dict)]

    async def create_knowledge_page(
        self,
        *,
        user_id: str,
        name: str,
        source_query: str,
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            self._bank_path(user_id, "knowledge-base/pages"),
            json_body={"name": name, "source_query": source_query},
            timeout_seconds=30.0,
        )

    async def current_context(
        self, *, user_id: str, topic: str, scope: str, direct: bool
    ) -> dict[str, Any]:
        return await self._request(
            "GET",
            self._bank_path(user_id, "daedalus/context"),
            params={"topic": topic, "scope": scope, "direct": direct},
            timeout_seconds=0.1,
        )

    async def search_knowledge_pages(
        self,
        *,
        user_id: str,
        query: str,
        limit: int = 2,
    ) -> list[dict[str, Any]]:
        clean_query = (query or "").strip()
        if not clean_query:
            return []
        response = await self._request(
            "GET",
            self._bank_path(user_id, "knowledge-base/search"),
            params={"q": clean_query, "limit": max(1, min(limit, 10))},
        )
        results = response.get("results", [])
        return [item for item in results if isinstance(item, dict)]

    async def get_knowledge_page(
        self,
        *,
        user_id: str,
        page_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "GET",
            self._bank_path(
                user_id,
                f"knowledge-base/pages/{quote(page_id, safe='')}",
            ),
        )

    async def delete_knowledge_node(
        self,
        *,
        user_id: str,
        node_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "DELETE",
            self._bank_path(
                user_id,
                f"knowledge-base/nodes/{quote(node_id, safe='')}",
            ),
        )

    async def get_operation(
        self,
        *,
        user_id: str,
        operation_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "GET",
            self._bank_path(
                user_id,
                f"operations/{quote(operation_id, safe='')}",
            ),
        )

    async def retry_operation(
        self,
        *,
        user_id: str,
        operation_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            self._bank_path(
                user_id,
                f"operations/{quote(operation_id, safe='')}/retry",
            ),
            json_body={},
        )

    async def list_memories(
        self,
        *,
        user_id: str,
        query: str = "",
        memory_type: str = "",
        limit: int = 25,
        offset: int = 0,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "limit": max(1, min(limit, 100)),
            "offset": max(0, offset),
        }
        if query.strip():
            params["q"] = query.strip()
        if memory_type in {"world", "experience", "observation"}:
            params["type"] = memory_type
        return await self._request(
            "GET",
            self._bank_path(user_id, "memories/list"),
            params=params,
        )

    async def update_memory(
        self,
        *,
        user_id: str,
        memory_id: str,
        text: str,
    ) -> dict[str, Any]:
        clean_text = text.strip()
        if not clean_text:
            raise ValueError("memory text is required")
        return await self._request(
            "PATCH",
            self._bank_path(user_id, f"memories/{quote(memory_id, safe='')}"),
            json_body={"text": clean_text},
        )

    async def invalidate_memory(
        self,
        *,
        user_id: str,
        memory_id: str,
        reason: str,
    ) -> dict[str, Any]:
        return await self._request(
            "PATCH",
            self._bank_path(user_id, f"memories/{quote(memory_id, safe='')}"),
            json_body={
                "state": "invalidated",
                "reason": (reason or "user requested forget").strip()[:500],
            },
        )

    async def list_documents(
        self,
        *,
        user_id: str,
        query: str = "",
        limit: int = 25,
        offset: int = 0,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "limit": max(1, min(limit, 100)),
            "offset": max(0, offset),
        }
        if query.strip():
            params["q"] = query.strip()
        if tags:
            params["tags"] = tags
            params["tags_match"] = "all_strict"
        return await self._request(
            "GET",
            self._bank_path(user_id, "documents"),
            params=params,
        )

    async def get_document(
        self,
        *,
        user_id: str,
        document_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "GET",
            self._bank_path(user_id, f"documents/{quote(document_id, safe='')}"),
        )

    async def delete_document(
        self,
        *,
        user_id: str,
        document_id: str,
    ) -> dict[str, Any]:
        return await self._request(
            "DELETE",
            self._bank_path(user_id, f"documents/{quote(document_id, safe='')}"),
        )

    async def clear_memories(self, *, user_id: str) -> dict[str, Any]:
        return await self._request(
            "DELETE",
            self._bank_path(user_id, "memories"),
            timeout_seconds=60.0,
        )


@lru_cache(maxsize=1)
def _cached_client_from_env() -> HindsightClient:
    return HindsightClient()


def client_from_env() -> HindsightClient:
    """Return the shared client so its connection pool is actually reused.

    Every call site previously constructed a new client, which discarded the
    pool along with it. Configuration is read from the environment once at
    process start, so a single instance is correct.
    """
    return _cached_client_from_env()
