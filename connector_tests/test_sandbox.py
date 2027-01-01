"""Offline contract fixtures for the Sandbox permission adapter."""

import base64
import hashlib
import unittest
from dataclasses import replace
from unittest.mock import Mock

from connectors import sandbox
from connectors.contract import Denied, Request

PAGE = b"<!doctype html><html><body>Weather</body></html>"
BRIEFING = (
    b'<!doctype html><html><head><meta charset="utf-8"><title>Daily</title></head>'
    b"<body><pre>&lt;script&gt;</pre></body></html>"
)
SCRIPT = """import hashlib
from pathlib import Path
page = b'<!doctype html><html><body>Weather</body></html>'
Path("report.html").write_bytes(page)
print(hashlib.sha256(page).hexdigest())
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


def content(raw):
    return {"contentBase64": base64.b64encode(raw).decode(), "size": len(raw)}


def scope(profile="commands", **extra):
    return dict(
        owner="alice", run="run-1", conversation="chat-1", profile=profile, **extra
    )


def report(profile="commands", **extra):
    return dict(
        owner="alice",
        run="run-1",
        rule="rule-1",
        revision="v1",
        profile=profile,
        source_grants=["weather"],
        attempt="attempt-1",
        **extra,
    )


def examples():
    yield "S1", "sandbox.capabilities", {}, scope()
    yield (
        "S2",
        "sandbox.execute",
        {
            "program": "python3",
            "timeoutSeconds": 5,
            "files": [{"path": "main.py", "content": "print(2 + 2)"}],
        },
        scope(program="python3", max_seconds=5),
    )
    file = b"sandbox result"
    yield (
        "S3",
        "sandbox.publish",
        {
            "path": "out/result.txt",
            **content(file),
            "sha256": digest(file),
        },
        scope(
            "chat-publication-v1",
            path="out/result.txt",
            size=len(file),
            checked_sha256=digest(file),
        ),
    )
    yield (
        "S5",
        "sandbox.render",
        {"title": "Daily", "text": "<script>"},
        report(
            "report-publication-v1",
            renderer="briefing-v1",
            validated_sha256=digest(BRIEFING),
        ),
    )


def request(op, args, automated=False):
    if automated:
        return Request(
            "alice", "run-1", "", "rule-1", "v1", "unattended", op, "target", args
        )
    return Request(
        "alice", "run-1", "chat-1", "", "", "interactive", op, "target", args
    )


def response(**extra):
    return {
        "requestId": "run-command",
        "exitCode": 0,
        "timedOut": False,
        "truncated": False,
        "workspacePersisted": False,
        "files": [],
        "missingFiles": [],
        **extra,
    }


def published(method, path, body):
    return dict(body, status="published", debug="private")


class SandboxTests(unittest.TestCase):
    def blocked(self, req, binding):
        send = Mock()
        with self.assertRaises(Denied):
            sandbox.execute(req, binding, send)
        send.assert_not_called()

    def test_scopes_and_closed_schemas(self):
        for row, op, args, binding in examples():
            with self.subTest(op=op):
                self.assertEqual(sandbox.ROWS[op], row)
                req = request(op, args, row == "S5")
                sandbox.validate(req, binding)
                for field in ("owner", "run", "conversation", "rule", "revision"):
                    self.blocked(replace(req, **{field: "other"}), binding)
                self.blocked(req, dict(binding, extra="unused"))
                self.blocked(req, dict(binding, profile="external"))
                for key in (
                    "network",
                    "mounts",
                    "workspaceId",
                    "owner",
                    "public",
                    "token",
                    "url",
                ):
                    self.blocked(replace(req, args=dict(args, **{key: True})), binding)
        for op in (
            "sandbox.forbidden",
            "sandbox.browse",
            "sandbox.run",
            "sandbox.shell",
        ):
            self.blocked(request(op, {}), scope())

    def test_capabilities_and_static_check(self):
        send = Mock(
            return_value={
                "isolation": "openshell",
                "networkMode": "isolated",
                "commands": ["true", "bash", "python3"],
                "debug": "private",
            }
        )
        req = request("sandbox.capabilities", {})
        self.assertEqual(
            sandbox.execute(req, scope(), send), {"commands": ["python3", "true"]}
        )
        send.assert_called_once_with("GET", "/v1/capabilities", None)
        send.return_value["networkMode"] = "host"
        with self.assertRaises(Denied):
            sandbox.execute(req, scope(), send)
        req = request("sandbox.check", {"source": "raise RuntimeError()"})
        send = Mock(return_value=response(exitCode=1, stderr="untrusted"))
        result = sandbox.execute(req, scope(), send)
        self.assertEqual(result["exitCode"], 1)
        self.assertNotIn("stderr", result)
        send.assert_called_once_with(
            "POST",
            "/v1/execute",
            {
                "argv": ["check-python-format", "input.py"],
                "timeoutSeconds": 10,
                "files": [{"path": "input.py", "content": "raise RuntimeError()"}],
            },
        )
        for name in ("check-rust", "lint-rust", "python3"):
            self.blocked(
                replace(req, args={"program": name, "source": "build.rs"}), scope()
            )

    def test_offline_execution(self):
        _, op, args, binding = list(examples())[1]
        for program in ("python3", "check-rust", "lint-rust"):
            args = dict(
                args,
                program=program,
                files=[
                    {
                        "path": "main.py" if program == "python3" else "Cargo.toml",
                        "content": "fixture",
                    }
                ],
            )
            binding = dict(binding, program=program)
            req = request(op, args)
            send = Mock(return_value=response())
            sandbox.execute(req, binding, send)
            body = send.call_args.args[2]
            self.assertEqual(body["argv"][0], program)
            self.assertNotIn("workspaceId", body)
            self.blocked(request(op, args, True), binding)
            for change in (
                {"program": "curl"},
                {"timeoutSeconds": True},
                {"timeoutSeconds": 6},
                {"files": args["files"] * 2},
                {"files": [dict(args["files"][0], append=True)]},
            ):
                self.blocked(replace(req, args=dict(args, **change)), binding)
            for path in ("/other", "../x", "a//b", "a\\x", "a/%2e%2e", "-c"):
                self.blocked(
                    replace(
                        req,
                        args=dict(
                            args, files=args["files"] + [{"path": path, "content": "x"}]
                        ),
                    ),
                    binding,
                )

    def test_v2_separate_mutations_and_status(self):
        profile = "compute-offline-v1"
        key = {"idempotencyKey": "key"}
        target = {"sessionId": "session-1", "path": "run.py", "generation": 1}
        ready = {
            "id": "session-1",
            "state": "READY",
            "generation": 1,
            "profileRevision": profile,
        }
        queued = dict(
            ready, id="job-1", state="QUEUED", sessionId="session-1", generation=2
        )
        for name, args, extra, result in (
            ("create", key, {}, ready),
            (
                "write",
                dict(target, **key, text="pass"),
                target,
                dict(ready, generation=2),
            ),
            (
                "submit",
                dict(target, **key, generation=2, timeoutSeconds=9),
                dict(target, generation=2, max_seconds=9),
                queued,
            ),
            (
                "status",
                {"runId": "job-1"},
                {"runId": "job-1"},
                dict(queued, state="CLEANUP_PENDING"),
            ),
        ):
            with self.subTest(name=name):
                req = request("sandbox." + name, args)
                binding = scope(profile, **extra)
                send = Mock(return_value=result)
                receipt = sandbox.execute(req, binding, send)
                self.assertFalse(receipt["terminal"])
                method, path, body = send.call_args.args
                self.assertEqual(
                    (method, path, body["operation"]), ("POST", "/v2/tool", name)
                )
                self.assertNotIn("profile", body)
                if name == "status":
                    self.blocked(replace(req, args={"runId": "other"}), binding)
                    send.return_value = dict(
                        result, state="SUCCEEDED", stdout="untrusted"
                    )
                    done = sandbox.execute(req, binding, send)
                    self.assertTrue(done["terminal"])
                    self.assertNotIn("stdout", done)
                else:
                    self.assertEqual(body["idempotencyKey"], "key")
                    self.blocked(
                        replace(req, args=dict(args, idempotencyKey="")), binding
                    )
                if name == "submit":
                    self.assertNotIn("path", body)
                    self.assertEqual(body["argv"], ["python3", "-I", "run.py"])
                    self.blocked(replace(req, args=dict(args, argv=["bash"])), binding)
                if name in ("write", "submit"):
                    for change in (
                        {"sessionId": "other"},
                        {"generation": True},
                        {"generation": 5},
                        {"path": "other.py"},
                    ):
                        self.blocked(replace(req, args=dict(args, **change)), binding)
                self.blocked(req, dict(binding, profile="commands"))
                send.return_value = dict(result, profileRevision="other")
                with self.assertRaises(Denied):
                    sandbox.execute(req, binding, send)

    def test_checked_chat_file(self):
        _, op, args, binding = list(examples())[2]
        req = request(op, args)
        send = Mock(side_effect=published)
        result = sandbox.execute(req, binding, send)
        body = send.call_args.args[2]
        self.assertEqual(send.call_args.args[:2], ("POST", "/v1/publications/chat"))
        self.assertEqual(
            (body["owner"], body["conversation"], body["visibility"]),
            ("alice", "chat-1", "owner"),
        )
        self.assertEqual(
            result,
            {"status": "published", "sha256": args["sha256"], "size": args["size"]},
        )
        for change in (
            {"path": "other"},
            {"size": True},
            {"sha256": digest(b"wrong")},
            {"contentBase64": "bad!"},
            content(b"sandbox change"),
        ):
            self.blocked(replace(req, args=dict(args, **change)), binding)
        self.blocked(req, dict(binding, checked_sha256=digest(b"other")))
        with self.assertRaises(Denied):
            sandbox.execute(
                req,
                binding,
                Mock(
                    return_value=dict(body, status="published", conversation="chat-2")
                ),
            )

    def test_fixed_renderer_does_not_grant_execution(self):
        _, op, args, binding = list(examples())[-1]
        req = request(op, args, True)
        send = Mock(side_effect=published)
        result = sandbox.execute(req, binding, send)
        self.assertEqual(result["sha256"], digest(BRIEFING))
        self.assertEqual(send.call_args.args[:2], ("POST", "/v1/publications/report"))
        self.assertEqual(
            base64.b64decode(send.call_args.args[2]["contentBase64"]), BRIEFING
        )
        self.blocked(replace(req, args=dict(args, text="changed")), binding)
        self.blocked(req, dict(binding, source_grants=[]))
        self.blocked(request(op, args), binding)
        for other in (
            "sandbox.writer",
            "sandbox.collect",
            "sandbox.deliver",
            "sandbox.execute",
        ):
            self.blocked(replace(req, operation=other), binding)

    def test_offline_writer_collection_and_exact_delivery(self):
        pins = dict(
            renderer="custom-html-v1",
            writer_sha256=digest(SCRIPT.encode()),
            max_seconds=20,
        )
        args = dict(script=SCRIPT, timeoutSeconds=15)
        writer = request("sandbox.writer", args, True)
        binding = report(**pins)
        send = Mock(
            return_value=response(workspacePersisted=True, stdout=digest(PAGE) + "\n")
        )
        written = sandbox.execute(writer, binding, send)
        body = send.call_args.args[2]
        self.assertEqual(body["argv"], ["python3", "-I", "writer.py"])
        self.assertNotIn("collect", body)
        self.blocked(replace(writer, args=dict(args, script="pass")), binding)
        self.blocked(replace(writer, args=dict(args, timeoutSeconds=21)), binding)
        self.blocked(request(writer.operation, args), binding)
        for change in (
            {"timedOut": True},
            {"truncated": True},
            {"exitCode": 1},
            {"stdout": ""},
        ):
            with self.assertRaises(Denied):
                sandbox.execute(
                    writer,
                    binding,
                    Mock(return_value=dict(send.return_value, **change)),
                )
        collector = request("sandbox.collect", {}, True)
        self.blocked(collector, binding)
        binding = report(**pins, writer_receipt=written)
        self.blocked(collector, dict(binding, attempt="attempt-2"))
        self.blocked(collector, dict(binding, source_grants=["other"]))
        file = dict(content(PAGE), path="report.html", truncated=False)
        result = response(workspacePersisted=True, files=[file], requestId="collected")
        collect = Mock(return_value=result)
        checked = sandbox.execute(collector, binding, collect)
        collect.assert_called_once_with(
            "POST",
            "/v1/execute",
            {
                "argv": ["true"],
                "timeoutSeconds": 10,
                "workspaceId": body["workspaceId"],
                "collect": ["report.html"],
            },
        )
        for change in (
            {"truncated": True},
            {"path": "other.html"},
            content(PAGE.replace(b"Weather", b"Another")),
            {"size": 4 * 1024 * 1024 + 1},
            {"contentBase64": "broken"},
        ):
            with self.assertRaises(Denied):
                sandbox.execute(
                    collector,
                    binding,
                    Mock(return_value=dict(result, files=[dict(file, **change)])),
                )
        receipt = checked.pop("receipt")
        deliver = request("sandbox.deliver", checked, True)
        self.blocked(deliver, binding)
        publication = dict(
            binding,
            profile="report-publication-v1",
            collector_receipt=receipt,
            validated_sha256=digest(PAGE),
        )
        commit = Mock(side_effect=published)
        self.assertEqual(
            sandbox.execute(deliver, publication, commit)["sha256"], digest(PAGE)
        )
        self.assertEqual(commit.call_args.args[:2], ("POST", "/v1/publications/report"))
        self.blocked(deliver, dict(publication, validated_sha256=digest(b"other")))
        self.blocked(
            deliver,
            dict(publication, collector_receipt=dict(receipt, workspace="other")),
        )
        self.blocked(replace(deliver, args=content(PAGE + b" ")), publication)
