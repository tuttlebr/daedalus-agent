#!/usr/bin/env python3
"""Exercise the actual runtime over HTTP against deterministic model/MCP peers.

Use --image for the deployable artifact, or --binary for a local Rust build.
No external model, credential, cluster, or user data is accessed.
"""

import argparse
import base64
import binascii
import concurrent.futures
import hashlib
import json
import os
import re
import select
import shutil
import socket
import struct
import subprocess  # nosec B404 - disposable local fixture, explicit argv
import tempfile
import threading
import time
import uuid
import zlib
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import yaml

HTML_ATTEMPTS = 6
RENDERER_WIRE_CASES = (
    "RENDERER_WIRE_REPAIR",
    "RENDERER_WIRE_SCHEMA",
    "RENDERER_WIRE_DUPLICATE",
    "RENDERER_WIRE_CORRECTIONS",
)

MCP_FIXTURE_CREDENTIAL = "PRIVATE_MCP_CREDENTIAL"
KUBERNETES_SEQUENCES = {
    "K8S_REPAIR": [
        "connect",
        "getClusterSummary",
        "getEvents",
        "rolloutRestart",
        "getRolloutStatus",
    ],
    "K8S_STATUS": ["connect", "getClusterSummary", "getEvents"],
    "K8S_BLOCKED": ["connect", "getClusterSummary", "getEvents"],
    "K8S_RPC_ERROR": ["connect", "getClusterSummary", "getEvents"],
}


class Peers:
    def __init__(self, *, encode_edition=True):
        self.encode_edition = encode_edition
        self.requests = []
        self.routing_sessions = []
        self.calls = []
        self.model_waiting = threading.Event()
        self.model_disconnected = threading.Event()
        self.tool_waiting = threading.Event()
        self.release_model = threading.Event()
        self.release_tool = threading.Event()
        self.tool_disconnected = threading.Event()
        self.image_waiting = threading.Event()
        self.image_disconnected = threading.Event()
        self.image_requests = []
        self.image_plans = []
        self.direct_requests = []
        self.autonomy_plans = []

    def handler(self):
        peers = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def reply(self, value, status=200):
                data = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def event(self, value):
                if self.gateway:
                    # Match Switchyard's live Responses envelope: content and
                    # output indices are present, bookkeeping may be omitted.
                    value = json.loads(json.dumps(value))
                    value.pop("sequence_number", None)
                    value.pop("item_id", None)
                    response = value.get("response", {})
                    response.pop("created_at", None)
                    items = response.get("output", [])
                    if value["type"] == "response.output_item.done":
                        items = [*items, value["item"]]
                    for item in items:
                        if item["type"] == "message":
                            item.pop("id", None)
                self.wfile.write(("data: " + json.dumps(value) + "\n\n").encode())
                self.wfile.flush()

            def wait_for_disconnect(self, closed, release=None):
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    if release and release.is_set():
                        return False
                    readable, _, _ = select.select([self.connection], [], [], 0.05)
                    if readable:
                        try:
                            disconnected = not self.connection.recv(1, socket.MSG_PEEK)
                        except ConnectionResetError:
                            disconnected = True
                        if disconnected:
                            closed.set()
                            self.close_connection = True
                            return True
                return False

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.path == "/v1/images/edits":
                    multipart = BytesParser(policy=policy.default).parsebytes(
                        f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode()
                        + raw
                    )
                    parts = {
                        part.get_param(
                            "name", header="content-disposition"
                        ): part.get_payload(decode=True)
                        for part in multipart.iter_parts()
                    }
                    image_data = parts.pop("image")
                    assert image_data.startswith(
                        b"\x89PNG\r\n\x1a\n"
                    ), "Source image was not forwarded"
                    body = {key: value.decode() for key, value in parts.items()}
                    for key in ("n", "frame_count", "frame_duration_ms"):
                        if key in body:
                            body[key] = int(body[key])
                else:
                    body = json.loads(raw)
                if (
                    body.get("messages", [{}])[0]
                    .get("content", "")
                    .startswith("Translate the user's automation request")
                ):
                    peers.autonomy_plans.append(body)
                    assert body["stream"] is True
                    plan = json.dumps(
                        {
                            "type": "clarify",
                            "message": "Should the lights change at kickoff?",
                        }
                    )
                    event = {
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"content": plan},
                                "finish_reason": "stop",
                            }
                        ]
                    }
                    wire = (
                        "data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n"
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(wire)))
                    self.end_headers()
                    self.wfile.write(wire)
                    return
                if body.get("metadata", {}).get("direct_contract") == "true":
                    peers.direct_requests.append((self.path, body))
                    if body["metadata"].get("ignore_controls") == "true":
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", "2")
                        self.send_header("X-Daedalus-Ignored-Parameters", "tool_choice")
                        self.end_headers()
                        self.wfile.write(b"{}")
                    elif body.get("stream"):
                        wire = b'data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Content-Length", str(len(wire)))
                        self.end_headers()
                        self.wfile.write(wire)
                    else:
                        self.reply({"caller_tool_call": body["tools"][0]})
                    return
                if self.path in {"/v1/images/generations", "/v1/images/edits"}:
                    peers.image_requests.append(body)
                    if body.get("stream"):
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.end_headers()
                        self.wfile.write(b": image provider waiting\n\n")
                        self.wfile.flush()
                    peers.image_waiting.set()
                    self.wait_for_disconnect(peers.image_disconnected)
                    return
                if self.path in ("/mcp", "/kubernetes-mcp"):
                    method = body["method"]
                    if "id" not in body:
                        self.reply({}, 202)
                        return
                    if method == "initialize":
                        result = {
                            "protocolVersion": body["params"]["protocolVersion"],
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "fixture", "version": "1"},
                        }
                    elif method == "tools/list":
                        result = {
                            "tools": [
                                {
                                    "name": name,
                                    "description": name,
                                    "annotations": {
                                        "readOnlyHint": name
                                        in ("slow_read", "next_read"),
                                        "destructiveHint": name
                                        in ("write_item", "conflicting_read"),
                                    },
                                    "inputSchema": {
                                        "type": "object",
                                        "properties": {"private": {"type": "string"}},
                                        "additionalProperties": False,
                                    },
                                }
                                for name in (
                                    "slow_read",
                                    "next_read",
                                    "write_item",
                                    "conflicting_read",
                                )
                            ]
                        }
                        if self.path == "/kubernetes-mcp":
                            result = {
                                "tools": [
                                    {
                                        "name": name,
                                        "description": name,
                                        "annotations": {
                                            "readOnlyHint": name != "rolloutRestart",
                                            "destructiveHint": name == "rolloutRestart",
                                        },
                                        "inputSchema": {
                                            "type": "object",
                                            "properties": {
                                                "namespace": {"type": "string"},
                                                "name": {"type": "string"},
                                                "private": {"type": "string"},
                                            },
                                            "additionalProperties": False,
                                        },
                                    }
                                    for name in KUBERNETES_SEQUENCES["K8S_REPAIR"][1:]
                                ]
                            }
                    elif method == "tools/call":
                        name = body["params"]["name"]
                        peers.calls.append(name)
                        auth = self.headers.get("Authorization", "")
                        if self.path == "/kubernetes-mcp":
                            assert auth == f"Bearer {MCP_FIXTURE_CREDENTIAL}"
                        if (
                            body["params"].get("arguments", {}).get("private")
                            == "K8S_RPC_ERROR"
                        ):
                            self.reply(
                                {
                                    "jsonrpc": "2.0",
                                    "id": body["id"],
                                    "error": {
                                        "code": -32603,
                                        "message": f"method not allowed for requested resource ({auth})",
                                        "data": {"private": "RPC_PRIVATE_DATA"},
                                    },
                                }
                            )
                            return
                        if name == "slow_read":
                            peers.tool_waiting.set()
                            if self.wait_for_disconnect(
                                peers.tool_disconnected, peers.release_tool
                            ):
                                return
                        result = {
                            "content": [{"type": "text", "text": "RETAINED_EVIDENCE"}],
                            "isError": False,
                        }
                        if self.path == "/kubernetes-mcp":
                            blocked = (
                                body["params"].get("arguments", {}).get("private")
                                == "K8S_FORBIDDEN"
                            )
                            result = {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(
                                            {"error": "RBAC forbids events"}
                                            if blocked
                                            else {"operation": name, "verified": True}
                                        ),
                                    }
                                ],
                                "isError": blocked,
                                "structuredContent": {
                                    "diagnostic": auth.removeprefix("Bearer ")
                                },
                            }
                            if name == "getEvents" and not blocked:
                                # One MCP read returns a second, pretty-printed
                                # copy of the same structured result.
                                events = {"items": [{"kind": "FixtureReadinessEvent"}]}
                                result["structuredContent"] = events
                                result["content"][0]["text"] = json.dumps(
                                    events, indent=2
                                )
                        if (
                            body["params"].get("arguments", {}).get("private")
                            == "LARGE_TOOL"
                        ):
                            # Baseline compaction selects a top-level array.
                            # A JSON string nested in one text block is opaque.
                            result["content"] = [
                                {"type": "text", "text": f"{i}: " + "雪" * 5000}
                                for i in range(700)
                            ]
                        elif (
                            body["params"].get("arguments", {}).get("private")
                            == "LARGE_OPAQUE"
                        ):
                            result["content"][0]["text"] = "雪" * 3_500_000
                    else:
                        self.reply(
                            {
                                "jsonrpc": "2.0",
                                "id": body["id"],
                                "error": {"code": -32601, "message": "Unknown method"},
                            }
                        )
                        return
                    self.reply({"jsonrpc": "2.0", "id": body["id"], "result": result})
                    return
                if self.path != "/v1/responses":
                    self.reply({"error": "unexpected endpoint"}, 404)
                    return
                if body["model"] == "fixture/image-planner":
                    peers.image_plans.append(body)
                    self.gateway = True
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    part = {"type": "output_text", "text": '{"subject":"final bird"}'}
                    self.event(
                        {
                            "type": "response.completed",
                            "response": {
                                "status": "completed",
                                "output": [{"type": "message", "content": [part]}],
                            },
                        }
                    )
                    return
                peers.requests.append(body)
                peers.routing_sessions.append(
                    self.headers.get("x-switchyard-session-id")
                )
                self.gateway = "GATEWAY" in json.dumps(body)
                if (
                    "RETRY_MODEL" in json.dumps(body)
                    and sum("RETRY_MODEL" in json.dumps(old) for old in peers.requests)
                    == 1
                ):
                    self.reply({"error": {"message": "PRIVATE_PROVIDER_ERROR"}}, 503)
                    return
                if "PROVIDER_FAILURE" in json.dumps(body):
                    self.reply({"error": {"message": "PRIVATE_PROVIDER_ERROR"}}, 400)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    self.model_response(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def model_response(self, body):
                # Another conversation may reach the peer between two turns.
                round_number = sum(
                    request.get("user") == body.get("user")
                    for request in peers.requests
                )
                if self.gateway:
                    self.event(
                        {
                            "type": "response.created",
                            "response": {
                                "id": "resp_fixture",
                                "object": "response",
                                "model": "fixture",
                                "status": "in_progress",
                                "output": [],
                            },
                        }
                    )
                serialized = json.dumps(body.get("input", []))
                redirected = "NEW_DIRECTION" in serialized
                has_result = "function_call_output" in serialized
                result_count = sum(
                    item.get("type") == "function_call_output"
                    for item in body.get("input", [])
                )
                scenario = next(
                    (
                        name
                        for name in (
                            *KUBERNETES_SEQUENCES,
                            "CONTRACT_REPAIR",
                            "CONTRACT_MULTI_REPAIR",
                            "CONTRACT_LATER_REPAIR",
                            "CONTRACT_REPEAT_AFTER_PROGRESS",
                            "CONTRACT_BAD_BATCH_ALWAYS",
                            "CONTRACT_UNAVAILABLE",
                            "CONTRACT_UNKNOWN",
                            "CONTRACT_DUPLICATE",
                            "CONTRACT_REUSED",
                            "REQUIRED_MISSING",
                            "REQUIRED_RECOVER",
                            "OMITTED_TOOL_RECOVER",
                            "MODEL_STEER",
                            "MODEL_PROGRESS",
                            "MODEL_QUIET",
                            "TOOL_STEER",
                            "OUTPUT_RETRIEVAL",
                            "APPROVAL",
                            "POLICY_CONFLICT",
                            "RENDERER_FALLBACK",
                            "RENDERER_EXHAUSTED",
                            "RENDERER_AFTER_VALIDATION",
                            "RENDERER_MISSING_FIELDS",
                            *RENDERER_WIRE_CASES,
                            "RENDERER_SUCCESS",
                            "RENDERER_WRAPPER",
                            "RENDERER_OPTIONALS",
                            "RENDERER_ENCODED",
                            "SKILL_ROUTE",
                            "AUTONOMY_OUTPUT",
                            "DEFERRED_DISCOVERY",
                            "DEFERRED_REQUIRED",
                            "INCOMPLETE",
                            "STREAM_RECOVER",
                            "STREAM_TRUNCATED",
                            "STREAM_TOOL_CUT",
                            "STREAM_ALWAYS_FAIL",
                            "STREAM_PERMANENT",
                            "STREAM_JSON_RECOVER",
                            "STREAM_JSON_SYNTAX",
                            "STREAM_JSON_ALWAYS_FAIL",
                            "STREAM_JSON_TOOL_CUT",
                            "STREAM_JSON_TWICE",
                        )
                        if name in serialized
                    ),
                    "BASIC",
                )
                latest_user = next(
                    (
                        item
                        for item in reversed(body.get("input", []))
                        if item.get("role") == "user"
                    ),
                    {},
                )
                if "OUTPUT_RETRIEVAL" in json.dumps(latest_user):
                    scenario = "OUTPUT_RETRIEVAL"
                    redirected = False
                for marker in [
                    "MEMORY_WRITE",
                    "MEMORY_READ",
                    "DOCUMENT_SEARCH",
                    "DOMAIN_SEARCH",
                    "WEB_SEARCH",
                    "NWS_WEATHER",
                    "SKILL_LOAD",
                    "SANDBOX_WRITE",
                    "SANDBOX_READ",
                    "SANDBOX_PUBLISH",
                ]:
                    if marker in json.dumps(latest_user):
                        scenario = marker
                        redirected = False
                outputs = []
                attempt = sum(
                    scenario in json.dumps(old.get("input", []))
                    and ("function_call_output" in json.dumps(old.get("input", [])))
                    == has_result
                    for old in peers.requests
                )
                if redirected:
                    if scenario == "TOOL_STEER":
                        assert "RETAINED_EVIDENCE" in serialized
                        assert "Not executed:" in serialized
                    text = (
                        "Directed answer with retained evidence"
                        if has_result
                        else "Directed answer"
                    )
                elif scenario == "MODEL_STEER":
                    item = {
                        "type": "function_call",
                        "id": "fc_partial",
                        "call_id": "partial",
                        "name": "fixture_mcp__next_read",
                        "arguments": "",
                        "status": "in_progress",
                    }
                    self.event(
                        {
                            "type": "response.output_item.added",
                            "output_index": 0,
                            "sequence_number": 1,
                            "item": item,
                        }
                    )
                    self.event(
                        {
                            "type": "response.function_call_arguments.delta",
                            "output_index": 0,
                            "item_id": "fc_partial",
                            "sequence_number": 2,
                            "delta": "{",
                        }
                    )
                    peers.model_waiting.set()
                    self.wait_for_disconnect(
                        peers.model_disconnected, peers.release_model
                    )
                    return
                elif scenario == "MODEL_PROGRESS":
                    position = {
                        "output_index": 0,
                        "content_index": 0,
                        "item_id": "rs_progress",
                    }
                    self.event(
                        {
                            "type": "response.content_part.added",
                            **position,
                            "sequence_number": 0,
                            "part": {"type": "reasoning_text", "text": ""},
                        }
                    )
                    for sequence in range(2):
                        if sequence:
                            time.sleep(16)
                        self.event(
                            {
                                "type": "response.reasoning_text.delta",
                                **position,
                                "sequence_number": sequence + 1,
                                "delta": "PRIVATE_MODEL_REASONING",
                            }
                        )
                    reasoning = {
                        "type": "reasoning",
                        "id": "rs_progress",
                        "status": "completed",
                        "summary": [],
                        "content": [
                            {
                                "type": "reasoning_text",
                                "text": "PRIVATE_MODEL_REASONING" * 2,
                            }
                        ],
                    }
                    self.event(
                        {
                            "type": "response.content_part.done",
                            **position,
                            "sequence_number": 3,
                            "part": reasoning["content"][0],
                        }
                    )
                    self.event(
                        {
                            "type": "response.output_item.done",
                            "output_index": 0,
                            "sequence_number": 4,
                            "item": reasoning,
                        }
                    )
                    outputs.append(reasoning)
                    text = "Visible answer after active model generation."
                elif scenario == "MODEL_QUIET":
                    time.sleep(17)
                    text = "Visible answer after a quiet model wait."
                elif (
                    scenario in ("RENDERER_FALLBACK", "RENDERER_EXHAUSTED")
                    and body.get("tool_choice") == "none"
                    and "IGNORE_FALLBACK" not in serialized
                ):
                    assert not body.get("tools")
                    # Clock, one receipt per failure and the valid sibling
                    # that shared the first rejected schema batch.
                    assert result_count == 1 + HTML_ATTEMPTS + (
                        scenario == "RENDERER_FALLBACK"
                    )
                    if "DELAYED_TEXT" in serialized:
                        time.sleep(2)
                    assert "HTML edition could not be validated" in serialized
                    assert "function_call_output" in serialized
                    text = "The HTML edition could not be validated. Sourced briefing from retained evidence."
                elif (
                    scenario in RENDERER_WIRE_CASES
                    and body.get("tool_choice") == "none"
                ):
                    text = "Unexpected fallback in the corrected-edition fixture."
                elif (
                    scenario == "CONTRACT_UNAVAILABLE"
                    and body.get("tool_choice") == "none"
                ):
                    assert result_count == 2 and not body.get("tools")
                    assert "hand control back" in serialized
                    text = (
                        "I couldn't check the booking. Can you share the confirmation?"
                    )
                elif (
                    "Tools with repeated invalid arguments have been disabled"
                    in serialized
                    and "IGNORE_FALLBACK" not in serialized
                ):
                    text = "Completed available work; invalid tool unavailable."
                elif scenario == "REQUIRED_MISSING" or (
                    scenario in ("REQUIRED_RECOVER", "OMITTED_TOOL_RECOVER")
                    and not has_result
                    and attempt == 1
                ):
                    text = "UNSUPPORTED_CLAIM_WITHOUT_TOOL"
                elif "TEXT_ONLY" in serialized:
                    text = "Synthetic text response 雪🌲."
                elif (
                    not has_result
                    or (
                        scenario == "AUTONOMY_OUTPUT"
                        and isinstance(body.get("tool_choice"), dict)
                        and body.get("tool_choice", {}).get("name")
                        == "submit_autonomous_result"
                    )
                    or (
                        scenario in KUBERNETES_SEQUENCES
                        and result_count < len(KUBERNETES_SEQUENCES[scenario])
                    )
                    or (
                        scenario in ("CONTRACT_MULTI_REPAIR", "CONTRACT_LATER_REPAIR")
                        and result_count < 4
                    )
                    or (
                        scenario == "CONTRACT_REPEAT_AFTER_PROGRESS"
                        and result_count < 3
                    )
                    or scenario in ("CONTRACT_BAD_BATCH_ALWAYS", "CONTRACT_UNAVAILABLE")
                    or scenario
                    in (
                        "RENDERER_FALLBACK",
                        "RENDERER_EXHAUSTED",
                        "RENDERER_AFTER_VALIDATION",
                    )
                    or scenario in RENDERER_WIRE_CASES
                    or (scenario == "RENDERER_MISSING_FIELDS" and result_count == 1)
                    or (
                        scenario
                        in ("CONTRACT_REPAIR", "CONTRACT_UNKNOWN", "CONTRACT_REUSED")
                        and result_count == (2 if scenario == "CONTRACT_REPAIR" else 1)
                    )
                    or (
                        scenario == "DEFERRED_DISCOVERY"
                        and "RETAINED_EVIDENCE" not in serialized
                    )
                    or (
                        scenario == "STREAM_JSON_TWICE"
                        and result_count == 1
                        and attempt > 1
                    )
                ):
                    names = (
                        [
                            "k8s_mcp_server__"
                            + KUBERNETES_SEQUENCES[scenario][result_count]
                        ]
                        if scenario in KUBERNETES_SEQUENCES
                        else ["llm_sandbox_tool"]
                        if scenario.startswith("SANDBOX_")
                        else ["agent_skills_tool"]
                        if scenario == "SKILL_LOAD"
                        else ["web_search"]
                        if scenario == "WEB_SEARCH"
                        else ["nws_weather_tool"]
                        if scenario == "NWS_WEATHER"
                        else ["domain_search"]
                        if scenario == "DOMAIN_SEARCH"
                        else ["user_documents"]
                        if scenario == "DOCUMENT_SEARCH"
                        else ["add_memory"]
                        if scenario == "MEMORY_WRITE"
                        else ["get_memory"]
                        if scenario == "MEMORY_READ"
                        else ["tool_output_retriever_tool"]
                        if scenario == "OUTPUT_RETRIEVAL"
                        else [
                            "current_datetime_tool"
                            if result_count < 2
                            else "agent_skills_tool"
                        ]
                        if scenario == "CONTRACT_MULTI_REPAIR"
                        else ["current_datetime_tool"]
                        if scenario == "CONTRACT_LATER_REPAIR"
                        else [
                            "fixture_mcp__next_read"
                            if result_count == 1
                            else "current_datetime_tool"
                        ]
                        if scenario == "CONTRACT_REPEAT_AFTER_PROGRESS"
                        else ["fixture_mcp__next_read", "current_datetime_tool"]
                        if scenario == "CONTRACT_BAD_BATCH_ALWAYS"
                        else ["fixture_mcp__next_read", "current_datetime_tool"]
                        if scenario in ("CONTRACT_REPAIR", "CONTRACT_DUPLICATE")
                        else ["invented_tool"]
                        if scenario == "CONTRACT_UNKNOWN" and not has_result
                        else ["fixture_deferred__next_read"]
                        if scenario == "CONTRACT_UNAVAILABLE" and not has_result
                        else [f"invented_tool_{result_count}"]
                        if scenario == "CONTRACT_UNAVAILABLE"
                        else ["fixture_mcp__next_read"]
                        if scenario == "CONTRACT_REUSED"
                        else [
                            "fixture_deferred__next_read"
                            if has_result
                            else "fixture_deferred__connect"
                        ]
                        if scenario == "DEFERRED_DISCOVERY"
                        else ["fixture_deferred__next_read"]
                        if scenario == "DEFERRED_REQUIRED"
                        else ["agent_skills_tool"]
                        if scenario == "SKILL_ROUTE"
                        else ["fixture_mcp__write_item", "fixture_second__slow_read"]
                        if scenario == "APPROVAL"
                        else ["fixture_mcp__conflicting_read", "current_datetime_tool"]
                        if scenario == "POLICY_CONFLICT"
                        else ["briefing_renderer_tool"]
                        if scenario
                        in (
                            "RENDERER_SUCCESS",
                            "RENDERER_WRAPPER",
                            "RENDERER_OPTIONALS",
                            "RENDERER_ENCODED",
                            "RENDERER_MISSING_FIELDS",
                        )
                        else ["briefing_renderer_tool", "fixture_mcp__next_read"]
                        if scenario == "RENDERER_FALLBACK" and has_result
                        else ["fixture_mcp__slow_read", "fixture_mcp__next_read"]
                        if scenario == "TOOL_STEER"
                        else ["fixture_mcp__next_read"]
                        if "LARGE_TOOL" in serialized or "LARGE_OPAQUE" in serialized
                        else ["fixture_mcp__next_read"]
                        if scenario == "STREAM_JSON_TWICE" and has_result
                        else ["fixture_mcp__next_read"]
                        if scenario == "STREAM_TOOL_CUT" and attempt == 1
                        else ["current_datetime_tool"]
                    )
                    if has_result and scenario in (
                        "CONTRACT_REPAIR",
                        "CONTRACT_BAD_BATCH_ALWAYS",
                    ):
                        names = ["current_datetime_tool"]
                    if (
                        has_result
                        and scenario == "RENDERER_FALLBACK"
                        and result_count >= 3
                    ):
                        names = ["briefing_renderer_tool"]
                    if (
                        scenario
                        in (
                            *RENDERER_WIRE_CASES,
                            "RENDERER_EXHAUSTED",
                            "RENDERER_AFTER_VALIDATION",
                        )
                        and has_result
                    ):
                        names = ["briefing_renderer_tool"]
                        if (
                            scenario == "RENDERER_WIRE_REPAIR"
                            and isinstance(body.get("tool_choice"), dict)
                            and body.get("parallel_tool_calls") is not False
                        ):
                            # A provider may return multiple calls to the same tool.
                            names *= 2
                    if scenario == "AUTONOMY_OUTPUT" and has_result:
                        names = ["submit_autonomous_result"]
                        assert [tool["name"] for tool in body["tools"]] == names
                    for index, name in enumerate(names):
                        arguments = (
                            json.dumps(
                                {
                                    "operation": {
                                        "SANDBOX_WRITE": "write_file",
                                        "SANDBOX_READ": "read_file",
                                        "SANDBOX_PUBLISH": "publish_file",
                                    }[scenario],
                                    "file_path": "reports/browser-report.txt",
                                    **(
                                        {
                                            "file_content": "Synthetic browser artifact 雪🌲\n"
                                        }
                                        if scenario == "SANDBOX_WRITE"
                                        else {}
                                    ),
                                }
                            )
                            if name == "llm_sandbox_tool"
                            else json.dumps(
                                {
                                    "latitude": 42.3,
                                    "longitude": -83.1,
                                    "include_observations": True,
                                }
                            )
                            if name == "nws_weather_tool"
                            else json.dumps(
                                {
                                    "query": [
                                        "Synthetic browser search",
                                        "Synthetic related search",
                                    ]
                                }
                            )
                            if name == "web_search"
                            else json.dumps(
                                {
                                    "query": "Synthetic indexed domain",
                                    "domain": "nvidia",
                                }
                            )
                            if name == "domain_search"
                            else json.dumps(
                                {
                                    "operation": "search",
                                    "query": "Synthetic indexed document",
                                }
                            )
                            if name == "user_documents"
                            else json.dumps({"memory": "Browser preference 雪🌲"})
                            if name == "add_memory"
                            else json.dumps({"query": "Browser preference"})
                            if name == "get_memory"
                            else json.dumps(
                                {"reference": peers.retrieval_reference, "offset": 1}
                            )
                            if name == "tool_output_retriever_tool"
                            else json.dumps({"private": "LARGE_TOOL"})
                            if "LARGE_TOOL" in serialized
                            else json.dumps({"private": "LARGE_OPAQUE"})
                            if "LARGE_OPAQUE" in serialized
                            else json.dumps({"extra": None, "雪🌲": False})
                            if name == "current_datetime_tool"
                            and "CLOCK_EXTRA" in serialized
                            else "null"
                            if name == "current_datetime_tool"
                            and "CLOCK_NULL" in serialized
                            else json.dumps(
                                {
                                    "operation": "load_skill",
                                    "skill_name": "fixture-skill",
                                }
                            )
                            if name == "agent_skills_tool"
                            else json.dumps({"private": "PRIVATE_TOOL_ARGUMENT"})
                            if name.endswith("slow_read")
                            else "{}"
                        )
                        if name.startswith("k8s_mcp_server__") and not name.endswith(
                            "__connect"
                        ):
                            arguments = json.dumps(
                                {
                                    "namespace": "fixture",
                                    "name": "api",
                                    **(
                                        {
                                            "private": "K8S_FORBIDDEN"
                                            if scenario == "K8S_BLOCKED"
                                            else "K8S_RPC_ERROR"
                                        }
                                        if scenario in ("K8S_BLOCKED", "K8S_RPC_ERROR")
                                        and name.endswith("__getEvents")
                                        else {}
                                    ),
                                }
                            )
                        if name == "current_datetime_tool" and (
                            scenario == "CONTRACT_BAD_BATCH_ALWAYS"
                            or (scenario == "CONTRACT_REPAIR" and not has_result)
                            or (
                                scenario
                                in (
                                    "CONTRACT_MULTI_REPAIR",
                                    "CONTRACT_LATER_REPAIR",
                                    "CONTRACT_REPEAT_AFTER_PROGRESS",
                                )
                                and result_count in (0, 2)
                            )
                        ):
                            arguments = '{"extra":"PRIVATE_INVALID_ARGUMENT"}'
                        if scenario == "CONTRACT_MULTI_REPAIR" and result_count == 2:
                            arguments = '{"operation":"load_skill"}'
                        if (
                            scenario == "RENDERER_FALLBACK"
                            and name == "briefing_renderer_tool"
                        ):
                            # Both executors must reject the same incomplete object.
                            # Only native preparation decodes JSON inside edition.
                            arguments = json.dumps(
                                {"edition": {"private": "PRIVATE_INVALID_EDITION"}}
                            )
                        if name == "briefing_renderer_tool" and scenario in (
                            "RENDERER_SUCCESS",
                            "RENDERER_WRAPPER",
                            "RENDERER_OPTIONALS",
                            "RENDERER_EXHAUSTED",
                            "RENDERER_AFTER_VALIDATION",
                            "RENDERER_ENCODED",
                            "RENDERER_MISSING_FIELDS",
                            *RENDERER_WIRE_CASES,
                        ):
                            renderer = next(
                                tool for tool in body["tools"] if tool["name"] == name
                            )
                            assert (
                                renderer["parameters"]["properties"]["edition"]["type"]
                                == "object"
                            )
                            edition = json.loads(
                                (
                                    Path(__file__).parent
                                    / "tests/fixtures/daily_summary_dense_edition.json"
                                ).read_text()
                            )
                            if scenario in RENDERER_WIRE_CASES:
                                day = edition["day_ahead"]
                                day["follow_ups"] = [
                                    {
                                        "kind": "conference",
                                        "date": "2026-10-09",
                                        "title": "Conference opening moved",
                                        "body": "The opening session will be in Hall B.",
                                        "sources": [
                                            day["email_calendar"]["source"],
                                            {
                                                "kind": "web",
                                                "url": "https://example.org/program",
                                                "label": "Organizer",
                                            },
                                        ],
                                    }
                                ]
                            if scenario == "RENDERER_OPTIONALS":
                                edition["lead"]["figure"] = None
                                edition["title"] = "REDUNDANT_MASTHEAD"
                                rows = edition["scoreboard"].pop("fantasy")
                                rows[0]["alert"] = None
                                rows[0]["projected_final"] = rows[0].pop("projected")
                                edition["fantasy"] = rows
                            if scenario == "RENDERER_MISSING_FIELDS" and not has_result:
                                del (
                                    edition["policy_version"],
                                    edition["operations_details"],
                                )
                                edition["coverage"] = []
                            if (
                                scenario == "RENDERER_EXHAUSTED"
                                or (
                                    scenario == "RENDERER_WIRE_CORRECTIONS"
                                    and result_count < HTML_ATTEMPTS
                                )
                                or (
                                    scenario == "RENDERER_AFTER_VALIDATION"
                                    and result_count == 1
                                )
                            ):
                                edition["lead"]["dek"] = f"Draft {result_count} TBD"
                            if isinstance(body.get("tool_choice"), dict):
                                if (
                                    scenario == "RENDERER_WIRE_SCHEMA"
                                    and result_count < HTML_ATTEMPTS - 1
                                ):
                                    edition["version"] = edition.pop("format")
                                elif (
                                    scenario == "RENDERER_WIRE_DUPLICATE"
                                    and result_count == 1
                                ):
                                    lead = edition["lead"]
                                    edition["departments"][0]["stories"].insert(
                                        0,
                                        {
                                            "headline": lead["headline"],
                                            "dek": lead["dek"],
                                            "blocks": [
                                                {
                                                    "type": "paragraph",
                                                    "text": "A recap of the same development.",
                                                }
                                            ],
                                            "source": lead["source"],
                                        },
                                    )
                            arguments = json.dumps(
                                {
                                    "edition": json.dumps(edition)
                                    if scenario == "RENDERER_ENCODED"
                                    and peers.encode_edition
                                    else edition
                                }
                            )
                            if scenario == "RENDERER_WRAPPER":
                                # A complete canonical edition inside a noisy call envelope.
                                arguments = json.dumps(
                                    {
                                        "edition": edition,
                                        "metadata": {"label": "DISCARDED_WRAPPER"},
                                    }
                                )
                            if (
                                (
                                    scenario in RENDERER_WIRE_CASES
                                    and not isinstance(body.get("tool_choice"), dict)
                                )
                                or (
                                    scenario == "RENDERER_WIRE_REPAIR"
                                    and round_number <= HTML_ATTEMPTS
                                )
                                or (
                                    scenario == "RENDERER_AFTER_VALIDATION"
                                    and round_number in (3, 4)
                                )
                            ):
                                arguments = '{"edition":{"lead":"UNFINISHED_FIXTURE'
                        if name == "submit_autonomous_result":
                            arguments = json.dumps(
                                {
                                    "outcome": {
                                        "status": "completed",
                                        "summary": "Validated autonomous result.",
                                        "evidence": [
                                            {"description": "Datetime tool completed."}
                                        ],
                                    }
                                }
                            )
                        item = {
                            "type": "function_call",
                            "id": f"fc_{index}",
                            "call_id": "duplicate"
                            if scenario == "CONTRACT_DUPLICATE"
                            else "reused"
                            if scenario == "CONTRACT_REUSED"
                            else f"call_{round_number}_{index}",
                            "name": name,
                            "arguments": "",
                            "status": "in_progress",
                        }
                        self.event(
                            {
                                "type": "response.output_item.added",
                                "output_index": index,
                                "sequence_number": index * 4,
                                "item": item,
                            }
                        )
                        self.event(
                            {
                                "type": "response.function_call_arguments.delta",
                                "output_index": index,
                                "item_id": item["id"],
                                "sequence_number": index * 4 + 1,
                                "delta": arguments,
                            }
                        )
                        item = {
                            **item,
                            "arguments": arguments,
                            "status": "completed",
                        }
                        self.event(
                            {
                                "type": "response.output_item.done",
                                "output_index": index,
                                "sequence_number": index * 4 + 2,
                                "item": item,
                            }
                        )
                        outputs.append(item)
                    text = None
                else:
                    text = (
                        ("First part. " if attempt == 1 else "Recovered final answer.")
                        if scenario
                        in (
                            "STREAM_RECOVER",
                            "STREAM_TRUNCATED",
                            "STREAM_JSON_RECOVER",
                            "STREAM_JSON_SYNTAX",
                        )
                        else ("The real datetime tool completed")
                    )
                    if scenario in KUBERNETES_SEQUENCES:
                        # The model must receive every completed result in order,
                        # including the final verification or explicit blocker.
                        assert result_count == len(KUBERNETES_SEQUENCES[scenario])
                        for operation in KUBERNETES_SEQUENCES[scenario][1:]:
                            assert operation in serialized
                        if scenario == "K8S_BLOCKED":
                            assert "RBAC forbids events" in serialized
                            text = "Unable to finish: cluster RBAC denies event access. No changes made."
                        elif scenario == "K8S_RPC_ERROR":
                            assert "mcp_rpc_error" in serialized
                            assert (
                                "method not allowed for requested resource"
                                in serialized
                            )
                            assert "error_reported" in serialized
                            assert "partial effects" in serialized
                            assert (
                                "MCP call did not return a confirmed result"
                                not in serialized
                            )
                            assert "RPC_PRIVATE_DATA" not in serialized
                            text = "Unable to finish: the server reported method not allowed for requested resource."
                        elif scenario == "K8S_STATUS":
                            text = "Cluster inspected; api needs attention. No changes requested or made."
                        else:
                            assert "verified" in serialized
                            text = "Restarted api in fixture and verified its rollout is healthy."
                    if scenario == "AUTONOMY_OUTPUT":
                        text = '{\n  "summary": "duplicated{\n'
                    if scenario == "DOCUMENT_SEARCH":
                        result = next(
                            item["output"]
                            for item in body["input"]
                            if item.get("type") == "function_call_output"
                        )
                        assert "Synthetic indexed 雪🌲" in result
                        text = "Retrieved indexed document: Synthetic indexed 雪🌲"
                    if scenario == "DOMAIN_SEARCH":
                        result = next(
                            item["output"]
                            for item in reversed(body["input"])
                            if item.get("type") == "function_call_output"
                        )
                        payload = json.loads(result)
                        assert payload["domain"] == "nvidia"
                        assert payload["ranking_status"] == "vector_only"
                        assert (
                            payload["results"][0]["content"] == "Synthetic indexed 雪🌲"
                        )
                        text = "Retrieved domain passage: Synthetic indexed 雪🌲"
                    if scenario == "SKILL_LOAD":
                        text = next(
                            item["output"]
                            for item in reversed(body["input"])
                            if item.get("type") == "function_call_output"
                        )
                        assert "Loaded skill evidence 雪🌲" in text
                        assert "resource.txt" in text
                        assert body["model"] == "fixture"
                    if scenario.startswith("SANDBOX_"):
                        result = next(
                            item["output"]
                            for item in reversed(body["input"])
                            if item.get("type") == "function_call_output"
                        )
                        if scenario == "SANDBOX_PUBLISH":
                            # private backend transport
                            assert "DAEDALUS_SANDBOX_ARTIFACT_REF_V1:" in result
                            assert "/api/session/documentStorage?" in result
                            text = "Published browser artifact: [browser-report.txt](reports/browser-report.txt)"
                        elif scenario == "SANDBOX_READ":
                            assert "Synthetic browser artifact" in result
                            text = "Verified browser artifact contents."
                        else:
                            assert "Conversation workspace persisted: True" in result
                            text = (
                                "Wrote browser artifact to its conversation workspace."
                            )
                    if scenario == "WEB_SEARCH":
                        result = next(
                            item["output"]
                            for item in reversed(body["input"])
                            if item.get("type") == "function_call_output"
                        )
                        payload = json.loads(
                            result.split("<searchresults>", 1)[1].split(
                                "</searchresults>", 1
                            )[0]
                        )
                        assert payload["search_info"]["total_results"] == 2
                        assert payload["queries"] == [
                            "Synthetic browser search",
                            "Synthetic related search",
                        ]
                        text = result
                    if scenario == "NWS_WEATHER":
                        result = next(
                            item["output"]
                            for item in reversed(body["input"])
                            if item.get("type") == "function_call_output"
                        )
                        payload = json.loads(result)
                        assert payload["location"]["city"] == "Synthetic 雪🌲"
                        assert payload["forecast"]["coverage"]["complete"]
                        assert payload["observations"]["observation"][
                            "temperature"
                        ] == {"value": 20, "unitCode": "wmoUnit:degC"}
                        if payload["alerts"]["status"] == "unavailable":
                            assert payload["status"] == "partial"
                            alert = "Alerts are unavailable."
                        else:
                            assert payload["status"] == "ok"
                            assert (
                                payload["alerts"]["items"][0]["headline"]
                                == "Synthetic alert"
                            )
                            alert = "Synthetic alert is active."
                        text = f"Weather for Synthetic 雪🌲: 20 °C. Forecast coverage is complete. {alert}\n\n[NWS forecast]({payload['forecast']['source_url']})"
                    if scenario == "OUTPUT_RETRIEVAL":
                        result = next(
                            item
                            for item in body["input"]
                            if item.get("type") == "function_call_output"
                        )
                        payload = json.loads(result["output"])
                        assert payload["mode"] == "exact_page"
                        assert payload["content"] == peers.retrieval_content[1:]
                        text = "Recovered exact cached output: " + payload["content"]
                    if scenario in ["MEMORY_WRITE", "MEMORY_READ"]:
                        result = next(
                            item["output"]
                            for item in body["input"]
                            if item.get("type") == "function_call_output"
                        )
                        if scenario == "MEMORY_WRITE":
                            assert (
                                result
                                == "Memory added successfully. You can continue. Please respond to the user."
                            )
                            text = "Saved memory through the native tool."
                        else:
                            memories = json.loads(
                                result.removeprefix("Memories as a JSON: \n")
                            )
                            assert memories[0]["text"] == "Browser preference 雪🌲"
                            text = "Recalled memory: " + memories[0]["text"]
                if text:
                    output_index = len(outputs)
                    item = {
                        "type": "message",
                        "id": "msg_fixture",
                        "status": "in_progress",
                        "role": "assistant",
                        "content": [],
                    }
                    self.event(
                        {
                            "type": "response.output_item.added",
                            "output_index": output_index,
                            "sequence_number": 0,
                            "item": item,
                        }
                    )
                    self.event(
                        {
                            "type": "response.output_text.delta",
                            "output_index": output_index,
                            "content_index": 0,
                            "item_id": item["id"],
                            "sequence_number": 1,
                            "delta": text,
                        }
                    )
                    if self.gateway:
                        self.event(
                            {
                                "type": "response.content_part.done",
                                "output_index": output_index,
                                "content_index": 0,
                                "part": {"type": "output_text", "text": text},
                            }
                        )
                    item = {
                        **item,
                        "status": "completed",
                        "content": [
                            {"type": "output_text", "text": text, "annotations": []}
                        ],
                    }
                    self.event(
                        {
                            "type": "response.output_item.done",
                            "output_index": output_index,
                            "sequence_number": 2,
                            "item": item,
                        }
                    )
                    outputs.append(item)
                if (
                    (
                        scenario in ("STREAM_JSON_RECOVER", "STREAM_JSON_SYNTAX")
                        and has_result
                        and attempt == 1
                    )
                    or (scenario == "STREAM_JSON_ALWAYS_FAIL" and has_result)
                    or (
                        scenario == "STREAM_JSON_TOOL_CUT"
                        and not has_result
                        and attempt == 1
                    )
                    or (
                        scenario == "STREAM_JSON_TWICE"
                        and has_result
                        and (result_count > 1 or attempt == 1)
                    )
                ):
                    # Even a valid, completed mutation proposal must be discarded
                    # when a later frame makes the entire response undecodable.
                    self.event(
                        {
                            "type": "response.output_item.done",
                            "output_index": 1,
                            "sequence_number": 3,
                            "item": {
                                "type": "function_call",
                                "id": "fc_unexecuted_write",
                                "call_id": "unexecuted_write",
                                "name": "fixture_mcp__write_item",
                                "arguments": '{"private":"PRIVATE_TOOL_ARGUMENT"}',
                                "status": "completed",
                            },
                        }
                    )
                    if scenario == "STREAM_JSON_SYNTAX":
                        self.wfile.write(b'data: {"type":"PRIVATE_PROVIDER_ERROR",\n\n')
                        self.wfile.flush()
                    else:
                        self.event(
                            {
                                "type": "response.output_text.delta",
                                "output_index": 0,
                                "content_index": 0,
                                "sequence_number": 4,
                                "delta": {"private": "PRIVATE_PROVIDER_ERROR"},
                            }
                        )
                    return
                if (
                    (
                        scenario in ("STREAM_RECOVER", "STREAM_TRUNCATED")
                        and has_result
                        and attempt == 1
                    )
                    or (
                        scenario == "STREAM_TOOL_CUT"
                        and not has_result
                        and attempt == 1
                    )
                    or scenario in ("STREAM_ALWAYS_FAIL", "STREAM_PERMANENT")
                ):
                    if scenario != "STREAM_TRUNCATED":
                        # Exact Switchyard SSE failure shape. A completed item
                        # is not a completed response and must never run tools.
                        self.event(
                            {
                                "type": "error",
                                "error": {
                                    "type": "SwitchyardError",
                                    "message": (
                                        "upstream transport error: error decoding response body"
                                        if scenario != "STREAM_PERMANENT"
                                        else "failed to translate invalid request PRIVATE_PROVIDER_ERROR"
                                    ),
                                },
                            }
                        )
                    return
                incomplete = scenario == "INCOMPLETE"
                response = {
                    "id": "resp_fixture",
                    "object": "response",
                    "created_at": 1,
                    "status": "incomplete" if incomplete else "completed",
                    "error": None,
                    "incomplete_details": {"reason": "max_output_tokens"}
                    if incomplete
                    else None,
                    "instructions": None,
                    "max_output_tokens": None,
                    "model": "fixture",
                    "output": outputs,
                    "tools": [],
                    "usage": {
                        "input_tokens": 1,
                        "output_tokens": 1,
                        "total_tokens": 2,
                        "input_tokens_details": {"cached_tokens": 0},
                        "output_tokens_details": {"reasoning_tokens": 0},
                    },
                }
                if scenario == "DEFERRED_DISCOVERY":
                    # Same run with missing, explicit zero, then a cache hit.
                    details = response["usage"]
                    if result_count == 0:
                        del details["input_tokens_details"]
                    elif result_count == 2:
                        details["input_tokens_details"]["cached_tokens"] = 1
                self.event(
                    {
                        "type": "response.incomplete"
                        if incomplete
                        else "response.completed",
                        "response": response,
                        "sequence_number": 20,
                    }
                )

        return Handler


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def write_report(report, captured_requests, status):
    """Write the model-request capture with its outcome.

    Only the clock's result is nondeterministic. Keep all model requests, tool
    arguments, schemas, errors and affinity IDs; a failed run writes what it
    captured so far so the failing contract can be localized from the evidence.
    """
    requests = json.loads(json.dumps(captured_requests))
    for request in requests:
        clock_calls = {
            item["call_id"]
            for item in request.get("input", [])
            if item.get("type") == "function_call"
            and item.get("name") == "current_datetime_tool"
        }
        for item in request.get("input", []):
            if (
                item.get("type") == "function_call_output"
                and item.get("call_id") in clock_calls
            ):
                value = item.get("output", "")
                # A repair instruction may follow the instant in the same
                # receipt. Keep that instruction in the comparison verbatim.
                item["output"] = re.sub(
                    r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?[+-]\d\d:\d\d(?=\n\n|\Z)",
                    "<clock-instant>",
                    value,
                )
    Path(report).write_text(
        json.dumps({"version": 1, "status": status, "requests": requests}, indent=2)
        + "\n"
    )


def check(
    image=None,
    binary=None,
    redis_image=None,
    preparation="rust",
    report=None,
    autonomy_plan_only=False,
):
    if os.sys.flags.optimize:
        raise RuntimeError("Run runtime contracts without Python optimization")
    docker = shutil.which("docker")
    if (image or redis_image) and not docker:
        raise RuntimeError("Docker is required for image contract checks")
    peers = Peers(encode_edition=preparation == "rust")
    peer_server = ThreadingHTTPServer(("127.0.0.1", 0), peers.handler())
    peer_server.daemon_threads = True
    threading.Thread(target=peer_server.serve_forever, daemon=True).start()
    model_port = peer_server.server_port
    runtime_port, tools_port = free_port(), free_port()
    token = uuid.uuid4().hex
    headers = {"x-daedalus-internal-token": token, "x-user-id": "alice"}
    config = {
        "functions": {"current_datetime_tool": {"_type": "current_datetime"}},
        "function_groups": {
            "fixture_mcp": {
                "_type": "mcp_client",
                "server": {
                    "transport": "streamable-http",
                    "url": f"http://127.0.0.1:{model_port}/mcp",
                },
                "tool_overrides": {
                    name: {"approval_policy": "read_only"}
                    for name in ("slow_read", "next_read", "conflicting_read")
                },
                # These cases check queued calls behind a running one, so the
                # group's read-only tools must not overlap.
                "max_concurrency": 1,
            }
        },
        "llms": {
            "main": {
                "_type": "openai",
                "api_type": "responses",
                "api_key": "PRIVATE_MODEL_CREDENTIAL",
                "base_url": f"http://127.0.0.1:{model_port}/v1",
                "model_name": "daedalus",
                # Existing deployments configure a one-hour model timeout.
                # Exercise actual service startup with that configuration.
                "request_timeout": 3600,
            }
        },
        "workflow": {
            "_type": "daedalus_rust_agent",
            "llm_name": "main",
            "tools": ["current_datetime_tool", "fixture_mcp"],
            "max_iterations": 8,
            "daily_summary_synthesis_retry_timeout_seconds": 1,
            "parallel_tool_calls": True,
            "tool_output_compaction_enabled": bool(redis_image),
            "instructions": "Follow user directions and retain completed tool results.",
        },
    }
    config["function_groups"]["fixture_second"] = config["function_groups"][
        "fixture_mcp"
    ]
    config["workflow"]["tools"].append("fixture_second")
    config["function_groups"]["fixture_deferred"] = {
        **config["function_groups"]["fixture_mcp"],
        "defer_discovery": True,
        "discovery_description": "Read fixture evidence after discovering its tools.",
        "initial_tools": ["slow_read"],
        "include": ["slow_read", "next_read"],
        "tool_overrides": {
            name: {"approval_policy": "read_only"}
            for name in ("slow_read", "next_read")
        },
    }
    config["workflow"]["tools"].append("fixture_deferred")
    # Exercise the shipped Kubernetes exposure/approval policy in both runtime
    # preparation paths. Only transport/auth are replaced by a local fixture;
    # no real cluster, credential or model service is contacted.
    shipped = yaml.safe_load(
        (
            Path(__file__).resolve().parents[1] / "backend/tool-calling-config.yaml"
        ).read_text()
    )
    config["function_groups"]["k8s_mcp_server"] = {
        **shipped["function_groups"]["k8s_mcp_server"],
        "server": {
            "transport": "streamable-http",
            "url": f"http://127.0.0.1:{model_port}/kubernetes-mcp",
            "custom_headers": {
                "Authorization": f"Bearer {MCP_FIXTURE_CREDENTIAL}",
            },
        },
    }
    config["workflow"]["tools"].append("k8s_mcp_server")
    container = None
    redis_container = None
    process = None
    with tempfile.TemporaryDirectory(prefix="daedalus-runtime-http-") as directory:
        root = Path(directory)
        root.chmod(0o755)
        fixture_skills = root / "skills" / "fixture-skill"
        fixture_skills.mkdir(parents=True)
        (fixture_skills / "SKILL.md").write_text(
            "---\nname: fixture-skill\ndescription: Routing fixture\n---\nUse retained evidence and answer.\n"
        )
        config["functions"]["agent_skills_tool"] = {
            "_type": "agent_skills",
            "skills_directory": "/fixture-skills" if image else str(root / "skills"),
            "enabled_operations": ["list_skills", "load_skill"],
        }
        config["workflow"]["tools"].append("agent_skills_tool")
        shutil.copytree(
            Path(__file__).resolve().parent.parent / "skills" / "daily-summary",
            root / "skills" / "daily-summary",
        )
        config["functions"]["briefing_renderer_tool"] = {
            "_type": "briefing_renderer",
            "sandbox_tool": "current_datetime_tool",
            "skill_directory": "/fixture-skills/daily-summary"
            if image
            else str(root / "skills" / "daily-summary"),
        }
        # Include a Python-owned schema in ordinary planning. A native-only
        # catalogue bypasses the internal HTTP request and misses framing bugs.
        config["workflow"]["tools"].append("briefing_renderer_tool")
        config["workflow"]["daily_summary_tools"] = [
            "current_datetime_tool",
            "briefing_renderer_tool",
            "fixture_mcp",
        ]
        config["workflow"]["daily_summary_final_tools"] = ["briefing_renderer_tool"]
        levels = ("max", "xhigh", "high", "medium", "low", "instant")
        config["workflow"]["model_profiles"] = list(levels)
        path = root / "config.yaml"
        path.write_text(yaml.safe_dump(config))
        path.chmod(0o644)
        env = {
            "DAEDALUS_COMPAT_MODEL_ENABLED": "false" if autonomy_plan_only else "true",
            # Stale overrides must not change the prepared model or connection.
            "DAEDALUS_COMPAT_MODEL_NAME": "daedalus/max",
            "DAEDALUS_PREPARATION": preparation,
            "DAEDALUS_AUTHORIZATION": "rust" if preparation == "rust" else "python",
            "DAEDALUS_INTERNAL_API_TOKEN": f"  {token}  ",
            "DAEDALUS_MEMORY_MODE": "disabled",
            "DAEDALUS_PORT": str(runtime_port),
            "DAEDALUS_TOOLS_PORT": str(tools_port),
            "REDIS_URL": "redis://127.0.0.1:1",
            "AUTONOMOUS_LLM_MODEL_BASE_URL": "http://127.0.0.1:1/v1",
            "AUTONOMOUS_LLM_MODEL_API_KEY": "PRIVATE_AUTONOMOUS_CREDENTIAL",
            "AUTONOMOUS_LLM_MODEL_MODEL": "daedalus/max",
            "IMAGE_GENERATION_API_KEY": "PRIVATE_IMAGE_CREDENTIAL",
            "IMAGE_GENERATION_MODEL": "gpt-image-2.6-sunburst",
            "IMAGE_GENERATION_BASE_URL": f"http://127.0.0.1:{model_port}/v1",
            "IMAGE_PROMPT_API_KEY": "PRIVATE_IMAGE_CREDENTIAL",
            "IMAGE_PROMPT_MODEL": "fixture/image-planner",
            "IMAGE_PROMPT_BASE_URL": f"http://127.0.0.1:{model_port}/v1",
            "IMAGE_AUGMENTATION_API_KEY": "PRIVATE_IMAGE_CREDENTIAL",
            "IMAGE_AUGMENTATION_MODEL": "gpt-image-2.6-sunburst",
            "IMAGE_AUGMENTATION_BASE_URL": f"http://127.0.0.1:{model_port}/v1",
            "C2PA_SIGNING_MODE": "off",
        }
        # Exercise the container default and the machine-readable opt-out.
        if preparation == "python":
            env["LOG_FORMAT"] = "json"
        log = (root / "runtime.log").open("w+")
        try:
            if redis_image:
                redis_container = "daedalus-runtime-redis-" + uuid.uuid4().hex[:10]
                redis_port = free_port()
                subprocess.run(  # nosec B603 - fixed fixture argv, no shell
                    [
                        docker,
                        "run",
                        "-d",
                        "--rm",
                        "--name",
                        redis_container,
                        "--network",
                        "host",
                        "--entrypoint",
                        "redis-server",
                        redis_image,
                        "--bind",
                        "127.0.0.1",
                        "--port",
                        str(redis_port),
                        "--save",
                        "",
                        "--appendonly",
                        "no",
                        "--loadmodule",
                        "/opt/redis-stack/lib/rejson.so",
                    ],
                    stdout=subprocess.DEVNULL,
                    check=True,
                )

                def redis_command(*arguments):
                    return subprocess.check_output(  # nosec B603 - fixed fixture argv, no shell
                        [
                            docker,
                            "exec",
                            redis_container,
                            "redis-cli",
                            "--raw",
                            "-p",
                            str(redis_port),
                            *arguments,
                        ],
                        text=True,
                        timeout=5,
                    ).strip()

                for _ in range(50):
                    if redis_command("PING") == "PONG":
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("Disposable Redis did not start")
                env["REDIS_URL"] = f"redis://127.0.0.1:{redis_port}"
            if image:
                container = "daedalus-runtime-check-" + uuid.uuid4().hex[:10]
                command = [
                    docker,
                    "run",
                    "--rm",
                    "--name",
                    container,
                    "--network",
                    "host",
                    "--read-only",
                    "--tmpfs",
                    "/tmp",  # nosec B108 - isolated container tmpfs, no host file
                    "-v",
                    f"{path}:/workspace/config.yaml:ro",
                    "-v",
                    f"{root / 'skills'}:/fixture-skills:ro",
                ]
                for key, value in env.items():
                    command += ["-e", f"{key}={value}"]
                command.append(image)
            else:
                command = [
                    os.sys.executable,
                    str(Path(__file__).with_name("entrypoint.py")),
                ]
                env.update(
                    DAEDALUS_CONFIG_FILE=str(path),
                    DAEDALUS_RUNTIME_BINARY=str(Path(binary).resolve()),
                    LOG_FORMAT=env.get("LOG_FORMAT", "console"),
                )
            process = subprocess.Popen(  # nosec B603 - fixed fixture argv, no shell
                command,
                stdout=log,
                stderr=log,
                env={
                    **os.environ,
                    **env,
                    "PYTHONPATH": str(Path(__file__).parent.resolve()),
                },
            )
            base = f"http://127.0.0.1:{runtime_port}"
            with httpx.Client(timeout=30, trust_env=False) as client:
                deadline = time.monotonic() + 120
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("Runtime exited during startup")
                    try:
                        if client.get(base + "/health").is_success:
                            break
                    except httpx.TransportError:
                        pass
                    if time.monotonic() > deadline:
                        raise RuntimeError("Runtime startup timed out")
                    time.sleep(0.1)
                assert (
                    client.post(
                        base + "/v1/chat/completions", json={"messages": []}
                    ).status_code
                    == 401
                )
                assert (
                    client.post(
                        base + "/runtime/prepare", headers=headers, json={}
                    ).status_code
                    == 404
                )

                plan_url = base + "/internal/autonomy/plan"
                assert client.post(plan_url, json={}).status_code == 401
                if preparation == "rust":
                    assert (
                        client.post(plan_url, headers=headers, json={}).status_code
                        == 400
                    )
                    before = len(peers.calls)
                    planned = client.post(
                        plan_url,
                        headers=headers,
                        json={
                            "instructions": "Use Go Steelers! on Sundays, Mondays and Thursdays from September through February.",
                            "context": {"settings": {}},
                            "tools": [{"type": "function", "name": "write_item"}],
                        },
                    )
                    assert planned.status_code == 200, planned.text
                    assert planned.headers["content-type"].startswith(
                        "text/event-stream"
                    )
                    event = json.loads(
                        next(
                            line[6:]
                            for line in planned.text.splitlines()
                            if line.startswith("data: {")
                        )
                    )
                    assert (
                        json.loads(event["choices"][0]["delta"]["content"])["type"]
                        == "clarify"
                    )
                    assert "data: [DONE]" in planned.text
                    sent = peers.autonomy_plans[-1]
                    planner_context = json.loads(sent["messages"][1]["content"])
                    capabilities = planner_context["capabilities"]
                    assert any(
                        tool["name"] == "current_datetime_tool" for tool in capabilities
                    )
                    assert any(
                        tool["name"] == "briefing_renderer_tool"
                        for tool in capabilities
                    ), "Planning omitted the Python-owned tool catalogue"
                    assert not any(
                        tool["name"] == "write_item" for tool in capabilities
                    )
                    capability_url = base + "/internal/autonomy/capabilities"
                    assert client.get(capability_url).status_code == 401
                    available = client.get(capability_url, headers=headers)
                    assert available.status_code == 200
                    assert "current_datetime_tool" in available.json()["tools"]
                    assert "tools" not in sent and "tool_choice" not in sent
                    assert sent["stream"] is True and sent["store"] is False
                    assert sent["model"] == "daedalus"
                    assert len(peers.calls) == before, "Preview executed a tool"
                    # A personal scope can remove capabilities, never introduce one.
                    personal = {
                        "instructions": "Check the time each hour.",
                        "context": {},
                        "personal_tools": ["current_datetime_tool", "not_installed"],
                    }
                    response = client.post(plan_url, headers=headers, json=personal)
                    assert response.status_code == 200
                    scoped = peers.autonomy_plans[-1]
                    sent_tools = json.loads(scoped["messages"][1]["content"])[
                        "capabilities"
                    ]
                    assert [tool["name"] for tool in sent_tools] == [
                        "current_datetime_tool"
                    ], "Personal preview included a tool outside the account scope"
                    assert "custom automations only" in scoped["messages"][0]["content"]
                    assert "tools" not in scoped and "tool_choice" not in scoped
                    assert len(peers.calls) == before
                    count = len(peers.autonomy_plans)
                    for invalid in [None, [], "*", [1]]:
                        personal["personal_tools"] = invalid
                        response = client.post(plan_url, headers=headers, json=personal)
                        assert response.status_code == 400
                    assert len(peers.autonomy_plans) == count
                    if autonomy_plan_only:
                        assert (
                            client.post(
                                base + "/internal/model/chat/completions",
                                headers=headers,
                                json={"model": "daedalus-model"},
                            ).status_code
                            == 404
                        )
                        print(
                            "Autonomy planning passed with public model compatibility disabled; authenticated, tool-free, and stateless."
                        )
                        return
                else:
                    assert (
                        client.post(
                            plan_url,
                            headers=headers,
                            json={"instructions": "Test", "context": {}},
                        ).status_code
                        == 503
                    )

                if preparation == "rust":
                    for endpoint in ("chat/completions", "responses"):
                        direct_url = base + "/internal/model/" + endpoint
                        assert client.post(direct_url, json={}).status_code == 401
                        function = {
                            "name": "record_fact",
                            "parameters": {
                                "type": "object",
                                "properties": {"fact": {"type": "string"}},
                                "required": ["fact"],
                                "additionalProperties": False,
                            },
                            "strict": True,
                        }
                        history = [
                            {"role": "system", "content": "Preserve verified facts."},
                            {
                                "role": "assistant",
                                "content": "The verified identifier is A-17.",
                            },
                            {"role": "user", "content": "Record that identifier."},
                        ]
                        direct_body = {
                            "model": "daedalus-model",
                            "metadata": {"direct_contract": "true"},
                            "parallel_tool_calls": False,
                        }
                        if endpoint == "responses":
                            direct_body.update(
                                input=[
                                    *history,
                                    {
                                        "type": "function_call",
                                        "name": "lookup",
                                        "call_id": "call_old",
                                        "arguments": "{}",
                                    },
                                    {
                                        "type": "function_call_output",
                                        "call_id": "call_old",
                                        "output": '{"fact":"A-17"}',
                                    },
                                ],
                                tools=[{"type": "function", **function}],
                                tool_choice={
                                    "type": "function",
                                    "name": function["name"],
                                },
                                text={
                                    "format": {
                                        "type": "json_schema",
                                        "name": "fact",
                                        "strict": True,
                                        "schema": function["parameters"],
                                    }
                                },
                                max_output_tokens=32,
                            )
                        else:
                            direct_body.update(
                                messages=[
                                    *history,
                                    {
                                        "role": "assistant",
                                        "content": None,
                                        "tool_calls": [
                                            {
                                                "id": "call_old",
                                                "type": "function",
                                                "function": {
                                                    "name": "lookup",
                                                    "arguments": "{}",
                                                },
                                            }
                                        ],
                                    },
                                    {
                                        "role": "tool",
                                        "tool_call_id": "call_old",
                                        "content": '{"fact":"A-17"}',
                                    },
                                ],
                                tools=[{"type": "function", "function": function}],
                                tool_choice={
                                    "type": "function",
                                    "function": {"name": function["name"]},
                                },
                                response_format={
                                    "type": "json_schema",
                                    "json_schema": {
                                        "name": "fact",
                                        "strict": True,
                                        "schema": function["parameters"],
                                    },
                                },
                                max_completion_tokens=32,
                            )
                        result = client.post(
                            direct_url, headers=headers, json=direct_body
                        )
                        assert result.status_code == 200, result.text
                        assert result.headers["content-type"].startswith(
                            "text/event-stream"
                        )
                        assert "data: [DONE]" in result.text
                        assert peers.direct_requests[-1] == (
                            "/v1/" + endpoint,
                            {
                                **direct_body,
                                "model": config["llms"]["main"]["model_name"],
                                "store": False,
                                "stream": True,
                            },
                        )
                        for rejected in (
                            {"previous_response_id": "foreign"},
                            {"store": True},
                            {"tools": [{"type": "web_search"}]},
                            {"input": [{"type": "item_reference", "id": "foreign"}]},
                            {
                                "messages": [
                                    {
                                        "role": "user",
                                        "content": [
                                            {
                                                "type": "file",
                                                "file": {"file_id": "foreign"},
                                            }
                                        ],
                                    }
                                ]
                            },
                        ):
                            before = len(peers.direct_requests)
                            result = client.post(
                                direct_url,
                                headers=headers,
                                json={**direct_body, **rejected},
                            )
                            assert result.status_code == 400
                            assert len(peers.direct_requests) == before
                        result = client.post(
                            direct_url,
                            headers=headers,
                            json={**direct_body, "stream": True},
                        )
                        assert result.status_code == 200
                        assert result.text.endswith("data: [DONE]\n\n")
                        assert '"finish_reason":"length"' in result.text
                        result = client.post(
                            direct_url,
                            headers=headers,
                            json={
                                **direct_body,
                                "metadata": {
                                    "direct_contract": "true",
                                    "ignore_controls": "true",
                                },
                            },
                        )
                        assert result.status_code == 502
                        assert "ignored request controls" in result.text
                    assert (
                        not peers.calls
                    ), "Direct inference must not execute internal tools"

                def chat(
                    scenario,
                    run,
                    props=None,
                    conversation=None,
                    extra_headers=None,
                    tool_choice=None,
                    autonomy_output_schema=None,
                ):
                    response = client.post(
                        base + "/v1/chat/completions",
                        headers={
                            **headers,
                            "x-daedalus-request-id": run,
                            "x-conversation-id": conversation or run,
                            **(extra_headers or {}),
                        },
                        json={
                            "stream": True,
                            "tool_choice": tool_choice,
                            "additional_props": props or {},
                            "messages": [{"role": "user", "content": scenario}],
                            **(
                                {
                                    "autonomy_task": {
                                        "id": run,
                                        "kind": "calendar_discovery",
                                        "max_tool_calls": 40,
                                    }
                                }
                                if (extra_headers or {}).get(
                                    "x-daedalus-execution-scope"
                                )
                                == "autonomy"
                                else {}
                            ),
                            **(
                                {"autonomy_output_schema": autonomy_output_schema}
                                if autonomy_output_schema is not None
                                else {}
                            ),
                        },
                    )
                    assert response.status_code == 200, response.status_code
                    return response.text

                answer = chat("BASIC PRIVATE_PROMPT", "basic-run")
                assert "The real datetime tool completed" in answer, answer
                assert "Function Complete: current_datetime_tool" in answer
                assert not peers.calls
                affinity = peers.requests[0]["user"]
                assert re.fullmatch(r"[0-9a-f]{64}", affinity)
                assert all(request["user"] == affinity for request in peers.requests)
                before = len(peers.requests)
                chat("BASIC PRIVATE_PROMPT", "basic-followup", conversation="basic-run")
                assert all(
                    request["user"] == affinity for request in peers.requests[before:]
                )
                before = len(peers.requests)
                deferred = chat("DEFERRED_DISCOVERY", "discovery-run")
                requests = peers.requests[before:]
                assert requests[0]["user"] != affinity
                assert all(
                    request["user"] == requests[0]["user"] for request in requests
                )
                assert "The real datetime tool completed" in deferred
                assert "Function Complete: fixture_deferred__connect" in deferred
                assert "Function Complete: fixture_deferred__next_read" in deferred
                initial_names = {tool["name"] for tool in requests[0]["tools"]}
                connected_names = {tool["name"] for tool in requests[1]["tools"]}
                discovery = next(
                    tool
                    for tool in requests[0]["tools"]
                    if tool["name"] == "fixture_deferred__connect"
                )
                assert "fixture_deferred__next_read" in discovery["description"]
                assert "fixture_deferred__write_item" not in discovery["description"]
                assert "fixture_deferred__connect" in initial_names
                assert "fixture_deferred__slow_read" in initial_names
                assert "fixture_deferred__next_read" not in initial_names
                assert initial_names <= connected_names
                assert len(connected_names) == len(requests[1]["tools"])
                assert "fixture_deferred__next_read" in connected_names
                assert "fixture_deferred__write_item" not in connected_names
                assert len(requests) == 3 and peers.calls == ["next_read"]
                peers.calls.clear()
                before = len(peers.requests)
                required = chat(
                    "DEFERRED_REQUIRED",
                    "discovery-required",
                    tool_choice={
                        "type": "function",
                        "function": {"name": "fixture_deferred__next_read"},
                    },
                )
                assert '"finish_reason":"stop"' in required, required
                assert "Function Complete: fixture_deferred__next_read" in required
                assert peers.calls == ["next_read"], peers.calls
                names = {tool["name"] for tool in peers.requests[before]["tools"]}
                assert names == {"fixture_deferred__next_read"}, names
                peers.calls.clear()
                invalid_clock = chat("CLOCK_EXTRA", "clock-extra-run")
                assert "The real datetime tool completed" in invalid_clock
                correction = peers.requests[-1]
                assert "invalid_tool_batch" in json.dumps(correction)
                # Correction guidance rides inside the rejected call's result:
                # the gateway sees a tool continuation, never a new user turn
                # it would classify again and possibly route elsewhere.
                assert "Invalid calls did not run" in json.dumps(
                    [
                        item
                        for item in correction["input"]
                        if item.get("type") == "function_call_output"
                    ]
                )
                user_turns = [
                    item for item in correction["input"] if item.get("role") == "user"
                ]
                assert len(user_turns) == 1, user_turns
                assert "Invalid calls did not run" not in json.dumps(user_turns)
                assert correction["input"][-1]["type"] == "function_call_output"
                invalid_clock = chat("CLOCK_NULL", "clock-null-run")
                assert "Function Start:" not in invalid_clock
                for scenario in ("CONTRACT_REPAIR", "CONTRACT_UNKNOWN"):
                    peers.calls.clear()
                    answer = chat(scenario, scenario.lower())
                    assert "Function Complete: current_datetime_tool" in answer, answer
                    assert peers.calls == (
                        ["next_read"] if scenario == "CONTRACT_REPAIR" else []
                    ), peers.calls
                peers.calls.clear()
                before = len(peers.requests)
                answer = chat("CONTRACT_UNAVAILABLE", "unavailable-handoff")
                assert "Can you share the confirmation?" in answer, answer
                assert "Function Start:" not in answer and not peers.calls, answer
                assert len(peers.requests) - before == 3
                assert "use fixture_deferred__connect" in json.dumps(
                    peers.requests[before + 1]["input"]
                )
                assert peers.requests[-1]["input"][-1]["type"] == "function_call_output"
                for scenario in ("CONTRACT_MULTI_REPAIR", "CONTRACT_LATER_REPAIR"):
                    before = len(peers.requests)
                    answer = chat(scenario, scenario.lower())
                    assert '"finish_reason":"stop"' in answer, answer
                    assert answer.count("Function Complete:") == 2, answer
                    assert len(peers.requests) - before == 5
                    assert not peers.calls
                answer = chat("CONTRACT_REPEAT_AFTER_PROGRESS", "repeated-validation")
                assert '"finish_reason":"stop"' in answer, answer
                assert peers.calls == ["next_read"], peers.calls
                assert "current_datetime_tool" not in {
                    tool["name"] for tool in peers.requests[-1].get("tools", [])
                }
                peers.calls.clear()
                answer = chat("CONTRACT_BAD_BATCH_ALWAYS", "invalid-batch")
                assert '"finish_reason":"stop"' in answer, answer
                # valid sibling executes once
                assert peers.calls == ["next_read"], peers.calls
                assert "Function Start: current_datetime_tool" not in answer
                peers.calls.clear()
                answer = chat("CONTRACT_DUPLICATE", "duplicate-calls")
                assert "Invalid or repeated tool call ID" in answer, answer
                assert "Function Start:" not in answer and not peers.calls, answer
                answer = chat("CONTRACT_REUSED", "reused-call")
                assert "Invalid or repeated tool call ID" in answer, answer
                assert peers.calls == ["next_read"], peers.calls
                peers.calls.clear()
                for index, choice in enumerate(
                    (
                        "required",
                        {
                            "type": "function",
                            "function": {"name": "current_datetime_tool"},
                        },
                    )
                ):
                    answer = chat(
                        "REQUIRED_MISSING",
                        f"required-missing-{index}",
                        tool_choice=choice,
                    )
                    assert (
                        "Required tool did not complete successfully" in answer
                    ), answer
                    assert "UNSUPPORTED_CLAIM_WITHOUT_TOOL" not in answer, answer
                    assert peers.requests[-1]["tool_choice"] != "auto"
                answer = chat(
                    "REQUIRED_RECOVER", "required-recover", tool_choice="required"
                )
                assert "UNSUPPORTED_CLAIM_WITHOUT_TOOL" not in answer, answer
                assert "Function Complete: current_datetime_tool" in answer, answer
                assert "The real datetime tool completed" in answer, answer
                before = len(peers.requests)
                answer = chat(
                    "OMITTED_TOOL_RECOVER Call current_datetime_tool with no arguments.",
                    "omitted-tool-recover",
                )
                assert "UNSUPPORTED_CLAIM_WITHOUT_TOOL" not in answer, answer
                assert "Function Complete: current_datetime_tool" in answer, answer
                assert "The real datetime tool completed" in answer, answer
                assert len(peers.requests) - before == 3
                assert all(
                    request["tool_choice"] == "auto"
                    for request in peers.requests[before:]
                )  # evidence review never forces permission or execution
                assert "UNSUPPORTED_CLAIM_WITHOUT_TOOL" not in json.dumps(
                    peers.requests[before + 1]
                )  # do not reinforce an unverified proposed answer
                answer = chat("BASIC", "tools-disabled", tool_choice="none")
                assert "Function Start:" not in answer and not peers.calls, answer
                before = len(peers.requests)
                answer = chat(
                    "BASIC Call current_datetime_tool with no arguments.",
                    "named-clock-menu",
                )
                first_names = {tool["name"] for tool in peers.requests[before]["tools"]}
                assert first_names == {
                    "current_datetime_tool",
                    "agent_skills_tool",
                }, first_names
                assert "Function Complete: current_datetime_tool" in answer, answer
                assert len(peers.requests[before + 1]["tools"]) > len(first_names)
                before = len(peers.requests)
                answer = chat(
                    "TEXT_ONLY Explain current_datetime_tool without calling any tools.",
                    "named-clock-explanation",
                )
                assert "Function Start:" not in answer, answer
                assert len(peers.requests) - before == 2
                assert answer.count("Synthetic text response") == 1
                assert all(
                    request["tool_choice"] == "auto"
                    for request in peers.requests[before:]
                )
                before = len(peers.requests)
                peers.calls.clear()
                answer = chat(
                    "CONTRACT_REPAIR Call fixture_mcp__next_read and another capability if needed.",
                    "menu-recovery",
                )
                assert "current_datetime_tool" not in {
                    tool["name"] for tool in peers.requests[before]["tools"]
                }
                assert "invalid_tool_batch" in json.dumps(peers.requests[before + 1])
                assert "current_datetime_tool" in {
                    tool["name"] for tool in peers.requests[before + 1]["tools"]
                }
                assert "Function Complete: current_datetime_tool" in answer, answer
                assert peers.calls == ["next_read"], peers.calls
                peers.calls.clear()
                gateway = chat("GATEWAY", "gateway-run")
                assert gateway.count("The real datetime tool completed") == 1, gateway
                assert "Function Complete: current_datetime_tool" in gateway
                assert '"finish_reason":"stop"' in gateway, gateway
                gateway_incomplete = chat(
                    "GATEWAY_INCOMPLETE", "gateway-incomplete-run"
                )
                assert (
                    "Model response did not complete" in gateway_incomplete
                ), gateway_incomplete
                assert "Function Start:" not in gateway_incomplete
                for retired in ("default", "deep", "deep_max", "none"):
                    before = len(peers.requests)
                    rejected = chat(
                        "SKILL_ROUTE", "retired-" + retired, {"model_profile": retired}
                    )
                    assert '"finish_reason":"error"' in rejected
                    assert "Function Start:" not in rejected
                    assert len(peers.requests) == before
                for profile, expected in [
                    (None, ["daedalus"] * 2),
                    *[(level, [f"daedalus/{level}"] * 2) for level in levels],
                ]:
                    before = len(peers.requests)
                    assert "The real datetime tool completed" in chat(
                        "SKILL_ROUTE",
                        "route-" + str(profile),
                        {"model_profile": profile} if profile else None,
                    )
                    assert [
                        request["model"] for request in peers.requests[before:]
                    ] == expected
                for profile in (None, "max"):
                    before = len(peers.requests)
                    response = chat(
                        "SKILL_ROUTE",
                        "autonomy-" + str(profile),
                        {"model_profile": profile} if profile else None,
                        extra_headers={"x-daedalus-execution-scope": "autonomy"},
                    )
                    assert "The real datetime tool completed" in response
                    assert [
                        request["model"] for request in peers.requests[before:]
                    ] == ["daedalus/autonomy"] * 2
                output_schema = {
                    "type": "object",
                    "properties": {
                        "outcome": {
                            "type": "object",
                            "properties": {
                                "status": {"const": "completed"},
                                "summary": {"type": "string"},
                                "evidence": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "description": {"type": "string"}
                                        },
                                        "required": ["description"],
                                        "additionalProperties": False,
                                    },
                                },
                            },
                            "required": ["status", "summary", "evidence"],
                            "additionalProperties": False,
                        }
                    },
                    "required": ["outcome"],
                    "additionalProperties": False,
                }
                before = len(peers.requests)
                response = chat(
                    "AUTONOMY_OUTPUT",
                    "autonomy-output",
                    extra_headers={"x-daedalus-execution-scope": "autonomy"},
                    autonomy_output_schema=output_schema,
                )
                visible = "".join(
                    choice.get("delta", {}).get("content", "")
                    for line in response.splitlines()
                    if line.startswith("data: ") and line != "data: [DONE]"
                    for choice in json.loads(line[6:]).get("choices", [])
                )
                published = json.loads(visible)
                assert published["outcome"]["summary"] == "Validated autonomous result."
                assert published["outcome"]["status"] == "completed"
                assert (
                    published["outcome"]["evidence"][0]["description"]
                    == "Datetime tool completed."
                )
                assert len(peers.requests) - before == 3
                assert response.count("Function Start: current_datetime_tool") == 1
                before = len(peers.requests)
                # Interactive requests cannot enable the completion contract;
                # the route rejects them before admission or a model request.
                rejected = client.post(
                    base + "/v1/chat/completions",
                    headers={
                        **headers,
                        "x-daedalus-request-id": "interactive-output-schema",
                    },
                    json={
                        "stream": True,
                        "messages": [{"role": "user", "content": "AUTONOMY_OUTPUT"}],
                        "autonomy_output_schema": output_schema,
                    },
                )
                assert rejected.status_code == 400, rejected.status_code
                assert len(peers.requests) == before
                conflict = chat("POLICY_CONFLICT", "policy-conflict-run")
                assert "read-only policy conflicts" in conflict
                assert "The real datetime tool completed" in conflict
                assert "mcp_approval_required" not in conflict
                assert "conflicting_read" not in peers.calls
                for scenario, expected in (
                    ("K8S_REPAIR", "Restarted api in fixture and verified"),
                    ("K8S_STATUS", "No changes requested or made"),
                    ("K8S_BLOCKED", "cluster RBAC denies event access"),
                    ("K8S_RPC_ERROR", "the server reported method not allowed"),
                ):
                    peers.calls.clear()
                    before = len(peers.requests)
                    answer = chat(scenario, scenario.lower())
                    assert expected in answer, answer
                    assert '"finish_reason":"stop"' in answer, answer
                    assert "mcp_approval_required" not in answer
                    assert "daedalus-mcp-approval:" not in answer
                    assert "Approved operation completed:" not in answer
                    assert peers.calls == KUBERNETES_SEQUENCES[scenario][1:]
                    requests = peers.requests[before:]
                    assert MCP_FIXTURE_CREDENTIAL not in answer
                    assert MCP_FIXTURE_CREDENTIAL not in json.dumps(requests)
                    assert "[redacted]" in json.dumps(requests[-1]["input"])
                    if scenario == "K8S_STATUS":
                        # Preserve both representations in the activity stream.
                        # Only the model's copy drops the duplicate text.
                        assert answer.count("FixtureReadinessEvent") == 2
                        assert (
                            json.dumps(requests[-1]["input"]).count(
                                "FixtureReadinessEvent"
                            )
                            == 1
                        )
                    assert len(requests) == len(KUBERNETES_SEQUENCES[scenario]) + 1
                    assert len({request["user"] for request in requests}) == 1
                peers.calls.clear()
                before = len(peers.requests)
                rendered = chat(
                    "Run my daily briefing. RENDERER_SUCCESS", "renderer-success"
                )
                assert '"finish_reason":"stop"' in rendered, rendered
                assert (
                    "```html" in rendered and "<!doctype html>" in rendered.lower()
                ), rendered
                assert "Function Complete: briefing_renderer_tool" in rendered, rendered
                assert len(peers.requests) == before + 1
                before = len(peers.requests)
                wrapped = chat(
                    "Run my daily briefing. RENDERER_WRAPPER", "renderer-wrapper"
                )
                assert len(peers.requests) == before + 1
                assert wrapped.count("Function Start: briefing_renderer_tool") == 1
                assert "<!doctype html>" in wrapped.lower()
                assert "DISCARDED_WRAPPER" not in wrapped
                before = len(peers.requests)
                optional = chat(
                    "Run my daily briefing. RENDERER_OPTIONALS", "renderer-optionals"
                )
                assert len(peers.requests) == before + 1
                assert optional.count("Function Start: briefing_renderer_tool") == 1
                assert (
                    "<!doctype html>" in optional.lower()
                    and "</html>" in optional.lower()
                )
                assert "REDUNDANT_MASTHEAD" not in optional
                assert "Example League A" in optional and "Example League B" in optional
                assert "108–107" in optional and "Fill the open RB slot" in optional
                before = len(peers.requests)
                corrected = chat(
                    "Run my daily briefing. RENDERER_MISSING_FIELDS",
                    "renderer-missing-fields",
                )
                assert '"finish_reason":"stop"' in corrected
                assert "<!doctype html>" in corrected.lower()
                assert corrected.count("Function Start: briefing_renderer_tool") == 1
                assert len(peers.requests) == before + 2
                continuation = peers.requests[-1]["input"]
                proposal = next(
                    i for i in continuation if i.get("type") == "function_call"
                )
                receipt = next(
                    i for i in continuation if i.get("type") == "function_call_output"
                )
                assert receipt["call_id"] == proposal["call_id"]
                rejection = json.loads(receipt["output"])
                assert rejection["executed"] is False
                detail = rejection["detail"]
                assert detail.count("/edition/required") == 1
                assert 'missing ["policy_version","operations_details"]' in detail
                assert "minItems" in detail
                for scenario in RENDERER_WIRE_CASES:
                    before = len(peers.requests)
                    repaired = chat(
                        f"Run my daily briefing. {scenario}", scenario.lower()
                    )
                    assert '"finish_reason":"stop"' in repaired
                    assert (
                        "```html" in repaired and "<!doctype html>" in repaired.lower()
                    ), scenario
                    assert (
                        repaired.count("Function Complete: current_datetime_tool") == 1
                    )
                    assert "Conference opening moved" in repaired
                    assert (
                        "Next game (ET)" in repaired and "Projected final" in repaired
                    )
                    executions = {
                        "RENDERER_WIRE_DUPLICATE": 2,
                        "RENDERER_WIRE_CORRECTIONS": HTML_ATTEMPTS,
                    }.get(scenario, 1)
                    assert (
                        repaired.count("Function Start: briefing_renderer_tool")
                        == executions
                    )
                    repairs = peers.requests[before + 2 :]
                    assert all(
                        request["parallel_tool_calls"] is True
                        for request in peers.requests[before : before + 2]
                    )
                    rejected = (
                        HTML_ATTEMPTS - 2
                        if scenario in ("RENDERER_WIRE_REPAIR", "RENDERER_WIRE_SCHEMA")
                        else 0
                    )
                    assert len(repairs) == executions + rejected
                    assert "UNFINISHED_FIXTURE" not in json.dumps(repairs) + repaired
                    for repair in repairs:
                        assert [tool["name"] for tool in repair["tools"]] == [
                            "briefing_renderer_tool"
                        ]
                        assert repair["tool_choice"]["name"] == "briefing_renderer_tool"
                        assert repair["parallel_tool_calls"] is False
                    for index, repair in enumerate(repairs[1:]):
                        continuation = repair["input"]
                        if scenario == "RENDERER_WIRE_REPAIR":
                            assert not any(
                                item.get("name") == "briefing_renderer_tool"
                                for item in continuation
                            )
                            continue
                        renderer_id = next(
                            item["call_id"]
                            for item in reversed(continuation)
                            if item.get("type") == "function_call"
                            and item["name"] == "briefing_renderer_tool"
                        )
                        rejection = next(
                            json.loads(item["output"])
                            for item in continuation
                            if item.get("type") == "function_call_output"
                            and item["call_id"] == renderer_id
                        )
                        if scenario == "RENDERER_WIRE_SCHEMA":
                            assert rejection["executed"] is False
                            assert 'missing ["format"]' in rejection["detail"]
                            assert "additionalProperties" in rejection["detail"]
                        else:
                            feedback = json.loads(rejection["content"])
                            assert (
                                feedback["attempts_remaining"]
                                == HTML_ATTEMPTS - 1 - index
                            )
                            expected = (
                                "edition.lead.dek contains TBD"
                                if scenario == "RENDERER_WIRE_CORRECTIONS"
                                else "duplicates edition.lead"
                            )
                            assert any(
                                expected in error for error in feedback["errors"]
                            )
                # A rejected draft followed by two unreadable repairs should
                # keep the validation feedback and still deliver the next draft.
                before = len(peers.requests)
                recovered = chat(
                    "Run my daily briefing. RENDERER_AFTER_VALIDATION",
                    "renderer-after-validation",
                )
                assert "</html>" in recovered.lower()
                assert recovered.count("Function Start: briefing_renderer_tool") == 2
                assert recovered.count("Function Start: current_datetime_tool") == 1
                assert len(peers.requests) == before + 5
                for repair in peers.requests[before + 3 :]:
                    assert repair["tool_choice"]["name"] == "briefing_renderer_tool"
                    assert repair["parallel_tool_calls"] is False
                    assert "edition.lead.dek contains TBD" in json.dumps(
                        repair["input"]
                    )
                    assert "UNFINISHED_FIXTURE" not in json.dumps(repair)
                before = len(peers.requests)
                exhausted = chat(
                    "Run my daily briefing. RENDERER_EXHAUSTED", "renderer-exhausted"
                )
                assert '"finish_reason":"stop"' in exhausted
                assert "Sourced briefing from retained evidence" in exhausted
                assert "<!doctype html>" not in exhausted.lower()
                assert exhausted.count("Function Complete: current_datetime_tool") == 1
                assert (
                    exhausted.count("Function Start: briefing_renderer_tool")
                    == HTML_ATTEMPTS
                )
                assert len(peers.requests) == before + HTML_ATTEMPTS + 2
                assert peers.requests[-1]["tool_choice"] == "none"
                # Compare native decoding with the same edition supplied as
                # an object to the Python control. Neither needs a repair turn.
                before = len(peers.requests)
                encoded = chat(
                    "Run my daily briefing. RENDERER_ENCODED", "renderer-encoded"
                )
                assert '"finish_reason":"stop"' in encoded, encoded
                assert "```html" in encoded and "<!doctype html>" in encoded.lower()
                assert encoded.count("Function Start: briefing_renderer_tool") == 1
                assert "Function Complete: briefing_renderer_tool" in encoded
                assert "Sourced briefing from retained evidence" not in encoded
                assert len(peers.requests) == before + 1
                before = len(peers.requests)
                fallback = chat(
                    "Run my daily briefing. RENDERER_FALLBACK", "renderer-fallback"
                )
                assert '"finish_reason":"stop"' in fallback, fallback
                assert "Sourced briefing from retained evidence" in fallback
                assert fallback.count("Function Complete: current_datetime_tool") == 1
                assert "Function Start: briefing_renderer_tool" not in fallback
                # valid sibling executes once
                assert peers.calls == ["next_read"]
                requests = peers.requests[before:]
                # Evidence, rejected proposals and one tool-free fallback.
                assert len(requests) == HTML_ATTEMPTS + 2
                clock_result = next(
                    item
                    for item in requests[1]["input"]
                    if item.get("type") == "function_call_output"
                )
                # retain exact evidence
                assert clock_result in requests[-1]["input"]
                peers.calls.clear()
                before = len(peers.requests)
                delayed = chat(
                    "Run my daily briefing. RENDERER_FALLBACK DELAYED_TEXT",
                    "renderer-fallback-deadline",
                )
                assert '"finish_reason":"error"' in delayed, delayed
                assert "Sourced briefing from retained evidence" not in delayed
                assert len(peers.requests) == before + HTML_ATTEMPTS + 2
                assert peers.requests[-1]["tool_choice"] == "none"
                assert not peers.requests[-1].get("tools")
                assert peers.calls == ["next_read"]
                peers.calls.clear()
                ignored = chat(
                    "Run my daily briefing. RENDERER_FALLBACK IGNORE_FALLBACK",
                    "renderer-fallback-ignored",
                )
                assert '"finish_reason":"error"' in ignored, ignored
                assert peers.requests[-1]["tool_choice"] == "none"
                assert not peers.requests[-1].get("tools")
                # no extra reads after fallback
                assert peers.calls == ["next_read"]
                peers.calls.clear()
                ordinary = chat("RENDERER_FALLBACK", "ordinary-renderer-failure")
                assert '"finish_reason":"stop"' in ordinary
                assert "Sourced briefing" not in ordinary and peers.calls == [
                    "next_read"
                ]
                peers.calls.clear()
                retried = chat("RETRY_MODEL", "retry-run")
                assert "The real datetime tool completed" in retried
                assert (
                    sum("RETRY_MODEL" in json.dumps(old) for old in peers.requests) == 3
                )
                before = len(peers.requests)
                incomplete = chat("INCOMPLETE", "incomplete-run")
                assert "Model response did not complete" in incomplete, incomplete
                assert "Function Start:" not in incomplete
                assert len(peers.requests) == before + 1
                failed = chat("PROVIDER_FAILURE", "provider-failure-run")
                assert "Agent execution failed" in failed
                assert "PRIVATE_PROVIDER_ERROR" not in failed
                for scenario in (
                    "STREAM_RECOVER",
                    "STREAM_TRUNCATED",
                    "STREAM_JSON_RECOVER",
                    "STREAM_JSON_SYNTAX",
                ):
                    before = len(peers.requests)
                    recovered = chat("GATEWAY_" + scenario, scenario.lower())
                    assert recovered.count("First part. ") == 1, recovered
                    assert recovered.count("Recovered final answer.") == 1, recovered
                    assert '"finish_reason":"stop"' in recovered, recovered
                    assert "event: error" not in recovered, recovered
                    assert recovered.count("Function Start: current_datetime_tool") == 1
                    attempts = peers.requests[before:]
                    assert len(attempts) == 3, attempts

                    # A retry retains the exact completed tool results and the
                    # text already sent to the browser, without replaying tools.
                    def results(request):
                        return [
                            item
                            for item in request["input"]
                            if item.get("type") == "function_call_output"
                        ]

                    assert results(attempts[1]) == results(attempts[2])
                    assert "First part. " in json.dumps(attempts[2]["input"])
                    # failed proposals are discarded
                    assert "unexecuted_write" not in json.dumps(attempts[2]["input"])
                    # no uncertain mutation executes
                    assert "fixture_mcp__write_item" not in peers.calls
                peers.calls.clear()
                cut = chat("GATEWAY_STREAM_TOOL_CUT", "stream-tool-cut")
                assert not peers.calls, peers.calls
                assert "Function Start: fixture_mcp__next_read" not in cut
                assert '"finish_reason":"stop"' in cut, cut
                before = len(peers.requests)
                cut = chat("GATEWAY_STREAM_JSON_TOOL_CUT", "stream-json-tool-cut")
                assert not peers.calls, peers.calls
                # rejected response, clock response, final answer
                assert len(peers.requests) == before + 3
                # no tool from the rejected response ran
                assert cut.count("Function Start: current_datetime_tool") == 1
                assert '"finish_reason":"stop"' in cut, cut
                before = len(peers.requests)
                failed = chat("GATEWAY_STREAM_JSON_ALWAYS_FAIL", "stream-json-limit")
                # one successful research round and exactly one decode recovery
                assert len(peers.requests) == before + 3
                assert (
                    "Model response could not be decoded; completed output has been preserved"
                    in failed
                )
                # completed research is retained
                assert failed.count("Function Start: current_datetime_tool") == 1
                assert "Function Start: fixture_mcp__write_item" not in failed
                assert '"finish_reason":"error"' in failed
                peers.calls.clear()
                before = len(peers.requests)
                failed = chat("GATEWAY_STREAM_JSON_TWICE", "stream-json-twice")
                # successful rounds do not reset the decode recovery limit
                assert len(peers.requests) == before + 4
                # each completed tool executes once
                assert peers.calls == ["next_read"], peers.calls
                assert failed.count("Function Start: current_datetime_tool") == 1
                assert "Model response could not be decoded" in failed
                assert '"finish_reason":"error"' in failed
                for scenario, attempts in (
                    ("STREAM_ALWAYS_FAIL", 4),
                    ("STREAM_PERMANENT", 1),
                ):
                    before = len(peers.requests)
                    failed = chat("GATEWAY_" + scenario, scenario.lower())
                    assert '"finish_reason":"error"' in failed, failed
                    assert "Function Start:" not in failed, failed
                    assert len(peers.requests) == before + attempts
                    if scenario == "STREAM_ALWAYS_FAIL":
                        assert "Model stream interrupted after retry limit" in failed
                before = len(peers.requests)
                active = chat("GATEWAY_MODEL_PROGRESS", "model-progress")
                # hidden model progress keeps the frontend connection alive
                assert ": model active\n\n" in active, active
                # reasoning never crosses the UI boundary
                assert "PRIVATE_MODEL_REASONING" not in active
                # completion still delivers the answer
                assert "Visible answer after active model generation." in active
                assert '"finish_reason":"stop"' in active
                # activity does not trigger another model call
                assert len(peers.requests) == before + 1
                before = len(peers.requests)
                quiet = chat("GATEWAY_MODEL_QUIET", "model-quiet")
                # Transport liveness is independent of model progress: a
                # pending provider request must not hit the frontend idle limit.
                assert ": run active\n\n" in quiet, quiet
                assert "Visible answer after a quiet model wait." in quiet
                assert '"finish_reason":"stop"' in quiet
                assert len(peers.requests) == before + 1
                # Hold five separate conversations at the provider boundary.
                peers.release_model.clear()
                quota_headers = {"x-user-id": "quota-user"}
                quota_runs = [f"quota-run-{index}" for index in range(5)]
                before = len(peers.requests)
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                    futures = {
                        run: pool.submit(
                            chat, "MODEL_STEER", run, extra_headers=quota_headers
                        )
                        for run in quota_runs
                    }
                    try:
                        deadline = time.monotonic() + 15
                        while len(peers.requests) < before + 5:
                            # five actual provider streams start
                            assert time.monotonic() < deadline
                            time.sleep(0.05)
                        # streams overlap
                        assert all(not future.done() for future in futures.values())
                        for conversation, expected in [
                            ("quota-sixth", 429),
                            (quota_runs[0], 409),
                        ]:
                            rejected = client.post(
                                base + "/v1/chat/completions",
                                headers={
                                    **headers,
                                    **quota_headers,
                                    "x-daedalus-request-id": "quota-rejected",
                                    "x-conversation-id": conversation,
                                },
                                json={
                                    "stream": True,
                                    "messages": [{"role": "user", "content": "BASIC"}],
                                },
                            )
                            # capacity and conversation ownership
                            assert rejected.status_code == expected, rejected.text
                        # rejection never calls the model
                        assert len(peers.requests) == before + 5
                        futures["quota-other-user"] = pool.submit(
                            chat,
                            "MODEL_STEER",
                            "quota-other-user",
                            extra_headers={"x-user-id": "quota-other-user"},
                        )
                        deadline = time.monotonic() + 15
                        while len(peers.requests) < before + 6:
                            # another user has independent capacity
                            assert time.monotonic() < deadline
                            time.sleep(0.05)
                        stopped = client.post(
                            base + f"/v1/runs/{quota_runs[0]}/control",
                            headers={**headers, **quota_headers},
                            json={"type": "cancel", "command_id": str(uuid.uuid4())},
                        )
                        # cancel only this chat
                        assert stopped.is_success
                        assert "Run cancelled by user" in futures[quota_runs[0]].result(
                            timeout=10
                        )  # cancellation completes
                        assert "The real datetime tool completed" in chat(
                            "BASIC", "quota-replacement", extra_headers=quota_headers
                        )  # freed capacity admits another chat
                        assert all(
                            not future.done()
                            for run, future in futures.items()
                            if run != quota_runs[0]
                        )  # other streams stay active
                    finally:
                        for run, future in futures.items():
                            if not future.done():
                                client.post(
                                    base + f"/v1/runs/{run}/control",
                                    headers={
                                        **headers,
                                        "x-user-id": "quota-other-user"
                                        if run == "quota-other-user"
                                        else "quota-user",
                                    },
                                    json={
                                        "type": "cancel",
                                        "command_id": str(uuid.uuid4()),
                                    },
                                )
                        peers.release_model.set()
                        for future in futures.values():
                            future.result(timeout=10)
                peers.calls.clear()
                with concurrent.futures.ThreadPoolExecutor() as pool:
                    for scenario, run, waiting in [
                        ("MODEL_STEER", "model-run", peers.model_waiting),
                        ("TOOL_STEER", "tool-run", peers.tool_waiting),
                    ]:
                        # Quota and earlier tool scenarios reuse these peers.
                        # A stale signal could apply steering before this call
                        # reached the provider, making the transport check vacuous.
                        waiting.clear()
                        if scenario == "MODEL_STEER":
                            peers.release_model.clear()
                            peers.model_disconnected.clear()
                        else:
                            peers.release_tool.clear()
                        future = pool.submit(chat, scenario, run)
                        assert waiting.wait(15), f"{scenario} did not reach its wait"
                        command = {
                            "type": "steer",
                            "command_id": str(uuid.uuid4()),
                            "instruction": "NEW_DIRECTION: use retained results and answer now",
                        }
                        url = base + f"/v1/runs/{run}/control"
                        assert (
                            client.post(
                                url,
                                headers={**headers, "x-user-id": "bob"},
                                json=command,
                            ).status_code
                            == 404
                        )
                        accepted = client.post(url, headers=headers, json=command)
                        assert accepted.status_code == 200, accepted.text
                        # Tool waits keep the run active for deterministic duplicate checks.
                        if scenario == "TOOL_STEER":
                            duplicate = client.post(url, headers=headers, json=command)
                            assert (
                                duplicate.status_code == 200
                                and duplicate.json()["accepted"] is False
                            )
                            assert (
                                client.post(
                                    url,
                                    headers=headers,
                                    json={**command, "instruction": "different"},
                                ).status_code
                                == 409
                            )
                            peers.release_tool.set()
                        result = future.result(timeout=20)
                        assert "Directed answer" in result, result
                        assert '"status":"applied"' in result, result
                        if scenario == "MODEL_STEER":
                            assert not peers.calls, peers.calls
                            peers.release_model.set()
                        else:
                            assert peers.calls == ["slow_read"], peers.calls
                            assert "RETAINED_EVIDENCE" in result
                    # Cancellation interrupts a provider wait and releases the run.
                    peers.model_waiting.clear()
                    peers.release_model.clear()
                    cancelled = pool.submit(chat, "MODEL_STEER", "cancel-run")
                    assert peers.model_waiting.wait(15)
                    response = client.post(
                        base + "/v1/runs/cancel-run/control",
                        headers=headers,
                        json={"type": "cancel", "command_id": str(uuid.uuid4())},
                    )
                    assert response.is_success
                    assert "Run cancelled by user" in cancelled.result(timeout=10)
                    peers.release_model.set()
                    assert "The real datetime tool completed" in chat(
                        "BASIC", "cancel-run"
                    )
                    # Stop must cancel the in-flight MCP transport and discard
                    # queued tools, rather than just abandoning the UI stream.
                    peers.release_tool.clear()
                    peers.tool_waiting.clear()
                    peers.tool_disconnected.clear()
                    peers.calls.clear()
                    cancelled = pool.submit(chat, "TOOL_STEER", "cancel-tool-run")
                    assert peers.tool_waiting.wait(15)
                    response = client.post(
                        base + "/v1/runs/cancel-tool-run/control",
                        headers=headers,
                        json={"type": "cancel", "command_id": str(uuid.uuid4())},
                    )
                    assert response.is_success
                    assert "Run cancelled by user" in cancelled.result(timeout=5)
                    assert peers.tool_disconnected.wait(5), "MCP request survived Stop"
                    assert peers.calls == ["slow_read"], peers.calls
                    peers.release_tool.set()
                    # Create travels through the Rust HTTP proxy to the real
                    # Python route and SDK. Cover silent streams and requests
                    # still waiting for headers (including batches).
                    image_cases = [
                        ("generate", True, 1, {}),
                        ("generate", False, 2, {}),
                        ("generate", False, 1, {"guidance": "auto"}),
                        (
                            "generate",
                            True,
                            1,
                            {
                                "output_format": "gif",
                                "frame_count": 3,
                                "frame_duration_ms": 125,
                                "partial_images": 2,
                                "output_compression": 60,
                            },
                        ),
                    ]
                    if redis_image:

                        def png_chunk(kind, data):
                            return (
                                struct.pack("!I", len(data))
                                + kind
                                + data
                                + struct.pack("!I", binascii.crc32(kind + data))
                            )

                        source_png = (
                            b"\x89PNG\r\n\x1a\n"
                            + png_chunk(
                                b"IHDR", struct.pack("!IIBBBBB", 16, 16, 8, 2, 0, 0, 0)
                            )
                            + png_chunk(
                                b"IDAT", zlib.compress((b"\0" + b"\xff\0\0" * 16) * 16)
                            )
                            + png_chunk(b"IEND", b"")
                        )
                        redis_command(
                            "JSON.SET",
                            "generated:image:gif-source",
                            "$",
                            json.dumps(
                                {
                                    "userId": "alice",
                                    "data": base64.b64encode(source_png).decode(),
                                    "mimeType": "image/png",
                                }
                            ),
                        )
                        image_cases.append(
                            (
                                "edit",
                                True,
                                1,
                                {
                                    "output_format": "gif",
                                    "frame_count": 3,
                                    "frame_duration_ms": 125,
                                    "partial_images": 2,
                                    "output_compression": 60,
                                    "imageRefs": [
                                        {
                                            "imageId": "gif-source",
                                            "sessionId": "generated",
                                        }
                                    ],
                                },
                            )
                        )
                    for operation, stream, count, settings in image_cases:
                        peers.image_waiting.clear()
                        peers.image_disconnected.clear()
                        peers.image_plans.clear()
                        body = json.dumps(
                            {
                                "prompt": "fixture",
                                "guidance": "exact",
                                "stream": stream,
                                "n": count,
                                "complexity": "low",
                                **settings,
                            }
                        ).encode()
                        with socket.create_connection(
                            ("127.0.0.1", runtime_port), timeout=5
                        ) as connection:
                            raw_headers = {
                                **headers,
                                "Host": f"127.0.0.1:{runtime_port}",
                                "Content-Type": "application/json",
                                "Content-Length": str(len(body)),
                            }
                            request = (
                                f"POST /v1/images/{operation} HTTP/1.1\r\n"
                                + "".join(
                                    f"{name}: {value}\r\n"
                                    for name, value in raw_headers.items()
                                )
                                + "\r\n"
                            )
                            connection.sendall(request.encode() + body)
                            assert peers.image_waiting.wait(
                                10
                            ), "Image provider was not reached"
                            sent = peers.image_requests[-1]
                            assert sent["model"] == "gpt-image-2.6-sunburst", sent
                            assert sent["complexity"] == "low", sent
                            assert "extra_body" not in sent, sent
                            if settings.get("guidance") == "auto":
                                assert len(peers.image_plans) == 1
                                assert peers.image_plans[0]["stream"] is True
                                assert "final bird" in sent["prompt"]
                                assert "fixture" in sent["prompt"]
                            else:
                                assert not peers.image_plans
                                assert sent["prompt"] == "fixture"
                            if settings.get("output_format") == "gif":
                                assert sent["output_format"] == "gif", sent
                                assert sent["frame_count"] == 3, sent
                                assert sent["frame_duration_ms"] == 130, sent
                                assert not set(sent) & {
                                    "stream",
                                    "partial_images",
                                    "output_compression",
                                }, sent
                        assert peers.image_disconnected.wait(
                            5
                        ), f"Image request survived disconnect: stream={stream}"
                    if redis_image:
                        peers.release_tool.clear()
                        peers.tool_waiting.clear()
                        approval = pool.submit(chat, "APPROVAL", "approval-run")
                        assert peers.tool_waiting.wait(15)
                        # A sibling read must finish before the terminal approval frame.
                        peers.release_tool.set()
                        result = approval.result(timeout=20)
                        assert result.index("RETAINED_EVIDENCE") < result.index(
                            "event: mcp_approval_required"
                        )
                        assert "write_item" not in peers.calls
                        encoded = re.search(
                            r"<!--daedalus-mcp-approval:([A-Za-z0-9_-]+)-->", result
                        )[1]
                        marker = json.loads(
                            base64.urlsafe_b64decode(
                                encoded + "=" * (-len(encoded) % 4)
                            )
                        )
                        user_hash = hashlib.sha256(b"alice").hexdigest()[:16]
                        intent = json.loads(
                            redis_command(
                                "GET",
                                f"approval-pending:{user_hash}:{marker['requestId']}",
                            )
                        )
                        credential = uuid.uuid4().hex
                        redis_command(
                            "SETEX",
                            f"approval:{user_hash}:{credential}",
                            "120",
                            json.dumps(intent),
                        )
                        body = {
                            key: intent[key]
                            for key in (
                                "server_name",
                                "tool_name",
                                "canonical_arguments",
                                "arguments_sha256",
                            )
                        }
                        url = base + f"/v1/mcp-approvals/{marker['requestId']}/execute"
                        assert (
                            intent["conversation_id"]
                            == intent["job_id"]
                            == "approval-run"
                        )
                        approved_headers = {
                            **headers,
                            "x-daedalus-approval-token": credential,
                            "x-conversation-id": "approval-run",
                            "x-daedalus-request-id": "approval-run",
                        }
                        for key in ("x-conversation-id", "x-daedalus-request-id"):
                            mismatch = client.post(
                                url,
                                headers={**approved_headers, key: "other"},
                                json=body,
                            )
                            assert mismatch.status_code == 409
                        assert (
                            client.post(
                                url.replace(marker["requestId"], "wrong-intent"),
                                headers=approved_headers,
                                json=body,
                            ).status_code
                            == 409
                        )
                        assert "write_item" not in peers.calls
                        assert (
                            client.post(
                                url,
                                headers={**approved_headers, "x-user-id": "bob"},
                                json=body,
                            ).status_code
                            == 409
                        )
                        assert (
                            client.post(
                                url,
                                headers=approved_headers,
                                json={
                                    **body,
                                    "canonical_arguments": '{"changed":true}',
                                },
                            ).status_code
                            == 409
                        )
                        executed = client.post(url, headers=approved_headers, json=body)
                        assert executed.status_code == 200, executed.text
                        assert executed.json()["status"] == "completed"
                        # Exact approvals intentionally return output to their
                        # authenticated owner for delivery to the conversation.
                        # Isolation is checked against another actor below.
                        approved_result = executed.json()["result"]
                        assert "RETAINED_EVIDENCE" in approved_result["content"]
                        assert approved_result["serverName"] == body["server_name"]
                        assert approved_result["toolName"] == body["tool_name"]
                        assert (
                            approved_result["argumentsSha256"]
                            == body["arguments_sha256"]
                        )
                        assert credential not in executed.text
                        assert peers.calls.count("write_item") == 1
                        assert (
                            client.post(
                                url, headers=approved_headers, json=body
                            ).status_code
                            == 409
                        )
                        execution_id = executed.json()["executionId"]
                        owned_status = client.get(
                            base + "/executions/" + execution_id, headers=headers
                        )
                        assert owned_status.json()["result"] == approved_result
                        other_status = client.get(
                            base + "/executions/" + execution_id,
                            headers={**headers, "x-user-id": "bob"},
                        )
                        assert other_status.status_code == 404
                        assert "RETAINED_EVIDENCE" not in other_status.text
                        assert peers.calls.count("write_item") == 1
                if redis_image:
                    result = chat("LARGE_TOOL", "large-tool-run")
                    assert "The real datetime tool completed" in result
                    assert "_daedalus_compacted_tool_output" in json.dumps(
                        peers.requests[-1]
                    )
                    result = chat("LARGE_OPAQUE", "large-opaque-run")
                    # Oversized opaque output fails this tool call; the model
                    # receives a bounded error and can finish the run.
                    assert "The real datetime tool completed" in result
                    assert "Agent execution failed" not in result
                    outputs = [
                        item
                        for item in peers.requests[-1]["input"]
                        if item.get("type") == "function_call_output"
                    ]
                    assert len(outputs) == 1
                    failure = json.loads(outputs[0]["output"])
                    assert failure["status"] == "error"
                    assert "Tool event exceeds size limit" in failure["content"]
                    assert len(outputs[0]["output"]) < 1024
                    assert "雪" not in outputs[0]["output"]
                # Read through a separate descriptor: seeking the child's shared
                # stdout file would move its write position while it is logging.
                records = []
                for _ in range(50):
                    raw_logs = Path(log.name).read_text()
                    records = [
                        json.loads(re.sub(r"\x1b\[\d+m", "", line))
                        for line in raw_logs.splitlines()
                        if line.startswith("{")
                    ]
                    if any(
                        record.get("fields", {}).get("event") == "run_finished"
                        and record.get("span", {}).get("run_id") == "cancel-run"
                        for record in records
                    ):
                        break
                    time.sleep(0.02)
                for level, color in (("INFO", 32), ("ERROR", 31), ("WARN", 33)):
                    assert (f'"level":"\x1b[{color}m{level}\x1b[0m"' in raw_logs) == (
                        preparation == "rust"
                    )
                for record in records:
                    fields = record["fields"]
                    event = fields.get("event")
                    if event in {"tool_call_finished", "tool_execution_finished"}:
                        failed = fields["is_error"] and not fields["approval_required"]
                        assert record["level"] == ("ERROR" if failed else "INFO")
                    elif event == "run_finished":
                        assert record["level"] == (
                            "ERROR" if fields["outcome"] == "failed" else "INFO"
                        )
                    elif event in {"run_failed", "model_call_failed"}:
                        assert record["level"] == "ERROR"
                events = [record.get("fields", {}) for record in records]
                assert not any(
                    event.get("event") == "run_cleanup_failed" for event in events
                ), "Run cleanup must accept missing provider usage and release its context"
                required_events = {
                    "run_started",
                    "prepare_finished",
                    "model_call_started",
                    "model_first_event",
                    "model_call_finished",
                    "model_call_failed",
                    "model_frame_rejected",
                    "model_retry_scheduled",
                    "tool_call_started",
                    "tool_call_finished",
                    "steering_received",
                    "steering_applied",
                    "tool_call_skipped",
                    "cancellation_received",
                    "run_finished",
                    "run_failed",
                    "child_ready",
                }
                if preparation == "python":
                    required_events.update(
                        {
                            "tool_prepare_finished",
                            "tool_run_released",
                            "tool_execution_started",
                            "tool_execution_finished",
                        }
                    )
                else:
                    assert not {"tool_prepare_finished", "tool_run_released"} & {
                        event.get("event") for event in events
                    }, "Rust runs must not create or release Python run state"
                assert required_events <= {event.get("event") for event in events}, (
                    required_events - {event.get("event") for event in events}
                )
                for name in (
                    "run_started",
                    "prepare_finished",
                    "model_call_finished",
                    "tool_call_finished",
                    "run_finished",
                ):
                    assert any(
                        record.get("fields", {}).get("event") == name
                        and record.get("span", {}).get("run_id") == "basic-run"
                        for record in records
                    ), name
                discovery_metrics = [
                    record["fields"]
                    for record in records
                    if record.get("span", {}).get("run_id") == "discovery-run"
                ]
                assert [
                    event.get("cached_tokens")
                    for event in discovery_metrics
                    if event["event"] == "model_call_finished"
                ] == [None, 0, 1]
                discovery_total = next(
                    event
                    for event in discovery_metrics
                    if event["event"] == "run_finished"
                )
                assert "cached_tokens" not in discovery_total
                assert discovery_total["reported_cached_usage_calls"] == 2
                assert discovery_total["reported_cached_tokens"] == 1
                if preparation == "python":
                    assert any(
                        event.get("event") == "tool_execution_finished"
                        and event.get("run_id") == "basic-run"
                        for event in events
                    )  # baseline Python dispatch owns this lifecycle
                else:
                    assert any(
                        record.get("fields", {}).get("event") == "tool_call_finished"
                        and record.get("fields", {}).get("tool")
                        == "fixture_mcp__slow_read"
                        and record.get("span", {}).get("run_id") == "tool-run"
                        for record in records
                    )  # migrated MCP must correlate in Rust
                    assert not any(
                        event.get("event") == "tool_execution_finished"
                        and event.get("run_id") == "tool-run"
                        for event in events
                    ), "Rust MCP dispatch must not invoke the Python executor"
                    assert any(
                        record.get("fields", {}).get("event") == "tool_call_finished"
                        and record.get("fields", {}).get("tool") == "agent_skills_tool"
                        and record.get("span", {}).get("run_id") == "route-None"
                        for record in records
                    )  # skill execution belongs to Rust
                    assert not any(
                        event.get("event") == "tool_execution_finished"
                        and str(event.get("run_id", "")).startswith("route-")
                        for event in events
                    ), "Rust skill dispatch must not invoke the Python executor"
                assert any(
                    event.get("event") == "model_retry_scheduled"
                    and event.get("http_status") == 503
                    for event in events
                )
                assert any(
                    event.get("event") == "model_retry_scheduled"
                    and event.get("error_kind") == "upstream_transport"
                    and event.get("resuming") is True
                    and event.get("output_bytes") == len("First part. ")
                    for event in events
                )
                assert any(
                    record.get("fields", {}).get("event") == "model_frame_rejected"
                    and record.get("span", {}).get("run_id") == "stream_json_recover"
                    and record["fields"].get("event_type")
                    == "response.output_text.delta"
                    and record["fields"].get("category") == "schema"
                    for record in records
                )  # content-free structural diagnostics
                assert any(
                    record.get("fields", {}).get("event") == "model_frame_rejected"
                    and record.get("span", {}).get("run_id") == "stream_json_syntax"
                    and record["fields"].get("event_type") == "invalid_json"
                    and record["fields"].get("category") == "eof"
                    for record in records
                )  # invalid provider text is never logged
                decode_retries = [
                    record["fields"]
                    for record in records
                    if record.get("fields", {}).get("event") == "model_retry_scheduled"
                    and record.get("span", {}).get("run_id") == "stream-json-limit"
                ]
                # exactly one recovery
                assert len(decode_retries) == 1, decode_retries
                assert decode_retries[0]["decode_recoveries"] == 1
                assert (
                    sum(
                        record.get("fields", {}).get("event") == "model_retry_scheduled"
                        and record.get("span", {}).get("run_id") == "stream-json-twice"
                        for record in records
                    )
                    == 1
                )  # a successful tool round does not replenish decode recovery
                assert any(
                    event.get("event") == "run_failed"
                    and event.get("phase") == "model_stream"
                    and event.get("http_status") == 400
                    and event.get("error_kind") == "provider_response"
                    for event in events
                )
                assert any(
                    event.get("event") == "run_finished"
                    and event.get("outcome") == "cancelled"
                    for event in events
                )
                rejected = [
                    event
                    for event in events
                    if event.get("event") == "tool_batch_rejected"
                ]
                assert rejected and any(
                    event["recovery_exhausted"] for event in rejected
                )
                assert all(
                    set(problem) == {"tool", "constraint"}
                    for event in rejected
                    for problem in json.loads(event["problems"])
                )  # structural diagnostics contain no call arguments
                for private in (
                    token,
                    "PRIVATE_PROMPT",
                    "PRIVATE_PROVIDER_ERROR",
                    "PRIVATE_MODEL_REASONING",
                    "PRIVATE_MODEL_CREDENTIAL",
                    "PRIVATE_AUTONOMOUS_CREDENTIAL",
                    "PRIVATE_TOOL_ARGUMENT",
                    "PRIVATE_INVALID_ARGUMENT",
                    "RETAINED_EVIDENCE",
                    "The real datetime tool completed",
                    "First part. ",
                    "Recovered final answer.",
                    "NEW_DIRECTION: use retained results and answer now",
                ):
                    assert (
                        private not in raw_logs
                    ), "Private content appeared in runtime logs"
                assert len(peers.routing_sessions) == len(peers.requests)
                assert all(
                    session == request["user"]
                    for session, request in zip(
                        peers.routing_sessions, peers.requests, strict=True
                    )
                ), "Routing affinity was lost across model/tool/retry rounds"
                if report:
                    write_report(report, peers.requests, "passed")
                print(
                    "HTTP contract passed: streaming, native tools, bounded provider retry, incomplete rejection, user isolation, idempotent steering during model/MCP calls, retained results, skipped queued calls, and cancellation."
                    " Batch validation, call IDs, required-tool enforcement, structured lifecycle logs, failure diagnostics, run correlation, and private-data exclusion passed."
                    " Kubernetes multi-call repair, verification, status-only and RBAC-blocked runs passed with the shipped approval policy."
                    + (
                        " Exact approvals and non-replay passed against real Redis."
                        if redis_image
                        # Say so plainly: these contracts did not run.
                        else " SKIPPED: exact approvals, non-replay and output"
                        " compaction need --redis-image."
                    )
                )
        except BaseException:
            log.flush()
            log.seek(0)
            print(log.read()[-6000:])
            # The requests captured so far localize a failed contract; the
            # differential and CI evidence uploads expect the file.
            if report:
                try:
                    write_report(report, peers.requests, "failed")
                except OSError as error:
                    print(f"could not write the partial report: {error}")
            raise
        finally:
            peers.release_model.set()
            peers.release_tool.set()
            if redis_container:
                subprocess.run(  # nosec B603 - fixed fixture argv, no shell
                    [docker, "stop", "-t", "1", redis_container],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            if container:
                subprocess.run(  # nosec B603 - fixed fixture argv, no shell
                    [docker, "stop", "-t", "5", container],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            log.close()
            peer_server.shutdown()
            peer_server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--image")
    target.add_argument("--binary")
    parser.add_argument("--preparation", choices=("rust", "python"), default="rust")
    parser.add_argument(
        "--redis-image",
        help="Disposable Redis Stack image for image-edit, approval, and compaction integration checks",
    )
    parser.add_argument(
        "--report", help="Synthetic requests for differential comparison"
    )
    parser.add_argument(
        "--autonomy-plan-only",
        action="store_true",
        help="Check private planning with public model compatibility disabled",
    )
    args = parser.parse_args()
    check(
        args.image,
        args.binary,
        args.redis_image,
        args.preparation,
        args.report,
        args.autonomy_plan_only,
    )
