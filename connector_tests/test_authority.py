"""Behavior beyond per-operation wire checks. All storage and callers are synthetic."""

import os
import secrets
import sqlite3
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from connector_tests.test_dispatch import actor, report_source
from connector_tests.test_knowledge import examples
from connectors.authority import Authority
from connectors.contract import Denied
from connectors.release import binding_id
from connectors.store import Store


def binding(operation, scope):
    return dict(
        operation=operation,
        owner="alice",
        resource="target",
        scope=scope,
        account="test",
        credential_version="v1",
        peer={"host": "api.example.test", "address": "192.0.2.1", "port": 443},
    )


class AuthorityTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.path = Path(workspace.name) / "permissions.sqlite"
        self.key = os.urandom(32)
        self.db = Store(self.path, self.key)
        self.bindings = {}
        self.release = SimpleNamespace(
            current=lambda: None, version="release-1", bindings=self.bindings
        )
        self.auth = Authority(self.release, self.db)
        self.secret = secrets.token_hex(32)
        self.until = int(time.time()) + 600
        transport = patch("connectors.authority.transmit")
        self.tx = transport.start()
        self.addCleanup(transport.stop)

    def call(self, role, action, **params):
        return self.auth.call(actor(role), action, params)

    def setup_operation(self, row):
        _, op, args, scope = next(case for case in examples() if case[0] == row)
        b = binding(op, scope)
        self.bindings[binding_id(b)] = b
        self.target = {"operation": op, "resource": "target"}
        self.call(
            "enrollment",
            "connect",
            **self.target,
            credential=self.secret,
            expires=self.until,
        )
        self.request = dict(self.target, run="run-1", args=args)
        if row == "H4":
            self.grant = dict(self.target, rule="rule-1", revision="v1")
            self.call("settings", "grant", **self.grant, expires=self.until)
            args["finalized_at_ms"] = time.time_ns() // 1_000_000
        else:
            self.request["conversation"] = "chat-1"

    def propose(self, role="host"):
        return {"ticket": self.call(role, "propose", **self.request)["ticket"]}

    def approve(self, ticket):
        preview = self.call("approver", "preview", **ticket)
        self.call(
            "approver", "decide", **ticket, digest=preview["digest"], approve=True
        )

    def test_only_the_owner_can_approve_an_immutable_snapshot(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.request["args"]["fact"] = "mutated"
        with self.assertRaises(Denied):
            self.auth.call(replace(actor("approver"), owner="bob"), "preview", ticket)
        with self.assertRaises(Denied):
            self.call("host", "preview", **ticket)
        preview = self.call("approver", "preview", **ticket)
        self.assertNotEqual(preview["request"]["args"], self.request["args"])
        for value in ("bad", preview["digest"] + "changed"):
            with self.assertRaises(Denied):
                self.call("approver", "decide", **ticket, digest=value, approve=True)
        self.call(
            "approver", "decide", **ticket, digest=preview["digest"], approve=False
        )
        with self.assertRaises(Denied):
            self.call("host", "dispatch", **ticket)
        self.tx.assert_not_called()

    def test_parallel_approval_and_spend_survive_restart(self):
        self.setup_operation("H2")
        ticket = self.propose()
        preview = self.call("approver", "preview", **ticket)
        self.tx.return_value = {"success": True}

        def race(role, action, **params):
            def attempt(_):
                try:
                    return self.call(role, action, **params)
                except Denied:
                    return None

            with ThreadPoolExecutor(6) as pool:
                results = list(pool.map(attempt, range(6)))
            self.assertEqual(len([x for x in results if x]), 1)

        race("approver", "decide", **ticket, digest=preview["digest"], approve=True)
        race("host", "dispatch", **ticket)
        self.auth = Authority(self.release, Store(self.path, self.key))
        self.assertEqual(self.call("host", "receipt", **ticket)["state"], "completed")
        with self.assertRaises(Denied):
            self.auth.call(replace(actor("host"), owner="bob"), "receipt", ticket)
        with self.assertRaises(Denied):
            self.call("host", "dispatch", **ticket)
        self.tx.assert_called_once()

    def test_encrypted_at_rest_and_append_only_metadata(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.approve(ticket)
        with self.db.transaction() as db:
            for sql in ("UPDATE audit SET event='accepted'", "DELETE FROM audit"):
                with self.assertRaises(sqlite3.IntegrityError):
                    db.execute(sql)
        stored = self.path.read_bytes()
        for value in (self.secret, self.request["args"]["fact"], "chat-1", "alice"):
            self.assertNotIn(value.encode(), stored)
        with self.assertRaises(Denied):
            Store(self.path, os.urandom(32))

    def test_intent_failure_sends_nothing(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.approve(ticket)
        with self.db.transaction() as db:
            db.execute("""CREATE TRIGGER refuse BEFORE INSERT ON audit WHEN NEW.event='intent'
                BEGIN SELECT RAISE(ABORT,'disabled'); END""")
        with self.assertRaises(Denied):
            self.call("host", "dispatch", **ticket)
        self.tx.assert_not_called()

    def test_cancellation_expiry_rotation_and_disconnect(self):
        for cause in (
            "approval_expiry",
            "cancel",
            "credential",
            "policy",
            "disconnect",
            "owner_change",
        ):
            with self.subTest(cause=cause):
                self.setup_operation("H2")
                self.request["run"] = cause
                ticket = self.propose()
                self.approve(ticket)
                if cause == "credential":
                    self.call(
                        "enrollment",
                        "connect",
                        **self.target,
                        credential=self.secret,
                        expires=self.until,
                    )
                elif cause == "policy":
                    self.release.version = "changed"
                elif cause == "cancel":
                    self.call("host", "cancel", **ticket)
                elif cause == "disconnect":
                    self.call("settings", "disconnect", **self.target)
                who = actor("host")
                if cause == "owner_change":
                    who = replace(who, owner="bob")
                with patch(
                    "connectors.authority.time.time",
                    return_value=self.until
                    - (299 if cause == "approval_expiry" else 600),
                ):
                    with self.assertRaises(Denied):
                        self.auth.call(who, "dispatch", ticket)
        self.tx.assert_not_called()

    def test_late_pickup_does_not_retain_chat_from_opt_out_window(self):
        self.setup_operation("H4")
        self.call("settings", "revoke", **self.target, rule="rule-1")
        initial = time.time_ns()
        self.request["args"]["finalized_at_ms"] = initial // 1_000_000
        with patch(
            "connectors.authority.time.time_ns", return_value=initial + 100_000_000
        ):
            self.call("settings", "grant", **self.grant, expires=self.until)
            with self.assertRaises(Denied):
                self.propose("finalizer")
        self.tx.assert_not_called()

    def test_revoke_or_edit_while_turn_is_queued(self):
        self.setup_operation("H4")
        ticket = self.propose("finalizer")
        self.call("settings", "revoke", **self.target, rule="rule-1")
        with self.assertRaises(Denied):
            self.call("finalizer", "dispatch", **ticket)
        self.call("settings", "grant", **self.grant, expires=self.until)
        with self.assertRaises(Denied):
            self.call("finalizer", "dispatch", **ticket)
        with self.assertRaises(Denied):
            self.auth.call(
                replace(actor("finalizer"), revision="new"), "propose", self.request
            )
        self.tx.assert_not_called()

    def test_chat_uses_authorized_status_and_never_reposts(self):
        self.setup_operation("H4")
        ticket = self.propose("finalizer")
        self.assertEqual(self.propose("finalizer"), ticket)
        self.tx.side_effect = lambda peer, method, path, body, secret: {
            "operation_id": body["operation_id"]
        }
        operation = self.call("finalizer", "dispatch", **ticket)["result"][
            "operation_id"
        ]
        self.assertEqual(self.propose("finalizer"), ticket)
        with self.assertRaises(Denied):
            self.call("finalizer", "dispatch", **ticket)
        self.tx.side_effect = None
        self.tx.return_value = {
            "operation_id": operation,
            "status": "completed",
            "result_metadata": {"unit_ids_count": "3", "extraction_errors_count": "1"},
            "retry_count": "2",
        }
        result = self.call("finalizer", "retention_status", **ticket)
        self.assertEqual(result["unit_ids_count"], 3)
        self.assertEqual(result["retry_count"], 2)
        self.assertEqual(result["extraction_errors_count"], 1)
        self.assertEqual([c.args[1] for c in self.tx.call_args_list], ["POST", "GET"])
        self.call("settings", "revoke", **self.target, rule="rule-1")
        with self.assertRaises(Denied):
            self.call("finalizer", "retention_status", **ticket)
        self.assertEqual(self.tx.call_count, 2)

        with self.assertRaises(Denied):
            self.call("finalizer", "receipt", **ticket)
        self.call("settings", "grant", **self.grant, expires=self.until)
        with self.assertRaises(Denied):
            self.call("finalizer", "receipt", **ticket)

    def test_receipt_and_catalog_require_current_connection(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.approve(ticket)
        self.tx.return_value = {"success": True}
        self.call("host", "dispatch", **ticket)
        self.release.version = "release-2"
        self.assertEqual(self.call("host", "catalog"), {"operations": []})
        with self.assertRaises(Denied):
            self.call("host", "receipt", **ticket)
        self.call(
            "enrollment",
            "connect",
            **self.target,
            credential=self.secret,
            expires=self.until,
        )
        self.assertTrue(self.call("host", "catalog")["operations"])
        with self.assertRaises(Denied):
            self.call("host", "receipt", **ticket)

    def test_lost_response_quarantines_scope_even_after_restart(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.approve(ticket)
        self.tx.side_effect = TimeoutError()
        self.assertEqual(self.call("host", "dispatch", **ticket)["state"], "uncertain")
        self.auth = Authority(self.release, Store(self.path, self.key))
        self.request["run"] = "run-2"
        with self.assertRaises(Denied):
            self.propose()
        with self.assertRaises(Denied):
            self.call("host", "reconcile", **ticket, evidence="x", applied=True)
        self.call(
            "reconciler", "reconcile", **ticket, evidence="incident-1", applied=True
        )
        self.assertEqual(self.call("host", "receipt", **ticket)["state"], "completed")
        self.tx.assert_called_once()

    def test_saved_report_requires_its_own_grant_and_exact_escaped_content(self):
        from connector_tests import test_sandbox

        _, op, args, scope = next(
            case for case in test_sandbox.examples() if case[0] == "S5"
        )
        b = binding(op, dict(scope, profile="run-document", run="$run", attempt="$run"))
        b["peer"] = {"local": "run-document"}
        self.bindings[binding_id(b)] = b
        target = dict(operation=op, resource="target")
        self.call("enrollment", "connect", **target, expires=self.until)
        report_source(self.auth, self.until)
        self.call(
            "settings",
            "grant",
            **target,
            rule="rule-1",
            revision="v1",
            expires=self.until,
        )
        with self.assertRaises(Denied):
            self.call(
                "report",
                "propose",
                **target,
                run="report",
                args=dict(args, text="replaced"),
            )
        ticket = self.call("report", "propose", **target, run="report", args=args)[
            "ticket"
        ]
        result = self.call("report", "dispatch", ticket=ticket)
        self.assertEqual(
            result["result"],
            {
                "status": "validated",
                "size": len(test_sandbox.BRIEFING),
                "sha256": scope["validated_sha256"],
            },
        )
        alias = dict(b, resource="other")
        self.bindings[binding_id(alias)] = alias
        second = dict(target, resource="other")
        self.call("enrollment", "connect", **second, expires=self.until)
        self.call(
            "settings",
            "grant",
            **second,
            rule="rule-1",
            revision="v1",
            expires=self.until,
        )
        with self.assertRaises(Denied):
            self.call("report", "propose", **second, run="report", args=args)
        self.tx.assert_not_called()

        queued = self.call("report", "propose", **target, run="later", args=args)
        self.call(
            "settings",
            "revoke",
            operation="context.search_curated",
            resource="weather",
            rule="rule-1",
        )
        with self.assertRaises(Denied):
            self.call("report", "dispatch", ticket=queued["ticket"])
        report_source(self.auth, self.until)
        with self.assertRaises(Denied):
            self.call("report", "dispatch", ticket=queued["ticket"])
        self.tx.assert_not_called()

    def test_maintenance_precondition_rejection_is_distinct_from_lost_write(self):
        from connector_tests import test_infrastructure as infra

        _, op, args, scope = next(case for case in infra.examples() if case[0] == "K5")
        b = binding(op, scope)
        self.bindings[binding_id(b)] = b
        target = dict(operation=op, resource="target")
        self.call(
            "enrollment",
            "connect",
            **target,
            expires=self.until,
            credential=self.secret,
        )
        self.call(
            "settings",
            "grant",
            **target,
            rule="rule-1",
            revision="v1",
            expires=self.until,
        )

        def repair(run):
            return self.call("repair", "propose", **target, run=run, args=args)[
                "ticket"
            ]

        self.tx.return_value = {}
        self.assertEqual(
            self.call("repair", "dispatch", ticket=repair("job1"))["state"],
            "not_applied",
        )
        server = infra.RepairPeer()

        def fail_write(peer, method, path, body, credential):
            if method == "PUT":
                raise TimeoutError()
            return server(method, path, body)

        self.tx.side_effect = fail_write
        self.assertEqual(
            self.call("repair", "dispatch", ticket=repair("job2"))["state"], "uncertain"
        )
        self.assertEqual(self.tx.call_args.args[1], "PUT")
        with self.assertRaises(Denied):
            repair("job3")

    def test_crash_before_completion_never_replays(self):
        self.setup_operation("H2")
        ticket = self.propose()
        self.approve(ticket)
        self.tx.side_effect = SystemExit()
        with self.assertRaises(SystemExit):
            self.call("host", "dispatch", **ticket)
        self.db.quarantine(self.release.version)
        self.assertEqual(self.call("host", "receipt", **ticket)["state"], "uncertain")
        with self.assertRaises(Denied):
            self.call("host", "dispatch", **ticket)
        self.tx.assert_called_once()
