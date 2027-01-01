"""Offline release and process boundary using temporary signing identities."""

import base64
import os
import secrets
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from connector_tests.test_authority import binding
from connector_tests.test_knowledge import examples
from connectors.authority import Authority
from connectors.client import Client
from connectors.contract import Denied, decode, encode
from connectors.policy import CEILING, CONNECTORS
from connectors.release import Release, inventory, sha
from connectors.server import Server
from connectors.store import Store
from connectors.transport import validate_path, validate_peer


def public_trust(key):
    public = key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    return encode({"owner": base64.b64encode(public).decode()})


def fixture(directory):
    def write(name, data):
        (directory / name).write_bytes(data)

    design = "\n".join(
        f"| {row} | {CONNECTORS[row[0]]} | synthetic | {modes['interactive']} | {modes['unattended']} |"
        for row, modes in CEILING.items()
    ).encode()
    design = (
        b"## Draft approval matrix\n| ID | Connector | Action and maximum scope | Interactive | Unattended |\n| --- | --- | --- | --- | --- |\n"
        + design
        + b"\n### Preserve unattended workflows\n"
    )
    write("service-connections.md", design)
    profiles = [
        binding(op, scope) for row, op, _, scope in examples() if row in ("H1", "H2")
    ]
    builds = {
        name: sha(name.encode())
        for name in (
            "runtime",
            "worker",
            "frontend",
            "scheduler",
            "egress",
            "authority_image",
        )
    }
    write("bindings.json", encode(profiles))
    write("builds.json", encode(builds))
    bundle = encode(inventory(design, profiles, builds))
    write("inventory.json", bundle)
    index = {
        "expires": int(time.time()) + 600,
        "design_sha256": sha(design),
        "bundle_sha256": sha(bundle),
        "records": {
            f"{row}.{mode}": {
                "decision": choice,
                "verdict": "pass",
                "report": "synthetic",
                "owner_review": "fixture-A",
            }
            for row, modes in CEILING.items()
            for mode, choice in modes.items()
        },
    }
    key = Ed25519PrivateKey.generate()
    write("trust", public_trust(key))

    def signed():
        raw = encode(index)
        write("review.json", raw)
        write(
            "signatures.json",
            encode({"owner": base64.b64encode(key.sign(raw)).decode()}),
        )

    signed()
    return index, signed


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.index, self.sign = fixture(self.root)

    def release(self):
        return Release(self.root, self.root / "trust")

    def test_a_signature_never_waives_a_missing_or_denied_review(self):
        self.release()
        for name in self.index["records"]:
            record = self.index["records"][name]
            record["verdict"] = "blocked"
            self.sign()
            with self.assertRaises(Denied):
                self.release()
            record["verdict"] = "pass"
        del self.index["records"]["H4.unattended"]
        self.sign()
        with self.assertRaises(Denied):
            self.release()

    def test_changed_review_policy_peer_or_build_fails_closed(self):
        release = self.release()
        path = self.root / "review.json"
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaises(InvalidSignature):
            release.current()
        self.index["expires"] = 1
        self.sign()
        with self.assertRaises(Denied):
            self.release()
        self.index["expires"] = int(time.time()) + 600
        self.sign()
        for name in (
            "bindings.json",
            "builds.json",
            "inventory.json",
            "signatures.json",
            "trust",
        ):
            path = self.root / name
            original = path.read_bytes()
            path.write_bytes(b"{}")
            with self.assertRaises((Denied, KeyError)):
                self.release()
            path.write_bytes(original)
        bindings = self.root / "bindings.json"
        bindings.write_bytes(bindings.read_bytes().replace(b"192.0.2.1", b"192.0.2.2"))
        with self.assertRaises(Denied):
            release.current()

    def test_matrix_requires_complete_unambiguous_rows(self):
        doc = (self.root / "service-connections.md").read_bytes()
        bindings = decode((self.root / "bindings.json").read_bytes())
        builds = decode((self.root / "builds.json").read_bytes())
        for broken in (
            doc + doc,
            doc.replace(b"| G1", b"| G9"),
            doc.replace(b"synthetic", b""),
            doc.replace(b"Allow", b"Ask"),
            doc.replace(b"| ---", b"|-"),
        ):
            with self.assertRaises(Denied):
                inventory(broken, bindings, builds)

    def test_exactly_one_owner_key_and_signature(self):
        release = self.release()
        for name in ("trust", "signatures.json"):
            path = self.root / name
            original = path.read_bytes()
            value = decode(original)["owner"]
            for malformed in (
                {},
                None,
                ["owner"],
                value,
                {"security": value},
                {"owner": value, "GitHub": value},
                {"owner": None},
                {"owner": [value]},
                {"owner": "!!!!!!"},
                {"owner": base64.b64encode(b"short").decode()},
            ):
                with self.subTest(name=name, malformed=type(malformed)):
                    path.write_bytes(encode(malformed))
                    with self.assertRaises(Denied):
                        self.release()
                    with self.assertRaises(Denied):
                        release.current()
            path.write_bytes(original[:-1] + b"," + original[1:])
            with self.assertRaises(Denied):
                release.current()
            path.write_bytes(original)
            release.current()

    def test_recheck_requires_signature_from_current_owner_key(self):
        release = self.release()
        other = Ed25519PrivateKey.generate()
        raw = (self.root / "review.json").read_bytes()
        signatures = self.root / "signatures.json"
        trust = self.root / "trust"
        original = trust.read_bytes()
        trust.write_bytes(public_trust(other))
        with self.assertRaises(InvalidSignature):
            release.current()
        trust.write_bytes(original)
        signatures.write_bytes(
            encode({"owner": base64.b64encode(other.sign(raw)).decode()})
        )
        with self.assertRaises(InvalidSignature):
            self.release()
        trust.write_bytes(public_trust(other))
        self.assertEqual(self.release().version, release.version)
        release.current()

    def test_report_and_owner_evidence_are_required_for_each_decision(self):
        self.assertEqual(len(self.index["records"]), 44)
        release = self.release()
        for name, record in self.index["records"].items():
            for field in ("report", "owner_review"):
                with self.subTest(name=name, field=field):
                    saved = record.pop(field)
                    self.sign()
                    with self.assertRaises(Denied):
                        self.release()
                    for bad in (None, "  ", " PeNdinG ", "placeholder"):
                        record[field] = bad
                        self.sign()
                        with self.assertRaises(Denied):
                            self.release()
                    record[field] = saved
        self.index["records"]["H4.unattended"]["report"] = "new-report"
        self.sign()
        self.release()
        with self.assertRaises(Denied):
            release.current()

    def test_recheck_enforces_expiry_and_signed_matrix_and_inventory_digests(self):
        release = self.release()
        with patch("connectors.release.time.time", return_value=self.index["expires"]):
            with self.assertRaises(Denied):
                release.current()
        for field in ("design_sha256", "bundle_sha256"):
            original = self.index[field]
            self.index[field] = "0" * 64
            self.sign()
            with self.assertRaises(Denied):
                self.release()
            self.index[field] = original
        self.index["records"]["H4.unattended"]["decision"] = "Allow"
        self.sign()
        with self.assertRaises(Denied):
            self.release()

    def test_real_socket_separates_host_credentials_and_approval(self):
        creds = {}
        clients = {}
        for role in ("host", "approver", "enrollment", "settings"):
            token = secrets.token_urlsafe(32)
            path = self.root / role
            path.write_text(token)
            creds[sha(token.encode())] = {
                "role": role,
                "owner": "alice",
                "expires": int(time.time()) + 300,
            }
            clients[role] = Client(self.root / "api", "alice", path)
        path = self.root / "clients"
        path.write_bytes(encode(creds))
        authority = Authority(self.release(), Store(self.root / "db", os.urandom(32)))
        with Server(self.root / "api", authority, path) as server, patch(
            "connectors.authority.transmit"
        ) as wire:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                secret = secrets.token_urlsafe(32)
                op = "hindsight.retain_fact"
                clients["enrollment"].call(
                    "connect",
                    operation=op,
                    resource="target",
                    credential=secret,
                    expires=int(time.time()) + 500,
                )
                cat = clients["host"].call("catalog")["operations"]
                self.assertEqual([entry["operation"] for entry in cat], [op])
                self.assertNotIn(secret, str(cat))
                self.assertFalse(cat[0]["parameters"]["additionalProperties"])
                with self.assertRaises(Denied):
                    Client(self.root / "api", "bob", self.root / "host").call("catalog")
                proposed = clients["host"].invoke(
                    op, "target", "job", {"fact": "example"}, "chat"
                )
                ticket = proposed["ticket"]
                with self.assertRaises(Denied):
                    clients["host"].call(
                        "decide", ticket=ticket, digest="bad", approve=True
                    )
                preview = clients["approver"].call("preview", ticket=ticket)
                clients["approver"].call(
                    "decide", ticket=ticket, digest=preview["digest"], approve=True
                )
                path.write_bytes(
                    encode({k: v for k, v in creds.items() if v["role"] != "host"})
                )
                with self.assertRaises(Denied):
                    clients["approver"].call("dispatch", ticket=ticket)
                path.write_bytes(encode(creds))
                wire.assert_not_called()
                wire.return_value = {"success": True}
                result = clients["approver"].call("dispatch", ticket=ticket)
                self.assertEqual(result["state"], "completed")
                self.assertEqual(clients["host"].call("receipt", ticket=ticket), result)
                self.assertEqual(wire.call_args.args[-1], secret)
                self.assertNotIn(secret, str(result))
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                    sock.settimeout(3)
                    sock.connect(str(self.root / "api"))
                    sock.sendall(b'{"token":1,"token":2}\n')
                    self.assertEqual(decode(sock.recv(200)), {"ok": False})
                path.write_bytes(b"{}")
                with self.assertRaises(Denied):
                    clients["host"].call("catalog")
                wire.assert_called_once()
                with authority.store.transaction() as db:
                    self.assertGreaterEqual(
                        db.execute(
                            "SELECT count(*) FROM audit WHERE event='rejected_frame'"
                        ).fetchone()[0],
                        3,
                    )
            finally:
                server.shutdown()
                thread.join(3)

    def test_no_ambiguous_paths_or_unpinned_targets(self):
        for path in (
            "//example.test/x",
            "https://example.test",
            "/a/%2e%2e/b",
            "/a%2fb",
            "/a%252fb",
            "/path#x",
            "/a\rb",
        ):
            with self.assertRaises(Denied):
                validate_path(path)
        for host in ("host:8443", "a@b", "x/y", "x\\y", "a#b", "a b", ""):
            with self.assertRaises(Denied):
                validate_peer({"host": host, "address": "192.0.2.1", "port": 443})
