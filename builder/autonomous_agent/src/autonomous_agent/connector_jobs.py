"""Execute one operator-reviewed plan instead of asking a model to pick a tool.

DAEDALUS_JOB_AUTHORITY_DIR contains authority.sock, <key>.json and one
<key>.<role>.token per approved caller. key is the SHA-256 hex digest of
compact UTF-8 JSON [owner, rule]. Automation uses its saved rule ID and
cluster maintenance uses the fixed rule cluster@maintenance. Revision is
the charter digest of the saved settings. Plans contain owner, rule, revision, kind,
operation, resource and args. A repair also requires limits with cluster
and namespace. An automation may name memory_resource for one separately
granted observation of the verified result. All paths and roles are fixed.
"""

import contextlib
import hashlib
import html
import json
import os
import re
import select
import socket
import stat
import time
from pathlib import Path

from .charter import (
    ActionOutcome,
    CharterConfig,
    CharterOutput,
    Evidence,
    revision,
    task_enabled,
    task_settings,
)
from .store import now_ms

# Exact saved tool required for each operation, followed by its argument names.
_OPERATIONS = {
    "github.read_commit": ("github_mcp_server__get_commit", {"base"}),
    "kubernetes.status": ("k8s_mcp_server__getResource", set()),
    "sandbox.capabilities": ("llm_sandbox_tool", set()),
    "context.search_curated": ("domain_retriever_tool", {"query"}),
    "hindsight.recall": ("get_memory", {"query"}),
    "sandbox.render": ("briefing_renderer_tool", {"title", "text"}),
}
_LIMIT = 12 * 1024 * 1024


class Blocked(Exception):
    """An invalid plan or missing authority never falls through to the backend."""


def _check(ok):
    if not ok:
        raise Blocked


def _unique(pairs):
    result = dict(pairs)
    _check(len(result) == len(pairs))
    return result


def _private(path):
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as f:
        info = os.fstat(f.fileno())
        _check(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077)
        _check(info.st_uid in (0, os.geteuid()) and info.st_nlink == 1)
        raw = f.read(_LIMIT + 1)
        _check(0 < len(raw) <= _LIMIT)
        return raw


def _identifier(value):
    _check(
        type(value) is str
        and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,191}", value)
    )
    return value


def _key(owner, rule):
    raw = json.dumps([owner, rule], separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _plan(root, owner, task, config):
    _check(root.is_absolute() and root.resolve(strict=True) == root)
    info = root.stat()
    _check(
        info.st_uid in (0, os.geteuid())
        and stat.S_ISDIR(info.st_mode)
        and not info.st_mode & 0o022
    )
    kind = task["kind"]
    _check(kind in ("automation", "cluster_maintenance"))
    settings = task_settings(config, kind, task["payload"])
    _check(settings and task_enabled(config, kind, task["payload"], now_ms()))
    cluster = kind == "cluster_maintenance"
    # Each cycle has a new action ID. Reserve a rule outside the automation
    # ID alphabet so one saved repair grant can cover successive cycles.
    rule = "cluster@maintenance" if cluster else _identifier(settings.id)
    key = _key(owner, rule)
    plan = json.loads(_private(root / (key + ".json")), object_pairs_hook=_unique)
    identity = dict(
        owner=owner, kind=kind, rule=rule, revision=revision(settings.model_dump())
    )
    _check(all(plan[k] == v for k, v in identity.items()))
    fields = set(identity) | {"operation", "resource", "args"}
    op, args = plan["operation"], plan["args"]
    _identifier(plan["resource"])
    if cluster:
        fields.add("limits")
        _check(op == "kubernetes.repair")
        limits = plan["limits"]
        _check(limits.keys() == {"cluster", "namespace"})
        _check(_identifier(limits["cluster"]) in settings.contexts)
        _check(_identifier(limits["namespace"]) not in settings.excludedNamespaces)
        keys = {"policy"}
    else:
        tool, keys = _OPERATIONS[op]
        _check(tool in settings.allowedTools)
        if "memory_resource" in plan:
            fields.add("memory_resource")
            _check("add_memory" in settings.allowedTools)
            _identifier(plan["memory_resource"])
    _check(plan.keys() == fields and args.keys() == keys)
    _check(all(isinstance(x, str) and x.strip() for x in args.values()))
    return key, plan


def _rpc(root, envelope, action, params, deadline, limits=None, watch=None):
    path = root / "authority.sock"
    _check(stat.S_ISSOCK(path.lstat().st_mode))
    frame = dict(envelope, action=action, params=params)
    if limits is not None:
        frame["limits"] = limits
    packet = (
        json.dumps(frame, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    )
    remaining = deadline - time.monotonic()
    _check(len(packet) <= _LIMIT and remaining > 0)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(min(180, remaining))
        conn.connect(str(path))
        conn.sendall(packet)
        while watch and not select.select([conn], [], [], 0.5)[0]:
            watch()
        with conn.makefile("rb") as reader:
            raw = reader.readline(_LIMIT + 1)
    if not raw:
        raise ConnectionError
    _check(raw.endswith(b"\n") and len(raw) <= _LIMIT)
    reply = json.loads(raw, object_pairs_hook=_unique)
    _check(reply.get("ok") is True)
    return reply["value"]


def _report(args, result):
    # Match the fixed text renderer and the saved-run viewer's fenced format.
    page = (
        '<!doctype html><html><head><meta charset="utf-8"><title>'
        + html.escape(args["title"])
        + "</title></head><body><pre>"
        + html.escape(args["text"])
        + "</pre></body></html>"
    ).encode()
    _check(
        result["status"] in ("published", "validated")
        and type(result["size"]) is int
        and result["size"] == len(page)
        and result["sha256"] == hashlib.sha256(page).hexdigest()
    )
    if result["status"] == "published":
        return "The scheduled HTML report was published.", None
    document = "```html\n" + page.decode() + "\n```"
    _check(len(document.encode()) <= 4 * 1024 * 1024 and document.count("```") == 2)
    return "The scheduled HTML report passed validation.", document


def _summary(op, args, result):
    """Bounded observations. Never copy provider free text into evidence or memory."""
    if op == "kubernetes.repair":
        _check(result["health"] == "available" and result["observed"] is True)
        if result.get("action") == "none":
            _check(result.keys() == {"health", "observed", "action"})
            return (
                "The deployment and service have ready endpoints. No repair was needed."
            )
        return "The saved repair completed. The deployment and service have ready endpoints."
    if op == "kubernetes.status":
        ready, desired = result["ready"], result["replicas"]
        _check(
            type(ready) is int and type(desired) is int and result["observed"] is True
        )
        return f"The deployment has {ready} ready replicas out of {desired} requested."
    if op == "github.read_commit":
        _check(result["oid"] == args["base"])
        return "The selected GitHub commit was verified."
    if op == "sandbox.capabilities":
        _check(type(result["commands"]) is list)
        return (
            f"The offline sandbox reported {len(result['commands'])} allowed commands."
        )
    _check(type(result["results"]) is list)
    return f"The scheduled search returned {len(result['results'])} matches."


def run_plan(directory, owner, task_id, claim, store, stopped, diagnostics):
    """Recheck charter, lease, plan and deadline before every effect."""
    attempted = False
    evidence = []
    observed = {}
    document = None
    task, run = claim["task"], claim["run"]

    try:
        config = CharterConfig.model_validate(claim["config"])
        _check(
            _identifier(task["id"]) == task_id == run["actionId"]
            and task["runId"] == run["id"]
        )
        _check(
            task["kind"] == run["kind"] and task["status"] == run["status"] == "running"
        )
        _identifier(run["id"])
        _identifier(owner)
        root = Path(directory)
        deadline = (
            time.monotonic()
            + config.maxRunSeconds
            - max(0, now_ms() - run["startedAt"]) / 1000
        )
        key, plan = _plan(root, owner, task, config)

        def current():
            _check(not stopped() and time.monotonic() < deadline)
            _check(
                store.owns_lease(owner) and not store.cancel_requested(owner, run["id"])
            )
            latest = store.get_config(owner)
            _check(_plan(root, owner, task, latest) == (key, plan))

        def invoke(operation, resource, args, role):
            nonlocal attempted
            current()
            token_path = root / f"{key}.{role}.token"
            token = _private(token_path).decode().strip()
            _check(43 <= len(token) <= 128)
            frame = dict(
                token=token, owner=owner, rule=plan["rule"], revision=plan["revision"]
            )
            proposal = dict(
                operation=operation,
                resource=resource,
                args=args,
                run=run["id"],
                conversation="",
            )
            proposed = _rpc(
                root, frame, "propose", proposal, deadline, plan.get("limits")
            )
            _check(proposed["state"] == "ready")
            ticket = {"ticket": proposed["ticket"]}

            def guard():
                try:
                    current()
                    _check(_private(token_path).decode().strip() == token)
                except Exception as exc:
                    # Revoke any queued or in-flight intent when its charter changes.
                    with contextlib.suppress(Exception):
                        _rpc(root, frame, "cancel", ticket, time.monotonic() + 2)
                    raise Blocked from exc

            guard()
            attempted |= operation in (
                "kubernetes.repair",
                "sandbox.render",
                "hindsight.retain_observation",
            )
            try:
                receipt = _rpc(root, frame, "dispatch", ticket, deadline, watch=guard)
            except (OSError, json.JSONDecodeError):
                # A lost reply permits one status read, never another dispatch.
                receipt = _rpc(root, frame, "receipt", ticket, deadline)
            _check(receipt["state"] == "completed" and type(receipt["result"]) is dict)
            current()
            return receipt["result"]

        op = plan["operation"]
        role = {"kubernetes.repair": "repair", "sandbox.render": "report"}.get(
            op, "scheduler"
        )
        result = invoke(op, plan["resource"], plan["args"], role)
        if op == "sandbox.render":
            summary, document = _report(plan["args"], result)
        else:
            summary = _summary(op, plan["args"], result)
        if op == "kubernetes.repair" and result.get("action") == "none":
            attempted = False
        elif op == "kubernetes.repair":
            rollback = result["rollback_mcpu"]
            _check(type(rollback) is int and 10 <= rollback <= 4000)
            observed = {
                "backup_version": _identifier(result["backup_version"]),
                "rollback_mcpu": rollback,
            }
        evidence.append(Evidence(description=summary, reference=run["id"]))
        if "memory_resource" in plan:
            observation = dict(
                status="completed", private=False, excluded=False, observation=summary
            )
            saved = invoke(
                "hindsight.retain_observation",
                plan["memory_resource"],
                observation,
                "scheduler",
            )
            _check(saved["status"] == "completed")
            evidence.append(
                Evidence(description="The scheduled observation was saved.")
            )
        current()
        state = "completed"
    except Exception:
        # Plan fields, operator paths, token contents and remote diagnostics are private.
        state = "uncertain" if attempted else "failed"
        summary = (
            "This job stopped without a confirmed result. Check the affected service before running it again."
            if attempted
            else "This job could not use its saved connection plan. Check the schedule and access settings before running it again."
        )

    output = CharterOutput(
        outcome=ActionOutcome(
            status=state,
            summary=summary,
            evidence=evidence,
            mutationAttempted=attempted,
            observedState=observed,
        )
    )
    if state == "completed" and document is not None:
        diagnostics.document = document
    return output
