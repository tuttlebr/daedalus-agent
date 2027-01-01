"""Sandbox operations for separately enrolled destinations.

The authority binds each scope to a resource, operation and credential. Enroll
only an isolated OpenShell v1 service for the commands profile. The v2 profile
requires its own short-lived exploration grant for the owner and conversation.
Publication profiles use a trusted JSON adapter, distinct from either Sandbox
API. It must conditionally commit one checked file to the current Chat or saved
run, enforce private viewing and delete content with its parent. Report commits
also require a current attempt and validated report. Never point these routes at
a generic uploader.

Each scope pins owner, run and conversation or rule revision. The exact extra
fields are declared at each call to _scope. The scheduler supplies source grant
IDs, the attempt ID and successful receipts from its own journal. A collector
returns bytes to that scheduler for independent report validation. Only a
separate delivery grant can commit those bytes.
"""

import base64
import hashlib
import html
import re

from .contract import Denied, Request, encode, identifier, require

ROWS = {
    "sandbox.capabilities": "S1",
    "sandbox.check": "S1",
    "sandbox.status": "S1",
    "sandbox.execute": "S2",
    "sandbox.create": "S2",
    "sandbox.write": "S2",
    "sandbox.submit": "S2",
    "sandbox.publish": "S3",
    "sandbox.forbidden": "S4",
    "sandbox.render": "S5",
    "sandbox.writer": "S5",
    "sandbox.collect": "S5",
    "sandbox.deliver": "S5",
}
_PAGE = 4 * 1024 * 1024
_FILE = 6 * 1024 * 1024
_V2 = "compute-offline-v1"
_PROGRAMS = {
    "python3": ["python3", "-I", "main.py"],
    "check-rust": ["check-rust", "Cargo.toml"],
    "lint-rust": ["lint-rust", "Cargo.toml"],
}
_TERMINAL = ("SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT", "OUTPUT_LIMIT", "LOST")


def _fields(obj, *keys):
    require(type(obj) is dict and obj.keys() == set(keys))


def _scope(req, scope, profile, *keys):
    fixed = dict(owner=req.owner, run=req.run, profile=profile)
    if req.mode == "interactive":
        fixed.update(conversation=req.conversation)
    else:
        fixed.update(rule=req.rule, revision=req.revision)
    _fields(scope, *fixed, *keys)
    require(all(scope[key] == value for key, value in fixed.items()))


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _text(value, limit):
    require(isinstance(value, str) and value and "\0" not in value)
    try:
        require(len(value.encode()) <= limit)
    except UnicodeError as exc:
        raise Denied() from exc


def _number(value, limit):
    require(type(value) is int and 1 <= value <= limit)
    return value


def _path(value):
    _text(value, 512)
    require(
        all(
            re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._-]*", part)
            for part in value.split("/")
        )
    )
    return value


def _contents(obj, limit):
    size = _number(obj.get("size"), limit)
    text = obj.get("contentBase64")
    require(isinstance(text, str) and len(text) == 4 * ((size + 2) // 3))
    try:
        raw = base64.b64decode(text, validate=True)
    except ValueError as exc:
        raise Denied() from exc
    require(len(raw) == size and base64.b64encode(raw).decode() == text)
    return raw


def _exploration(req, scope, op):
    args = req.args
    if op == "status":
        _scope(req, scope, _V2, "runId")
        _fields(args, "runId")
        require(identifier(args["runId"]) == scope["runId"])
    elif op == "create":
        _scope(req, scope, _V2)
        _fields(args, "idempotencyKey")
    else:
        writing = op == "write"
        target = ("sessionId", "generation", "path")
        _scope(req, scope, _V2, *target, *(() if writing else ("max_seconds",)))
        _fields(
            args, *target, "idempotencyKey", "text" if writing else "timeoutSeconds"
        )
        require(identifier(args["sessionId"]) == scope["sessionId"])
        require(
            _number(args["generation"], 2**63 - 1)
            == _number(scope["generation"], 2**63 - 1)
        )
        require(_path(args["path"]) == scope["path"])
        if writing:
            _text(args["text"], _FILE)
        else:
            _number(args["timeoutSeconds"], _number(scope["max_seconds"], 1800))
    if op != "status":
        _text(identifier(args["idempotencyKey"]), 128)
    body = dict(operation=op, **args)
    if op == "submit":
        body["argv"] = ["python3", "-I", body.pop("path")]
    return "POST", "/v2/tool", body


def _command(req, scope, op):
    args = req.args
    if op == "capabilities":
        _scope(req, scope, "commands")
        _fields(args)
        return "GET", "/v1/capabilities", None
    if op == "check":
        _scope(req, scope, "commands")
        _fields(args, "source")
        _text(args["source"], _FILE)
        return (
            "POST",
            "/v1/execute",
            {
                "argv": ["check-python-format", "input.py"],
                "files": [{"path": "input.py", "content": args["source"]}],
                "timeoutSeconds": 10,
            },
        )
    _scope(req, scope, "commands", "program", "max_seconds")
    _fields(args, "program", "files", "timeoutSeconds")
    program = args["program"]
    require(
        isinstance(program, str)
        and program in _PROGRAMS
        and program == scope["program"]
    )
    _number(args["timeoutSeconds"], _number(scope["max_seconds"], 120))
    files = args["files"]
    require(type(files) is list and 1 <= len(files) <= 256)
    paths = set()
    for file in files:
        _fields(file, "path", "content")
        require(_path(file["path"]) not in paths)
        paths.add(file["path"])
        _text(file["content"], _FILE)
    require(_PROGRAMS[program][-1] in paths and len(encode(files)) <= _FILE)
    return (
        "POST",
        "/v1/execute",
        {
            "argv": list(_PROGRAMS[program]),
            "files": files,
            "timeoutSeconds": args["timeoutSeconds"],
        },
    )


def _report(req, scope, op):
    args = req.args
    custom = op != "render"
    keys = ["attempt", "renderer", "source_grants"]
    if custom:
        keys.extend(("writer_sha256", "max_seconds"))
        if op != "writer":
            keys.append("writer_receipt")
        if op == "deliver":
            keys.append("collector_receipt")
    if op in ("render", "deliver"):
        keys.append("validated_sha256")
    profile = "commands" if op in ("writer", "collect") else "report-publication-v1"
    if not custom and scope.get("profile") == "run-document":
        profile = "run-document"
    _scope(req, scope, profile, *keys)
    require(scope["renderer"] == ("custom-html-v1" if custom else "briefing-v1"))
    grants = scope["source_grants"]
    require(type(grants) is list and 1 <= len(grants) <= 128)
    require(len({identifier(g) for g in grants}) == len(grants))
    binding = dict(
        owner=req.owner,
        run=req.run,
        rule=req.rule,
        revision=req.revision,
        attempt=identifier(scope["attempt"]),
        renderer=scope["renderer"],
        source_grants=grants,
    )
    if custom:
        writer = scope["writer_sha256"]
        require(isinstance(writer, str) and re.fullmatch("[a-f0-9]{64}", writer))
        budget = _number(scope["max_seconds"], 120)
        workspace = _digest(encode([binding, writer, budget]))
        if op == "writer":
            _fields(args, "script", "timeoutSeconds")
            _text(args["script"], _FILE)
            require(_digest(args["script"].encode()) == writer)
            return (
                "POST",
                "/v1/execute",
                {
                    "argv": ["python3", "-I", "writer.py"],
                    "files": [{"path": "writer.py", "content": args["script"]}],
                    "timeoutSeconds": _number(args["timeoutSeconds"], budget),
                    "workspaceId": workspace,
                },
            )
        receipt = scope["writer_receipt"]
        _fields(receipt, "workspace", "requestId", "sha256")
        require(receipt["workspace"] == workspace)
        identifier(receipt["requestId"])
        digest = receipt["sha256"]
        require(isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest))
        if op == "collect":
            _fields(args)
            return (
                "POST",
                "/v1/execute",
                {
                    "argv": ["true"],
                    "workspaceId": workspace,
                    "timeoutSeconds": 10,
                    "collect": ["report.html"],
                },
            )
        collected = scope["collector_receipt"]
        _fields(collected, "workspace", "requestId", "sha256")
        require(identifier(collected["requestId"]) != receipt["requestId"])
        require(collected["workspace"] == workspace and collected["sha256"] == digest)
        _fields(args, "contentBase64", "size")
        page = _contents(args, _PAGE)
        require(_digest(page) == digest)
        binding.update(writer_receipt=receipt, collector_receipt=collected)
    else:
        _fields(args, "title", "text")
        _text(args["title"], 512)
        _text(args["text"], _PAGE)
        page = (
            '<!doctype html><html><head><meta charset="utf-8"><title>'
            + html.escape(args["title"])
            + "</title></head><body><pre>"
            + html.escape(args["text"])
            + "</pre></body></html>"
        ).encode()
    require(len(page) <= _PAGE and _digest(page) == scope["validated_sha256"])
    _document(page)
    return (
        "POST",
        "/v1/publications/report",
        {
            **binding,
            "sha256": scope["validated_sha256"],
            "size": len(page),
            "contentBase64": base64.b64encode(page).decode(),
            "visibility": "owner",
        },
    )


def _document(raw):
    # The sink must serve validated bytes in the authenticated isolated viewer.
    try:
        doc = raw.decode().strip().lower()
    except UnicodeError as exc:
        raise Denied() from exc
    require(
        "\0" not in doc
        and doc.startswith("<!doctype html>")
        and doc.endswith("</html>")
    )
    require(doc.count("<!doctype") == doc.count("</html>") == 1)


def _request(req, scope):
    req.check()
    row = ROWS.get(req.operation)
    require(row is not None and row != "S4")
    op = req.operation.removeprefix("sandbox.")
    if row == "S5":
        require(req.mode == "unattended")
        return _report(req, scope, op)
    if row != "S1":
        require(req.mode == "interactive")
    if op in ("capabilities", "check", "execute"):
        return _command(req, scope, op)
    if op in ("create", "write", "submit", "status"):
        return _exploration(req, scope, op)
    require(op == "publish")
    _scope(req, scope, "chat-publication-v1", "path", "size", "checked_sha256")
    _fields(req.args, "path", "size", "sha256", "contentBase64")
    require(_path(req.args["path"]) == scope["path"])
    raw = _contents(req.args, _FILE)
    require(len(raw) == _number(scope["size"], _FILE))
    require(_digest(raw) == req.args["sha256"] == scope["checked_sha256"])
    return (
        "POST",
        "/v1/publications/chat",
        dict(
            req.args,
            owner=req.owner,
            conversation=req.conversation,
            run=req.run,
            visibility="owner",
        ),
    )


def validate(req: Request, scope: dict) -> None:
    _request(req, scope)


def execute(req: Request, scope: dict, send) -> dict:
    method, path, body = _request(req, scope)
    if scope.get("profile") == "run-document":
        require(req.operation == "sandbox.render")
        # The trusted scheduler commits the exact reconstructed bytes with
        # the owning job. A local validation receipt never claims publication.
        return {"status": "validated", "sha256": body["sha256"], "size": body["size"]}
    result = send(method, path, body)
    require(type(result) is dict)
    if path == "/v1/capabilities":
        require(
            result.get("networkMode") == "isolated"
            and result.get("isolation") == "openshell"
        )
        commands = result.get("commands")
        require(type(commands) is list)
        return {
            "commands": [
                c for c in (*_PROGRAMS, "check-python-format", "true") if c in commands
            ]
        }
    if path == "/v2/tool":
        return _exploration_result(body, result)
    if path == "/v1/execute":
        return _command_result(req, body, result, scope)
    for key in ("owner", "run", "visibility", "sha256", "size"):
        require(result.get(key) == body[key])
    require(type(result["size"]) is int and result.get("status") == "published")
    for key in (
        ("conversation",)
        if req.operation == "sandbox.publish"
        else ("rule", "revision", "attempt")
    ):
        require(result.get(key) == body[key])
    return {"status": "published", "sha256": body["sha256"], "size": body["size"]}


def _exploration_result(body, result):
    op = body["operation"]
    ident = identifier(result.get("id"))
    require(result.get("profileRevision") == _V2)
    state = result.get("state")
    generation = _number(result.get("generation"), 2**63 - 1)
    if op in ("create", "write"):
        require(state == "READY" and generation == body.get("generation", 0) + 1)
        if op == "write":
            require(ident == body["sessionId"])
    elif op == "submit":
        require(
            result.get("sessionId") == body["sessionId"]
            and generation == body["generation"]
        )
        require(state == "QUEUED")
    else:
        require(ident == body["runId"])
        require(
            state
            in (
                "QUEUED",
                "STARTING",
                "RUNNING",
                "CANCELLING",
                "CLEANUP_PENDING",
                *_TERMINAL,
            )
        )
    return {
        "id": ident,
        "state": state,
        "generation": generation,
        "terminal": state in _TERMINAL,
    }


def _command_result(req, body, result, scope):
    ident = identifier(result.get("requestId"))
    code = result.get("exitCode")
    require(
        type(code) is int
        and type(result.get("timedOut")) is bool
        and type(result.get("truncated")) is bool
    )
    require(result.get("workspacePersisted") is ("workspaceId" in body))
    if "workspaceId" not in body:
        return {
            k: result[k] for k in ("requestId", "exitCode", "timedOut", "truncated")
        }
    require(code == 0 and not result["timedOut"] and not result["truncated"])
    require(result.get("missingFiles") == [])
    receipt = {"requestId": ident, "workspace": body["workspaceId"]}
    if req.operation == "sandbox.writer":
        require(result.get("files") == [])
        output = result.get("stdout")
        require(isinstance(output, str) and re.fullmatch("[a-f0-9]{64}\\n?", output))
        return dict(receipt, sha256=output.strip())
    files = result.get("files")
    require(type(files) is list and len(files) == 1 and type(files[0]) is dict)
    file = files[0]
    require(file.get("path") == "report.html" and file.get("truncated") is False)
    page = _contents(file, _PAGE)
    digest = _digest(page)
    require(digest == scope["writer_receipt"]["sha256"])
    _document(page)
    return {
        "receipt": dict(receipt, sha256=digest),
        "size": len(page),
        "contentBase64": file["contentBase64"],
    }
