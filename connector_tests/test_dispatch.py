"""Exercise every matrix cell through the real authority, store and adapters.

Synthetic bindings bypass release signing only. Even a binding for a prohibited
operation must confer no authority. The only substituted call is outbound HTTPS.
"""

import os
import secrets
import tempfile
import time
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from connector_tests import test_infrastructure as infra
from connector_tests import test_knowledge as knowledge
from connector_tests import test_sandbox as sandbox
from connectors.authority import Authority, Principal
from connectors.contract import Denied
from connectors.policy import CEILING, classify, decision
from connectors.store import Store

# Independent expectation from the design. A changed policy must fail this test.
EXPECTED = {
    **dict.fromkeys("G1 K1 S1 C1 H1".split(), ("Allow", "Grant")),
    **dict.fromkeys("G2 K2 K3 S2 S3 C3 H2".split(), ("Ask", "Deny")),
    **dict.fromkeys("G3 K4 S4 C4 H3".split(), ("Deny", "Deny")),
    **dict.fromkeys("K5 S5 H4 H5".split(), ("Deny", "Grant")),
    "C2": ("Allow", "Deny"),
}
FORBIDDEN = {
    "G3": "github.create_pull_request",
    "K4": "kubernetes.exec",
    "S4": "sandbox.forbidden",
    "C4": "context.drop_collection",
    "H3": "hindsight.erase_bank",
}
ROLE = {"K5": "repair", "S5": "report", "H4": "finalizer"}
BANK = "/v1/default/banks/du-4c4734ed-d820-5f84-b091-cda0bd75a6aa/memories"


def cases():
    yield from infra.examples()
    yield from sandbox.examples()
    yield from knowledge.examples()
    for row, operation in FORBIDDEN.items():
        yield row, operation, {}, {"owner": "alice"}


def actor(role):
    rule = (
        ("rule-1", "v1")
        if role in ("scheduler", "repair", "report", "finalizer")
        else ("", "")
    )
    return Principal("alice", role, role, int(time.time()) + 3600, *rule)


def exchanges(row, repair):
    """Expected ordered requests and provider replies. Do not contact a service."""
    if row in ("G1", "G2"):
        yield "POST", "/graphql", {"data": {"node": infra.repository()}}
        if row == "G2":
            commit = {"oid": "b" * 40, "parents": {"nodes": [{"oid": infra.BASE}]}}
            yield (
                "POST",
                "/graphql",
                {"data": {"createCommitOnBranch": {"commit": commit}}},
            )
    elif row == "K1":
        yield "GET", infra.DEPLOYMENT, infra.deployment()
    elif row == "K2":
        pod = {
            "kind": "Pod",
            "metadata": infra.metadata("web-one"),
            "spec": {"containers": [{"name": "web"}]},
        }
        yield "GET", infra.POD, pod
        query = (
            "container=web&tailLines=5&sinceSeconds=90&limitBytes=16384&timestamps=true"
        )
        yield "GET", infra.POD + "/log?" + query, {"text": "date ERROR sensitive"}
        yield "GET", infra.POD, pod
    elif row == "K3":
        path = infra.DEPLOYMENT + "/scale"
        for method, replicas, version in [("GET", 3, "7"), ("PUT", 4, "8")]:
            yield (
                method,
                path,
                {
                    "kind": "Scale",
                    "spec": {"replicas": replicas},
                    "metadata": infra.metadata() | {"resourceVersion": version},
                },
            )
    elif row == "K5":
        service = "/api/v1/namespaces/stage/services/web"
        endpoints = "/apis/discovery.k8s.io/v1/namespaces/stage/endpointslices/web-abcd"
        for path in [
            infra.DEPLOYMENT,
            infra.BUDGET,
            service,
            endpoints,
            infra.DEPLOYMENT,
            infra.BUDGET,
        ]:
            yield "GET", path, repair
        yield "PUT", infra.DEPLOYMENT, repair
        for path in [infra.DEPLOYMENT, service, endpoints]:
            yield "GET", path, repair
    elif row == "S1":
        yield (
            "GET",
            "/v1/capabilities",
            {"networkMode": "isolated", "isolation": "openshell", "commands": ["true"]},
        )
    elif row == "S2":
        yield "POST", "/v1/execute", sandbox.response()
    elif row in ("S3", "S5"):
        yield (
            "POST",
            "/v1/publications/" + ("chat" if row == "S3" else "report"),
            sandbox.published,
        )
    elif row in ("C1", "C2"):
        item = {"text": "ready", "owner": "alice", "document_id": "selected"}
        yield "POST", "/v1/context/search", {"results": [item]}
    elif row == "C3":
        yield (
            "POST",
            "/v1/context/ingest",
            lambda m, p, b: dict(b, status="accepted", operation_id="ingest-1"),
        )
    elif row == "H1":
        yield "POST", BANK + "/recall", {"results": [{"text": "ready"}]}
    elif row in ("H2", "H5"):
        yield "POST", BANK, {"success": True}
    elif row == "H4":
        yield (
            "POST",
            BANK,
            lambda m, p, b: {"success": True, "operation_id": b["operation_id"]},
        )


def report_source(service, expires):
    resource = "weather"
    op = "context.search_curated"
    service.release.bindings[("alice", op, resource)] = dict(
        owner="alice",
        operation=op,
        resource=resource,
        account="test",
        credential_version="v1",
        peer={"host": "api.example.test", "address": "192.0.2.10", "port": 443},
        scope={"owner": "alice", "collection": "kubernetes"},
    )
    target = dict(operation=op, resource=resource)
    service.call(
        actor("enrollment"),
        "connect",
        dict(target, credential=secrets.token_hex(32), expires=expires),
    )
    service.call(
        actor("settings"),
        "grant",
        dict(target, rule="rule-1", revision="v1", expires=expires),
    )


class MatrixDispatch(unittest.TestCase):
    def test_all_matrix_decisions_and_outbound_calls(self):
        self.assertEqual(EXPECTED.keys(), CEILING.keys())
        self.assertEqual(Counter(row for row, *_ in cases()), Counter(EXPECTED.keys()))
        counts = Counter()
        for row, op, args, scope in cases():
            self.assertEqual(classify(op), row)
            for index, mode in enumerate(("interactive", "unattended")):
                expected = EXPECTED[row][index]
                with self.subTest(row=row, mode=mode, expected=expected):
                    self.assertEqual(decision(op, mode), expected)
                    selected = dict(scope)
                    if row == "S1" and mode == "unattended":
                        del selected["conversation"]
                        selected.update(rule="rule-1", revision="v1")
                    with tempfile.TemporaryDirectory() as directory, patch(
                        "connectors.authority.transmit"
                    ) as transport:
                        self.exercise(
                            Path(directory),
                            row,
                            mode,
                            expected,
                            op,
                            args,
                            selected,
                            transport,
                        )
                    counts[expected] += 1
        self.assertEqual(counts, {"Allow": 6, "Ask": 7, "Grant": 9, "Deny": 22})

    def exercise(self, directory, row, mode, expected, op, args, scope, transport):
        peer = {"host": "api.example.test", "address": "192.0.2.10", "port": 443}
        target = {"resource": "target", "operation": op}
        binding = dict(
            target,
            owner="alice",
            scope=scope,
            peer=peer,
            account="demo",
            credential_version="v1",
        )
        release = SimpleNamespace(
            version="test",
            current=lambda: None,
            bindings={("alice", op, "target"): binding},
        )
        store = Store(directory / "db", os.urandom(32))
        service = Authority(release=release, store=store)
        scheduled = mode == "unattended"
        who = actor(ROLE.get(row, "scheduler") if scheduled else "host")
        proposal = dict(
            target, run="run-1", conversation="" if scheduled else "chat-1", args=args
        )
        secret = secrets.token_hex(16)
        expires = int(time.time()) + 900
        service.call(
            actor("enrollment"),
            "connect",
            dict(target, credential=secret, expires=expires),
        )
        grant = dict(target, rule="rule-1", revision="v1", expires=expires)
        if expected == "Deny":
            with self.assertRaises(Denied):
                service.call(who, "propose", proposal)
            if scheduled:
                with self.assertRaises(Denied):
                    service.call(actor("settings"), "grant", grant)
            transport.assert_not_called()
            return

        if expected == "Grant":
            with self.assertRaises(Denied):
                service.call(who, "propose", proposal)
            if row == "S5":
                with self.assertRaises(Denied):
                    service.call(actor("settings"), "grant", grant)
                report_source(service, expires)
            service.call(actor("settings"), "grant", grant)
            if row == "H4":
                args["finalized_at_ms"] = time.time_ns() // 1_000_000
            if row in ("K5", "S5", "H4"):
                with self.assertRaises(Denied):
                    service.call(actor("scheduler"), "propose", proposal)

        for bad in (
            dict(proposal, resource="elsewhere"),
            dict(proposal, args={**args, "url": "https://elsewhere.test"}),
        ):
            with self.assertRaises(Denied):
                service.call(who, "propose", bad)
        submitted = service.call(who, "propose", proposal)
        ticket = {"ticket": submitted["ticket"]}
        if expected == "Ask":
            self.assertEqual(submitted["state"], "pending")
            with self.assertRaises(Denied):
                service.call(who, "dispatch", ticket)
            review = service.call(actor("approver"), "preview", ticket)
            self.assertEqual(review["request"]["args"], args)
            self.assertEqual(review["scope"], scope)
            self.assertNotIn(secret, repr(review))
            approved = service.call(
                actor("approver"),
                "decide",
                dict(ticket, digest=review["digest"], approve=True),
            )
            self.assertEqual(approved["state"], "ready")
        else:
            self.assertEqual(submitted["state"], "ready")
        transport.assert_not_called()

        repair = infra.RepairPeer()
        plan = list(exchanges(row, repair))
        self.assertTrue(plan)
        expected_count = len(plan)

        def respond(destination, method, path, body, credential):
            self.assertEqual(destination, peer)
            self.assertEqual(credential, secret)
            self.assertNotIn(secret, repr(body))
            expected_method, expected_path, reply = plan.pop(0)
            self.assertEqual((method, path), (expected_method, expected_path))
            return reply(method, path, body) if callable(reply) else reply

        transport.side_effect = respond
        result = service.call(who, "dispatch", ticket)
        self.assertEqual(result["state"], "completed")
        self.assertTrue(result["result"])
        self.assertNotIn(secret, repr(result))
        self.assertNotIn("sensitive", repr(result))
        self.assertFalse(plan)
        self.assertEqual(service.call(who, "receipt", ticket), result)
        with self.assertRaises(Denied):
            service.call(who, "dispatch", ticket)
        self.assertEqual(transport.call_count, expected_count)
        if row == "K5":
            self.assertEqual(len(repair.writes), 1)
            with store.transaction() as db:
                backup = db.execute(
                    "SELECT encrypted FROM backups WHERE ticket=?", (ticket["ticket"],)
                ).fetchone()
                self.assertEqual(
                    store.unseal(
                        "alice", "backup", ticket["ticket"], backup["encrypted"]
                    ),
                    infra.deployment(),
                )
