"""Offline release verification with disposable identities and no service state."""

import io
import subprocess  # nosec B404 - fixed local Python interpreter, no shell
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from connector_tests.test_release import fixture
from connectors.__main__ import main
from connectors.contract import decode, encode
from connectors.release import sha


class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.index, self.sign = fixture(self.root)
        self.trust = self.root / "trust"

    def verify(self):
        return subprocess.run(  # nosec B603 - fixed module with synthetic paths
            [
                sys.executable,
                "-B",
                "-m",
                "connectors",
                "verify",
                self.root,
                "--trust",
                self.trust,
            ],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=10,
            check=False,
        )

    def assert_rejected(self):
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"Connector release verification failed.\n")

    def test_success_only_reports_digest_and_counts(self):
        before = {p.name: p.read_bytes() for p in self.root.iterdir()}
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        expected = {
            "release_sha256": sha(before["review.json"]),
            "decisions": len(self.index["records"]),
            "bindings": len(decode(before["bindings.json"])),
        }
        self.assertEqual(result.stdout, encode(expected) + b"\n")
        self.assertEqual({p.name: p.read_bytes() for p in self.root.iterdir()}, before)

    def test_offline_check_needs_no_database_or_socket(self):
        argv = ["connectors", "verify", str(self.root), "--trust", str(self.trust)]
        with (
            patch.object(sys, "argv", argv),
            patch.object(sys, "stdout") as stdout,
            patch("sqlite3.connect") as database,
            patch("socket.socket") as socket,
        ):
            stdout.buffer = io.BytesIO()
            main()
            self.assertEqual(decode(stdout.buffer.getvalue())["decisions"], 44)
            database.assert_not_called()
            socket.assert_not_called()

    def test_missing_or_malformed_trust_never_discloses_file_or_path(self):
        self.trust = self.root / "private-trust-fixture"
        self.assert_rejected()
        self.trust.write_bytes(b'{"private-fixture-data":')
        self.assert_rejected()

    def test_tampering_expiry_and_incomplete_reviews_fail(self):
        review = self.root / "review.json"
        review.write_bytes(review.read_bytes() + b" ")
        self.assert_rejected()
        expires = self.index["expires"]
        self.index["expires"] = 1
        self.sign()
        self.assert_rejected()
        self.index["expires"] = expires
        del self.index["records"]["S4.interactive"]
        self.sign()
        self.assert_rejected()

    def test_missing_or_changed_candidate_files_fail(self):
        (self.root / "bindings.json").write_bytes(b"[]")
        self.assert_rejected()
        (self.root / "bindings.json").unlink()
        self.assert_rejected()
