"""Scoped Context and Hindsight requests for the independent dispatch adapter.

The authority selects a fresh scope for (owner, resource, operation) at each
check. Every scope names the owner. C1 names a curated collection. C2 and C3
name an upload collection base and the conversation whose owner selected the
documents. C2 supplies document_ids. C3 supplies uploads (ID to SHA-256) and
retention_days. The private physical collection is derived here.

Only point Context at a trusted receiver implementing the two v1 contracts
below. It must enforce the owner and document predicate *before* candidate
selection and reranking, and verify upload ownership and bytes at ingestion.
Direct database endpoints cannot implement this contract.

Hindsight scopes attest enabled and bank_exists. Use only an existing bank
with no implicit creation. H4 and H5 additionally bind source, rule, revision
and retention_days to the current consent. Only authenticated chat finalizers
and automation workers may attest completed, nonprivate, eligible content.
The lifecycle controller must enforce expiry, revoke queued access on changes,
and reconcile asynchronous receipts. Metadata alone does not expire a fact.
"""

import hashlib
import json
import re
import time
import uuid
from datetime import UTC, datetime

from .contract import Denied, Request, identifier, require

ROWS = {
    "context.search_curated": "C1",
    "context.search_private": "C2",
    "context.ingest_upload": "C3",
    "context.drop_collection": "C4",
    "hindsight.recall": "H1",
    "hindsight.retain_fact": "H2",
    "hindsight.erase_bank": "H3",
    "hindsight.retain_turn": "H4",
    "hindsight.retain_observation": "H5",
}

# Keep these in sync with the Agent's collections.rs and hindsight_client.py.
_CURATED = ("kubernetes", "mentalhealth", "nvidia", "semianalysis", "vetpartner")
_NAMESPACE = uuid.UUID("21b4c9b7-39a3-4c5e-8e31-66e2223e5040")
_TURN = "daedalus.completed-turn.v1"
_LIMIT = 5

# Reject common credential and internal context markers even after upstream
# sanitization. The caller must exclude sensitive sources before submission.
_SENSITIVE = re.compile(
    r"\[(?:identity|memory_context|source_policy)\]|\b(?:data:\S|rediss?://)"
    r"|://[^\s/:]+:[^\s/]+@|-----BEGIN [^\n]*PRIVATE KEY"
    r"|\b(?:[a-z0-9]+[_-])*(?:authorization|password|passwd|secret|token|api[_ -]?key)['\"]?\s*[:=]"
    r"|\bbearer\s+\S|\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-z\d_-]{12,}"
    r"|\beyJ[\w-]+\.[\w-]+\.[\w-]+",
    re.IGNORECASE,
)


def _text(value, limit):
    require(isinstance(value, str) and 0 < len(value) <= limit and value.strip())
    require(not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", value))
    require(not _SENSITIVE.search(value))
    return value


def _retention(days):
    require(type(days) is int and 1 <= days <= 3650)
    return days


def _private_collection(owner, base):
    require(isinstance(base, str) and re.fullmatch(r"[a-z][a-z0-9_]{0,63}", base))
    require(base not in _CURATED and not base.endswith("_") and "__" not in base)
    name = re.sub("[^a-zA-Z0-9]+", "_", owner).strip("_").lower()
    if name[0].isdigit():
        name = "u_" + name
    return f"{base}_{name[:24]}_{hashlib.sha256(owner.encode()).hexdigest()}"


def _context(req, scope, row):
    args = req.args
    base = scope.get("collection")
    if row != "C3":
        require(args.keys() == {"query"})
        body = {"query": _text(args["query"], 2048), "limit": _LIMIT}
    if row == "C1":
        require(scope.keys() == {"owner", "collection"} and base in _CURATED)
        return "/v1/context/search", {**body, "collection": base}

    require(req.mode == "interactive" and scope.get("conversation") == req.conversation)
    collection = _private_collection(req.owner, base)
    private = {"owner": req.owner, "collection": collection}
    if row == "C2":
        require(scope.keys() == {"owner", "collection", "conversation", "document_ids"})
        documents = scope["document_ids"]
        require(type(documents) is list and 1 <= len(documents) <= 100)
        selected = [identifier(doc) for doc in documents]
        require(len(set(selected)) == len(selected))
        return "/v1/context/search", {**body, **private, "document_ids": selected}

    require(
        scope.keys()
        == {"owner", "collection", "conversation", "uploads", "retention_days"}
    )
    require(args.keys() == {"upload_id", "sha256", "collection", "retention_days"})
    upload = identifier(args["upload_id"])
    digest = args["sha256"]
    require(isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest))
    require(type(scope["uploads"]) is dict and scope["uploads"].get(upload) == digest)
    require(args["collection"] == base)
    days = _retention(scope["retention_days"])
    require(_retention(args["retention_days"]) == days)
    return "/v1/context/ingest", {
        **private,
        "upload_id": upload,
        "sha256": digest,
        "retention_days": days,
    }


def _turn(args):
    user = _text(args["user_content"], 5500)
    assistant = args["assistant_content"]
    messages = [{"role": "user", "content": user}]
    if assistant != "":
        messages.append({"role": "assistant", "content": _text(assistant, 5500)})
    content = json.dumps(
        {"schema": _TURN, "status": "completed", "messages": messages},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    require(len(content) <= 12000)
    return content


def _background(req, scope, row):
    args = req.args
    require(req.mode == "unattended")
    require(scope["rule"] == req.rule and scope["revision"] == req.revision)
    require(scope["source"] == ("chat" if row == "H4" else "automation"))
    eligible = {"status", "private", "excluded"}
    require(args.get("status") == "completed")
    require(args.get("private") is False and args.get("excluded") is False)
    metadata = {
        "retention_days": str(_retention(scope["retention_days"])),
        "rule": req.rule,
        "revision": req.revision,
    }
    if row == "H5":
        require(args.keys() == eligible | {"observation"})
        metadata.update(source="automation", run_id=req.run)
        return "automation", req.run, _text(args["observation"], 1000), metadata

    require(
        args.keys()
        == eligible
        | {
            "turn_id",
            "finalized_at_ms",
            "conversation_id",
            "assistant_message_id",
            "user_content",
            "assistant_content",
        }
    )
    # The authority also compares this immutable journal time with the
    # active grant's inception both on proposal and at dispatch.
    finalized = args["finalized_at_ms"]
    require(type(finalized) is int and 0 < finalized <= time.time_ns() // 1_000_000)
    metadata.update(
        source="interactive-turn",
        schema=_TURN,
        status="completed",
        request_id=identifier(args["turn_id"]),
        conversation_id=identifier(args["conversation_id"]),
        assistant_message_id=identifier(args["assistant_message_id"]),
    )
    return "turn", args["turn_id"], _turn(args), metadata


def _bank(owner):
    return f"du-{uuid.uuid5(_NAMESPACE, owner)}"


def _memory(req, scope, row):
    fields = {"owner", "enabled", "bank_exists"}
    if row in ("H4", "H5"):
        fields.update(("source", "rule", "revision", "retention_days"))
    require(scope.keys() == fields)
    require(scope["enabled"] is True and scope["bank_exists"] is True)
    bank = _bank(req.owner)
    path = f"/v1/default/banks/{bank}/memories"
    if row == "H1":
        require(req.args.keys() == {"query"})
        return path + "/recall", {
            "query": _text(req.args["query"], 2048),
            "budget": "low",
            "max_tokens": 800,
            "types": ["world", "experience", "observation"],
            "prefer_observations": True,
            "include": {"entities": None, "chunks": None, "source_facts": None},
            "trace": False,
        }

    if row == "H2":
        require(req.mode == "interactive" and req.args.keys() == {"fact"})
        source, key = "explicit", req.run
        content, metadata = _text(req.args["fact"], 1000), {"source": source}
    else:
        source, key, content, metadata = _background(req, scope, row)
    # Preserve the Agent's deterministic document and asynchronous receipt IDs.
    raw = "\0".join((bank, source, key, content, "")).encode()
    document = f"daedalus-{source}-{hashlib.sha256(raw).hexdigest()}"
    item = {
        "content": content,
        "document_id": document,
        "context": {
            "H2": "Daedalus verified explicit memory",
            "H4": "Daedalus completed interactive turn",
            "H5": "Daedalus completed automation observation",
        }[row],
        "metadata": metadata,
        "tags": [f"source:{metadata['source']}"],
        "update_mode": "replace",
        "observation_scopes": "shared",
    }
    body = {"items": [item], "async": row == "H4"}
    if body["async"]:
        item["timestamp"] = datetime.fromtimestamp(
            req.args["finalized_at_ms"] / 1000, UTC
        ).isoformat(timespec="milliseconds")
        body["operation_id"] = str(uuid.uuid5(_NAMESPACE, document))
    return path, body


def _plan(req, scope):
    req.check()
    require(type(scope) is dict and scope.get("owner") == req.owner)
    row = ROWS.get(req.operation)
    require(row is not None and row not in ("C4", "H3"))
    if row.startswith("C"):
        return _context(req, scope, row)
    return _memory(req, scope, row)


def validate(req: Request, scope: dict) -> None:
    _plan(req, scope)


def _result(req, body, reply):
    row = ROWS[req.operation]
    require(
        type(reply) is dict
        and "error" not in reply
        and reply.get("success", True) is True
    )
    if row.startswith("H"):
        bank = _bank(req.owner)
        require(reply.get("bank_id", bank) == bank)
    if row in ("C1", "C2", "H1"):
        values = reply.get("results")
        require(type(values) is list)
        results = []
        for item in values[:_LIMIT]:
            require(type(item) is dict)
            if row == "H1":
                require(item.get("bank_id", bank) == bank)
            if row == "C2":
                require(item.get("owner") == body["owner"])
                require(item.get("document_id") in body["document_ids"])
            results.append({"text": _text(item.get("text"), 4096)})
        return {"results": results}
    if row == "C3":
        require(reply.get("status") == "accepted")
        require(type(reply.get("retention_days")) is int)
        require(all(reply.get(k) == v for k, v in body.items()))
        return {
            "status": "accepted",
            "operation_id": identifier(reply.get("operation_id")),
        }
    if row == "H4":
        require(reply.get("status", "pending") in ("accepted", "pending", "completed"))
        require(reply.get("operation_id") == body["operation_id"])
        return {"status": "accepted", "operation_id": body["operation_id"]}
    require(
        reply.get("success") is True and reply.get("status", "completed") == "completed"
    )
    return {"status": "completed"}


def execute(req: Request, scope: dict, send) -> dict:
    path, body = _plan(req, scope)
    reply = send("POST", path, body)
    try:
        return _result(req, body, reply)
    except Denied:
        # After dispatch a malformed receipt cannot establish a failed write.
        raise ValueError("Unconfirmed connector response") from None
