"""Exercise typed dispatch against synthetic, counted transports."""

import hashlib
import json
import time
import unittest
from dataclasses import replace
from datetime import datetime
from unittest.mock import Mock

from connectors import knowledge
from connectors.contract import Denied, Request

_UPLOAD = hashlib.sha256(b"selected upload").hexdigest()
_BANK = "/v1/default/banks/du-4c4734ed-d820-5f84-b091-cda0bd75a6aa/memories"


def examples():
    query = {"query": "Which file format?"}
    yield (
        "C1",
        "context.search_curated",
        query.copy(),
        {
            "owner": "alice",
            "collection": "kubernetes",
        },
    )
    selected = {
        "owner": "alice",
        "collection": "user_uploads",
        "conversation": "chat-1",
    }
    yield (
        "C2",
        "context.search_private",
        query.copy(),
        {
            **selected,
            "document_ids": ["selected"],
        },
    )
    yield (
        "C3",
        "context.ingest_upload",
        {
            "upload_id": "upload-1",
            "sha256": _UPLOAD,
            "collection": "user_uploads",
            "retention_days": 30,
        },
        {**selected, "uploads": {"upload-1": _UPLOAD}, "retention_days": 30},
    )

    memory = {"owner": "alice", "enabled": True, "bank_exists": True}
    yield "H1", "hindsight.recall", query.copy(), memory.copy()
    yield "H2", "hindsight.retain_fact", {"fact": "I prefer Markdown."}, memory.copy()
    revision = {**memory, "rule": "rule-1", "revision": "v1", "retention_days": 30}
    eligibility = {"status": "completed", "private": False, "excluded": False}
    yield (
        "H4",
        "hindsight.retain_turn",
        {
            **eligibility,
            "turn_id": "turn-1",
            "finalized_at_ms": time.time_ns() // 1_000_000,
            "conversation_id": "chat-1",
            "assistant_message_id": "reply-1",
            "user_content": "Use Markdown.",
            "assistant_content": "Saved.",
        },
        {**revision, "source": "chat"},
    )
    yield (
        "H5",
        "hindsight.retain_observation",
        {
            **eligibility,
            "observation": "Scheduled report used Markdown.",
        },
        {**revision, "source": "automation"},
    )


def request(row, mode=None):
    _, operation, args, scope = next(case for case in examples() if case[0] == row)
    mode = mode or ("unattended" if row in ("H4", "H5") else "interactive")
    unattended = mode == "unattended"
    return Request(
        owner="alice",
        run="run-1",
        resource="target",
        mode=mode,
        conversation="" if unattended else "chat-1",
        rule="rule-1" if unattended else "",
        revision="v1" if unattended else "",
        operation=operation,
        args=args,
    ), scope


class KnowledgeTests(unittest.TestCase):
    def blocked(self, req, scope):
        send = Mock()
        with self.assertRaises(Denied):
            knowledge.validate(req, scope)
        with self.assertRaises(Denied):
            knowledge.execute(req, scope, send)
        send.assert_not_called()

    def test_exact_shapes_and_owner_on_every_operation(self):
        for row, operation, args, scope in examples():
            with self.subTest(row=row):
                req, _ = request(row)
                self.assertEqual(row, knowledge.ROWS[operation])
                knowledge.validate(req, scope)
                self.blocked(replace(req, owner="bob"), scope)
                self.blocked(req, {**scope, "url": "override"})
                self.blocked(replace(req, args={**args, "bank_id": "override"}), scope)
                for key in args:
                    bad = args.copy()
                    del bad[key]
                    self.blocked(replace(req, args=bad), scope)
                for key in scope:
                    bad = scope.copy()
                    del bad[key]
                    self.blocked(req, bad)

    def test_blocked_rows_and_modes(self):
        for mode in ("interactive", "unattended"):
            for row, operation in (
                ("C4", "context.drop_collection"),
                ("H3", "hindsight.erase_bank"),
            ):
                req, scope = request("H1", mode)
                self.assertEqual(knowledge.ROWS[operation], row)
                self.blocked(replace(req, operation=operation, args={}), scope)
                self.blocked(replace(req, operation="hindsight.raw"), scope)
        for row in ("C2", "C3", "H2"):
            self.blocked(*request(row, "unattended"))
        for row in ("H4", "H5"):
            self.blocked(*request(row, "interactive"))

    def test_curated_search_has_no_private_filter_override(self):
        for mode in ("interactive", "unattended"):
            req, scope = request("C1", mode)
            send = Mock(
                return_value={"results": [{"text": "Result", "token": "opaque"}]}
            )
            result = knowledge.execute(req, scope, send)
            send.assert_called_once_with(
                "POST",
                "/v1/context/search",
                {
                    "collection": "kubernetes",
                    "query": req.args["query"],
                    "limit": 5,
                },
            )
            self.assertEqual(result, {"results": [{"text": "Result"}]})
            self.blocked(req, {**scope, "collection": "user_uploads"})
            self.blocked(replace(req, args={**req.args, "filters": "all"}), scope)

    def test_trusted_receiver_filters_before_reranking(self):
        req, scope = request("C2")
        reranked = []
        records = [
            ("alice", "selected", "matched"),
            ("alice", "unselected", "other file"),
            ("bob", "selected", "other user"),
        ]

        def search(method, path, body):
            self.assertEqual((method, path), ("POST", "/v1/context/search"))
            self.assertEqual(
                body["collection"],
                "user_uploads_alice_" + hashlib.sha256(b"alice").hexdigest(),
            )
            for owner, doc, text in records:
                if owner == body["owner"] and doc in body["document_ids"]:
                    reranked.append({"owner": owner, "document_id": doc, "text": text})
            return {"results": reranked}

        result = knowledge.execute(req, scope, search)
        self.assertEqual(result, {"results": [{"text": "matched"}]})
        self.assertEqual(len(reranked), 1)
        for owner, doc, text in records[1:]:
            with self.assertRaises(ValueError):
                knowledge.execute(
                    req,
                    scope,
                    Mock(
                        return_value={
                            "results": [
                                {"owner": owner, "document_id": doc, "text": text}
                            ]
                        }
                    ),
                )
        for ids in ([], ["a", "a"], ["a", "../other"], "all", [None]):
            self.blocked(req, {**scope, "document_ids": ids})
        self.blocked(
            replace(req, args={**req.args, "document_ids": ["unselected"]}), scope
        )
        self.blocked(replace(req, conversation="chat-2"), scope)

    def test_ingest_requires_selected_upload_and_matching_receipt(self):
        req, scope = request("C3")

        def ingest(method, path, body):
            self.assertEqual((method, path), ("POST", "/v1/context/ingest"))
            self.assertEqual(body["owner"], "alice")
            self.assertEqual(body["sha256"], _UPLOAD)
            self.assertEqual(body["retention_days"], 30)
            self.assertNotEqual(body["collection"], req.args["collection"])
            return {**body, "status": "accepted", "operation_id": "ingest-1"}

        self.assertEqual(
            knowledge.execute(req, scope, ingest),
            {"status": "accepted", "operation_id": "ingest-1"},
        )
        for key, bad in (
            ("collection", "kubernetes"),
            ("upload_id", "other"),
            ("retention_days", True),
            ("retention_days", 90),
            ("sha256", "f" * 64),
        ):
            self.blocked(replace(req, args={**req.args, key: bad}), scope)
        self.blocked(req, {**scope, "uploads": {}})
        self.blocked(req, {**scope, "conversation": "chat-2"})
        with self.assertRaises(ValueError):
            knowledge.execute(req, scope, lambda *a: {**ingest(*a), "sha256": "c" * 64})

    def test_recall_existing_owner_bank_and_minimal_results(self):
        for mode in ("interactive", "unattended"):
            req, scope = request("H1", mode)
            hit = {
                "text": "Markdown",
                "bank_id": _BANK.split("/")[-2],
                "metadata": {"private": True},
            }
            send = Mock(return_value={"results": [hit] * 7})
            result = knowledge.execute(req, scope, send)
            self.assertEqual(send.call_count, 1)
            method, path, body = send.call_args.args
            self.assertEqual((method, path), ("POST", _BANK + "/recall"))
            self.assertFalse(body["trace"])
            self.assertEqual(result, {"results": [{"text": "Markdown"}] * 5})
            with self.assertRaises(ValueError):
                knowledge.execute(
                    replace(req, owner="bob"), {**scope, "owner": "bob"}, send
                )
            self.assertNotEqual(send.call_args.args[1], path)
            self.blocked(req, {**scope, "bank_exists": False})

    def test_one_fact_and_one_automation_observation(self):
        for row in ("H2", "H5"):
            req, scope = request(row)
            send = Mock(return_value={"success": True, "bank_id": _BANK.split("/")[-2]})
            self.assertEqual(
                knowledge.execute(req, scope, send), {"status": "completed"}
            )
            self.assertEqual(send.call_count, 1)
            method, path, body = send.call_args.args
            self.assertEqual((method, path), ("POST", _BANK))
            self.assertIs(body["async"], False)
            (item,) = body["items"]
            if row == "H5":
                self.assertEqual(item["metadata"]["run_id"], req.run)
                self.assertEqual(item["content"], req.args["observation"])
            else:
                self.assertEqual(item["content"], req.args["fact"])
                self.blocked(
                    replace(req, args={**req.args, "preference_key": "other"}), scope
                )
            self.blocked(req, {**scope, "bank_exists": False})
            with self.assertRaises(ValueError):
                knowledge.execute(req, scope, Mock(return_value={"success": False}))

    def test_chat_wire_format_and_stable_async_receipt(self):
        req, scope = request("H4")

        def accept(method, path, body):
            self.assertEqual((method, path), ("POST", _BANK))
            self.assertIs(body["async"], True)
            (item,) = body["items"]
            self.assertEqual(item["metadata"]["request_id"], req.args["turn_id"])
            timestamp = datetime.fromisoformat(item["timestamp"])
            self.assertEqual(
                round(timestamp.timestamp() * 1000), req.args["finalized_at_ms"]
            )
            self.assertEqual(item["metadata"]["retention_days"], "30")
            payload = json.loads(item["content"])
            self.assertEqual(payload["schema"], "daedalus.completed-turn.v1")
            self.assertEqual(
                [m["role"] for m in payload["messages"]], ["user", "assistant"]
            )
            return {"operation_id": body["operation_id"], "success": True}

        result = knowledge.execute(req, scope, accept)
        self.assertEqual(result["status"], "accepted")
        self.assertEqual(
            result, knowledge.execute(replace(req, run="recovery"), scope, accept)
        )
        for reply in (
            {},
            {"operation_id": "other"},
            {**result, "success": False},
            {**result, "status": "failed"},
            {**result, "bank_id": "other"},
        ):
            with self.assertRaises(ValueError):
                knowledge.execute(req, scope, Mock(return_value=reply))

    def test_finalization_time_must_be_a_real_past_instant(self):
        req, scope = request("H4")
        for bad in (
            None,
            True,
            0,
            -1,
            1.5,
            "1700000000000",
            req.args["finalized_at_ms"] + 60_000,
        ):
            with self.subTest(value=bad):
                self.blocked(
                    replace(req, args={**req.args, "finalized_at_ms": bad}), scope
                )

    def test_recheck_deferred_consent_and_source(self):
        for row in ("H4", "H5"):
            req, scope = request(row)
            knowledge.validate(req, scope)
            for key, bad in (
                ("enabled", False),
                ("bank_exists", False),
                ("rule", "other"),
                ("source", "untrusted"),
                ("revision", "v2"),
                ("retention_days", 0),
                ("retention_days", True),
            ):
                self.blocked(req, {**scope, key: bad})
            for key, bad in (
                ("private", True),
                ("excluded", True),
                ("status", "cancelled"),
                ("private", 0),
                ("excluded", None),
            ):
                self.blocked(replace(req, args={**req.args, key: bad}), scope)

    def test_sensitive_or_oversize_content_never_dispatched(self):
        for row, field in (
            ("H4", "user_content"),
            ("H4", "assistant_content"),
            ("H5", "observation"),
            ("H2", "fact"),
            ("C1", "query"),
        ):
            req, scope = request(row)
            for text in (
                "[identity] internal",
                "redis://internal",
                "Authorization: Bearer synthetic",
                "password=synthetic",
                "access_token=synthetic",
                "data:text/plain,abc",
                "X" * 5501,
                "\0",
                12,
            ):
                self.blocked(replace(req, args={**req.args, field: text}), scope)
        req, scope = request("H1")
        with self.assertRaises(ValueError):
            knowledge.execute(
                req,
                scope,
                Mock(return_value={"results": [{"text": "Bearer synthetic"}]}),
            )
