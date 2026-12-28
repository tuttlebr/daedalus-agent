#!/usr/bin/env python3
"""Verify charter dispatch and user-scoped OAuth through a built backend image.

Only model, memory, Google MCP, Hue, and Kubernetes transports are synthetic. Runtime
admission, schema discovery, OAuth lookup, authorization, budgets, and completion
validation execute from the image. No household or cluster service is contacted.
"""

import argparse
import copy
import hashlib
import json
import os
import shlex
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch as patch_environment
from urllib.parse import urlencode

from autonomous_agent.backend_client import BackendClient
from autonomous_agent.charter import (
    RESULT_CHARACTER_LIMIT,
    AutomationRule,
    CharterConfig,
)
from autonomous_agent.prompt import (
    build_messages,
    output_schema,
    parse_structured_output,
)
from autonomous_agent.scheduling import action, empty_state, finish
from autonomous_agent.store import RedisStore, key
from autonomous_agent.worker import run_once
from image_check import environment, require
from leaf_check import measure
from runtime_http_check import Peers

OVERSIZED = "x" * (RESULT_CHARACTER_LIMIT + 1)
GROUPS = {
    "calendar_mcp_server": ["list_events", "create_event", "update_event"],
    "hue_mcp_server": ["get_light", "set_light_state"],
    "k8s_mcp_server": [
        "getEvents",
        "getRolloutStatus",
        "getResource",
        "rolloutRestart",
        "helmUpgrade",
        "deleteResource",
        "runKubectlCommand",
        "execInPod",
    ],
}
WRITES = {
    "create_event",
    "update_event",
    "set_light_state",
    "rolloutRestart",
    "helmUpgrade",
    "deleteResource",
    "runKubectlCommand",
    "execInPod",
}


class CharterPeers(Peers):
    def __init__(self):
        super().__init__()
        self.plan = []
        self.remote = []
        self.memories = []
        self.recalls = []
        self.outputs = []
        self.chat_open = threading.Event()
        self.finish_chat = threading.Event()
        self.backups = {}
        self.config_map = {
            "apiVersion": "v1",
            "kind": "ConfigMap",
            "metadata": {"name": "app", "namespace": "home"},
            "data": {"timeout": "15"},
        }

    def handler(self):
        peers = self

        class Handler(super().handler()):
            def do_GET(self):
                return self.reply({"status": "ok"})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path.startswith("/v1/default/banks/"):
                    if self.path.endswith("/memories/recall"):
                        peers.recalls.append(body["query"])
                        if body["query"] == "Missing fixture":
                            return self.reply({"results": []})
                        return self.reply(
                            {"results": [{"text": text} for text in peers.memories]}
                        )
                    if self.path.endswith("/memories"):
                        peers.memories.extend(item["content"] for item in body["items"])
                        return self.reply({"success": True})
                    return self.reply({"error": "Unexpected memory request"}, 404)
                if self.path.startswith("/mcp/"):
                    group = self.path.rsplit("/", 1)[1]
                    if "id" not in body:
                        return self.reply({}, 202)
                    method = body["method"]
                    if method == "initialize":
                        result = {
                            "protocolVersion": body["params"]["protocolVersion"],
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "charter-fixture", "version": "1"},
                        }
                    elif method == "tools/list":
                        result = {
                            "tools": [
                                {
                                    "name": name,
                                    "description": f"Fixture {name}",
                                    "annotations": {
                                        "readOnlyHint": name not in WRITES,
                                        "destructiveHint": name in WRITES,
                                    },
                                    "inputSchema": {
                                        "type": "object",
                                        "properties": {
                                            "id": {"type": "string"},
                                            "kind": {"type": "string"},
                                            "resourceType": {"type": "string"},
                                            "start": {"type": "object"},
                                            "end": {"type": "object"},
                                            "on": {"type": "boolean"},
                                            "command": {
                                                "oneOf": [
                                                    {"type": "string"},
                                                    {
                                                        "type": "array",
                                                        "items": {"type": "string"},
                                                    },
                                                ]
                                            },
                                        },
                                        "additionalProperties": False,
                                    },
                                }
                                for name in GROUPS[group]
                            ]
                        }
                    elif method == "tools/call":
                        params = body["params"]
                        peers.remote.append(
                            {
                                "group": group,
                                **params,
                                "authorization": self.headers.get("Authorization"),
                            }
                        )
                        args = params.get("arguments", {})
                        remote_value = {
                            "id": args.get("id", "event-one"),
                            "verified": True,
                            **args,
                        }
                        if params["name"] == "runKubectlCommand":
                            tokens = shlex.split(args["command"])
                            if tokens[1] == "create":
                                snapshot = next(
                                    token.split("snapshot=", 1)[1]
                                    for token in tokens
                                    if token.startswith("--from-literal=snapshot=")
                                )
                                peers.backups[tokens[3]] = json.loads(snapshot)
                            elif tokens[1] == "get":
                                remote_value = {
                                    "data": {
                                        "snapshot": json.dumps(peers.backups[tokens[3]])
                                    }
                                }
                            elif tokens[1] == "patch":
                                patch = next(
                                    token.split("=", 1)[1]
                                    for token in tokens
                                    if token.startswith("--patch=")
                                )
                                peers.config_map["data"].update(
                                    json.loads(patch)["data"]
                                )
                        elif params["name"] == "getResource":
                            remote_value = peers.config_map
                        result = {
                            "isError": args.get("id") == "unreachable",
                            "content": [
                                {
                                    "type": "text",
                                    "text": json.dumps(remote_value),
                                }
                            ],
                        }
                    else:
                        return self.reply(
                            {
                                "jsonrpc": "2.0",
                                "id": body["id"],
                                "error": {"code": -32601, "message": "Unsupported"},
                            }
                        )
                    return self.reply(
                        {"jsonrpc": "2.0", "id": body["id"], "result": result}
                    )
                if self.path != "/v1/responses":
                    return self.reply({"error": "Unexpected fixture path"}, 404)
                self.gateway = False
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                if "CONCURRENT_TEXT_ONLY" in json.dumps(body["input"]):
                    peers.chat_open.set()
                    require(peers.finish_chat.wait(15), "Chat control timed out")
                    return self.model_response(body)
                peers.requests.append(body)
                outputs = [
                    item
                    for item in body["input"]
                    if item.get("type") == "function_call_output"
                ]
                peers.outputs = outputs
                # A withheld prose answer consumes a turn without a tool result.
                index = len(peers.requests) - 1
                require(
                    index < len(peers.plan),
                    "Runtime exceeded the scripted charter plan",
                )
                call = peers.plan[index]
                if call is None:
                    return self.model_response(
                        {**body, "input": [{"text": "TEXT_ONLY"}]}
                    )
                item = {
                    "type": "function_call",
                    "id": f"fc_{index}",
                    "call_id": f"call_{index}",
                    "name": call["name"],
                    "arguments": json.dumps(call["arguments"]),
                    "status": "completed",
                }
                self.event(
                    {
                        "type": "response.output_item.added",
                        "sequence_number": 0,
                        "output_index": 0,
                        "item": {**item, "status": "in_progress", "arguments": ""},
                    }
                )
                self.event(
                    {
                        "type": "response.function_call_arguments.delta",
                        "sequence_number": 1,
                        "output_index": 0,
                        "item_id": item["id"],
                        "delta": item["arguments"],
                    }
                )
                self.event(
                    {
                        "type": "response.output_item.done",
                        "sequence_number": 2,
                        "output_index": 0,
                        "item": item,
                    }
                )
                self.event(
                    {
                        "type": "response.completed",
                        "sequence_number": 3,
                        "response": {
                            "id": "resp_fixture",
                            "object": "response",
                            "created_at": 1,
                            "model": "fixture",
                            "status": "completed",
                            "output": [item],
                            "usage": {
                                "input_tokens": 100,
                                "output_tokens": 20,
                                "total_tokens": 120,
                            },
                        },
                    }
                )

        return Handler


def token_key(user):
    namespace = uuid.uuid5(uuid.NAMESPACE_DNS, "nemo-agent-toolkit")
    legacy = uuid.uuid5(
        namespace, "daedalus-user-" + hashlib.sha256(user.encode()).hexdigest()[:32]
    )
    return (
        "nat/object_store/calendar-mcp-oauth-rw/tokens/"
        + hashlib.sha256(str(legacy).encode()).hexdigest()
    )


def call(name, **arguments):
    return {"name": name, "arguments": arguments}


def completion(status="completed", **fields):
    return call(
        "submit_autonomous_result",
        outcome={
            "status": status,
            "summary": "Synthetic outcome verified.",
            "evidence": [{"description": "Read synthetic remote state."}],
            **fields,
        },
    )


def worker_clients(fixture, owner):
    conn = fixture["redis"].connection_pool.connection_kwargs
    query = urlencode({"ssl_ca_certs": conn["ssl_ca_certs"]})
    store = RedisStore(
        f"rediss://{conn['username']}:{conn['password']}@localhost:{conn['port']}?{query}"
    )
    client = BackendClient(
        base_url=fixture["base"],
        api_path="/v1/chat/completions",
        user_id=owner,
        request_timeout=30,
    )
    return store, client


def check_edition(fixture, peers):
    """A custom daily summary keeps its full rendered edition outside the report."""
    owner = "synthetic-reader"
    store, client = worker_clients(fixture, owner)
    config = CharterConfig()
    for name in ("calendar", "lighting", "cluster", "evolution"):
        getattr(config.responsibilities, name).enabled = False
    config.responsibilities.automations.rules = [
        AutomationRule(
            id="edition",
            title="Morning edition",
            instructions="Prepare my daily summary in HTML.",
            allowedTools=["briefing_renderer_tool"],
        )
    ]
    edition = (
        Path(__file__).resolve().parents[1]
        / "tests/fixtures/daily_summary_dense_edition.json"
    )
    peers.requests, peers.remote = [], []
    peers.plan = [
        call("briefing_renderer_tool", edition=json.loads(edition.read_text())),
        completion(summary="Here is your edition."),
    ]
    require(store.acquire_lease(owner), "Expected a fresh worker lease")
    try:
        store.redis.set(key(owner, "config"), config.model_dump_json())
        task = store.prepare(owner)
        with patch_environment.dict(
            os.environ,
            {
                "DAEDALUS_INTERNAL_API_TOKEN": fixture["headers"][
                    "x-daedalus-internal-token"
                ],
            },
        ):
            run_once(store=store, user_id=owner, task_id=task["id"], backend=client)
        run = store.get_state(owner)["runs"][0]
        page = store.redis.get(key(owner, "document:" + run["id"]))
        require(
            run["outcome"]["summary"] == "Here is your edition."
            and page
            and len(page) > RESULT_CHARACTER_LIMIT
            and page.startswith("```html\n")
            and "</html>" in page
            and page.endswith("\n```")
            and hashlib.sha256(page.encode()).hexdigest() == run["documentDigest"],
            "The renderer's document did not reach the retained worker result",
        )
        require(
            len(peers.requests) == 2
            and not peers.remote
            and "</html>" not in json.dumps(peers.requests[1]["input"]),
            "The worker replayed a rendered page or performed extra work",
        )
    finally:
        store.release_lease(owner)
        store.redis.close()


def check_next_run(fixture, peers, detailed):
    """Observe a corrected result through Redis and two fresh worker claims."""
    owner = "synthetic-learning"
    store, client = worker_clients(fixture, owner)
    require(store.acquire_lease(owner), "Worker could not claim the test account")
    try:
        for index in range(3):
            task = action("cluster_maintenance", str(index), int(time.time() * 1000))
            store.update(
                owner,
                lambda state, _config: state["actions"].update({task["id"]: task}),
            )
            peers.plan = [call("current_datetime_tool"), completion()]
            if index == 0:
                peers.plan.insert(1, completion(summary="Private. Draft." + OVERSIZED))
                peers.plan[-1] = call(
                    "submit_autonomous_result", outcome={"summary": "Checked."}
                )
            elif index == 1:
                peers.plan[-1] = completion(summary=detailed)
            peers.requests, peers.remote = [], []
            with patch_environment.dict(
                os.environ,
                {
                    "DAEDALUS_INTERNAL_API_TOKEN": fixture["headers"][
                        "x-daedalus-internal-token"
                    ]
                },
            ):
                result = run_once(
                    store=store, user_id=owner, task_id=task["id"], backend=client
                )
            require(
                result["outcome"]["status"] == "completed",
                "Worker did not commit the check",
            )
            require(
                len(peers.requests) == len(peers.plan) and not peers.remote,
                "Unexpected additional work",
            )
            context = json.dumps(peers.requests[0]["input"])
            require(
                ("The last report needed a summary correction" in context)
                == (index == 1),
                "Correction was lost or became permanent",
            )
            require(
                ("Use local time." in context) == (index == 1),
                "Run feedback leaked or was ignored",
            )
            require(
                "Private. Draft." not in context,
                "A rejected draft entered later context",
            )
            run = store.get_state(owner)["runs"][0]
            if index == 0:
                require(
                    run.get("reportCorrection") == "summary_format",
                    "Lost the report correction",
                )
                store.update(
                    owner,
                    lambda state, _: state["runs"][0].update(
                        feedback={"rating": "needs_work", "comment": "Use local time."}
                    ),
                )
            elif index == 1:
                require(
                    run["outcome"]["summary"] == detailed,
                    "The committed result lost requested detail",
                )
                store.update(owner, lambda state, _: state["runs"][1].pop("feedback"))
            else:
                require(
                    "Section 0" in context and "Section 19" not in context,
                    "The next worker did not receive a bounded excerpt",
                )
    finally:
        store.release_lease(owner)
        store.redis.close()


def main(image, redis_image, preparation):
    peers = CharterPeers()

    def configure(config, port, _runtime_port):
        config["authentication"] = {
            "calendar": {
                "_type": "mcp_oauth2",
                "server_url": "https://calendarmcp.googleapis.com/mcp",
                "client_id": "synthetic",
                "client_secret": "synthetic",
                "redirect_uri": "http://127.0.0.1/unused",
                "scopes": ["https://www.googleapis.com/auth/calendar"],
            }
        }
        config["function_groups"] = {
            group: {
                "_type": "per_user_mcp_client",
                "include": names,
                "defer_discovery": True,
                "discovery_description": f"Synthetic {group}",
                "tool_overrides": {
                    name: {
                        "approval_policy": "auto_approve"
                        if name in WRITES or name == "getRolloutStatus"
                        else "read_only"
                    }
                    for name in names
                },
                "server": {
                    "url": f"http://127.0.0.1:{port}/mcp/{group}",
                    "transport": "streamable-http",
                    **(
                        {"auth_provider": "calendar"}
                        if group == "calendar_mcp_server"
                        else {}
                    ),
                },
            }
            for group, names in GROUPS.items()
        }
        config["functions"].update(
            briefing_renderer_tool={
                "_type": "briefing_renderer",
                "sandbox_tool": "current_datetime_tool",
                "skill_directory": "/skills/daily-summary",
            },
            get_memory={"_type": "daedalus_get_memory"},
            add_memory={"_type": "daedalus_add_memory"},
        )
        config["workflow"].update(
            tools=[
                "current_datetime_tool",
                "briefing_renderer_tool",
                "get_memory",
                "add_memory",
                *GROUPS,
            ],
            max_iterations=20,
            max_history=40,
            max_history_tokens=20000,
        )

    with environment(
        image,
        redis_image,
        peers=peers,
        memory=True,
        configure=configure,
        extra_env=lambda _: {
            "DAEDALUS_PREPARATION": preparation,
            "DAEDALUS_AUTHORIZATION": preparation,
        },
    ) as fixture:
        for user in ("synthetic-alice", "synthetic-bob"):
            fixture["redis"].set(
                token_key(user),
                json.dumps(
                    {
                        "version": 2,
                        "access_token": user + "-grant",
                        "refresh_token": "",
                        "expires_at": time.time() + 3600,
                        "scope": "https://www.googleapis.com/auth/calendar",
                    }
                ),
            )

        def execute(
            kind,
            plan,
            user="synthetic-alice",
            budget=40,
            allowed_tools=None,
            expected_report_failure=None,
            state=None,
        ):
            peers.plan, peers.remote, peers.requests = plan, [], []
            if state is None:
                state = empty_state()
            timestamp = int(time.time() * 1000)
            task = action(kind, f"fixture:{uuid.uuid4().hex}", timestamp)
            if kind == "calendar_event":
                task["payload"] = {
                    "sourceKey": "fixture-event",
                    "sourceUrl": "https://example.org/event",
                    "title": "Fixture event",
                    "applicability": "Synthetic integration check.",
                    "allDay": True,
                    "start": "2099-11-09",
                    "end": "2099-11-10",
                }
            config = CharterConfig(maxToolCalls=budget)
            if kind == "automation":
                config.responsibilities.automations.rules = [
                    AutomationRule(
                        id="custom",
                        title="Calendar task",
                        instructions="Create the requested event and verify it.",
                        allowedTools=allowed_tools,
                    )
                ]
                task["payload"] = {"ruleId": "custom"}
            result = measure(
                fixture,
                user=user,
                extra_headers={
                    "x-daedalus-execution-scope": "autonomy",
                    "x-daedalus-execution-id": task["id"],
                },
                request_fields={
                    "messages": build_messages(
                        config=config,
                        task=task,
                        state=state,
                        timestamp=timestamp,
                    ),
                    "autonomy_task": {
                        "id": task["id"],
                        "kind": kind,
                        "max_tool_calls": budget,
                        **(
                            {"allowed_tools": allowed_tools}
                            if kind == "automation"
                            else {}
                        ),
                    },
                    "autonomy_output_schema": output_schema(),
                },
            )
            if expected_report_failure is not None:
                require(
                    result["done"]
                    and result["terminal"] == "error"
                    and not result["answer"],
                    "Invalid report published content or lost its terminal error",
                )
                require(len(result["errors"]) == 1, "Expected a single terminal error")
                error = result["errors"][0]["error"]
                require(
                    error.get("code") == "invalid_autonomy_report"
                    and error.get("mutation_attempted") is expected_report_failure
                    and error.get("reason") in ("summary_format", "report_validation")
                    and error.get("submissions") in (2, 3),
                    "Missing report failure or incorrect mutation receipt",
                )
                require(
                    len(peers.requests) == len(plan),
                    "Unexpected number of publication attempts",
                )
                first_submission = next(
                    i
                    for i, proposal in enumerate(plan)
                    if proposal["name"] == "submit_autonomous_result"
                )
                for request in peers.requests[first_submission + 1 :]:
                    require(
                        [tool["name"] for tool in request["tools"]]
                        == ["submit_autonomous_result"],
                        "Report repair reopened the research menu",
                    )
                return
            require(
                result["done"] and not result["errors"],
                f"Charter request failed: {result}",
            )
            # An HTTP success is useful only if the worker can commit it.
            state["actions"][task["id"]] = task
            finish(
                state,
                task["id"],
                parse_structured_output(result["answer"]),
                config,
                timestamp,
            )
            return json.loads(result["answer"])

        if preparation == "rust":
            available = fixture["client"].get(
                fixture["base"] + "/internal/autonomy/capabilities",
                headers={**fixture["headers"], "x-user-id": "synthetic-alice"},
            )
            require(available.status_code == 200, "Capability discovery failed")
            require(
                "calendar_mcp_server__create_event" in available.json()["tools"],
                "Connected non-Hue service missing from automation catalog",
            )
            missing_grant = fixture["client"].get(
                fixture["base"] + "/internal/autonomy/capabilities",
                headers={**fixture["headers"], "x-user-id": "synthetic-no-grant"},
            )
            require(
                missing_grant.status_code == 200,
                "Missing grant broke other capabilities",
            )
            require(
                not any(
                    name.startswith("calendar_mcp_server__")
                    for name in missing_grant.json()["tools"]
                ),
                "Automation catalog leaked another user's calendar access",
            )
            require(not peers.remote, "Capability discovery executed a service tool")

        # A draft can be malformed and also lack a read after the last write.
        # No part of its claimed verification can survive into the final report.
        facts = [f"Fixture {n} was inspected." for n in range(3)]
        detailed = "\n\n".join(
            f"Section {n}\nThe inspection covered three fixtures. All three passed."
            for n in range(20)
        )
        result = execute(
            "automation",
            [
                call("get_memory", query="Earlier inspections"),
                *(call("add_memory", memory=fact) for fact in facts),
                completion(summary=detailed, evidence=[]),
                call("add_memory", memory="Another write must not run."),
                call("get_memory", query="Inspected fixtures"),
                completion(summary=detailed),
            ],
            allowed_tools=["get_memory", "add_memory"],
        )
        require(
            peers.memories == facts
            and peers.recalls == ["Earlier inspections", "Inspected fixtures"]
            and result["outcome"]["mutationAttempted"]
            and result["outcome"]["summary"] == detailed
            and result["outcome"]["status"] == "completed",
            "Verification or report repair dropped a finding or repeated a write",
        )
        for request in peers.requests[5:7]:
            require(
                {tool["name"] for tool in request["tools"]}
                == {"get_memory", "submit_autonomous_result"},
                "Verification needs the authorized memory read and no other action",
            )
        require(
            [tool["name"] for tool in peers.requests[-1]["tools"]]
            == ["submit_autonomous_result"],
            "A completed read must close verification",
        )

        # A miss, a failed service read and a missing grant must never turn a
        # premature success into a verified result. No new operations are granted.
        for allowed in (["add_memory"], ["add_memory", "get_memory"]):
            can_read = "get_memory" in allowed
            result = execute(
                "automation",
                [
                    call("add_memory", memory="A pending fixture."),
                    completion(),
                    call("get_memory", query="Missing fixture"),
                    *([completion("partial")] if can_read else []),
                    completion("uncertain", summary="Check the saved facts."),
                ],
                allowed_tools=allowed,
            )
            require(
                result["outcome"]["status"] == "uncertain"
                and result["outcome"]["mutationAttempted"]
                and peers.recalls.count("Missing fixture") == int(can_read),
                "Missing memory evidence or a missing grant was treated as verified",
            )

        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event", id="one"),
                completion(evidence=[]),
                call("calendar_mcp_server__list_events", id="unreachable"),
                completion(),
                completion("uncertain", summary="Check the calendar."),
            ],
            allowed_tools=[
                "calendar_mcp_server__create_event",
                "calendar_mcp_server__list_events",
            ],
        )
        require(
            result["outcome"]["status"] == "uncertain"
            and [item["name"] for item in peers.remote]
            == ["create_event", "list_events"],
            "A failed service read cleared verification or led to replay",
        )

        # A prose answer can also be premature. A failed read can use the
        # spare turn for a second read within the original budget.
        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event", id="retry"),
                None,
                call("calendar_mcp_server__list_events", id="unreachable"),
                call("calendar_mcp_server__list_events", id="retry"),
                completion(),
            ],
            allowed_tools=[
                "calendar_mcp_server__create_event",
                "calendar_mcp_server__list_events",
            ],
        )
        require(
            result["outcome"]["status"] == "completed"
            and [item["name"] for item in peers.remote]
            == ["create_event", "list_events", "list_events"],
            "The verification retry was lost or repeated the write",
        )

        # A second premature draft must neither renew the window nor use up
        # a report correction needed after the successful verification read.
        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event", id="revised"),
                completion(summary=OVERSIZED),
                completion(evidence=[]),
                call("calendar_mcp_server__list_events"),
                completion(evidence=[]),
                completion(summary=detailed),
            ],
            allowed_tools=[
                "calendar_mcp_server__create_event",
                "calendar_mcp_server__list_events",
            ],
        )
        require(
            result["outcome"]["status"] == "completed"
            and result["outcome"]["summary"] == detailed
            and [item["name"] for item in peers.remote]
            == ["create_event", "list_events"]
            and [tool["name"] for tool in peers.requests[-1]["tools"]]
            == ["submit_autonomous_result"],
            "A premature draft prevented safe verification and correction",
        )

        # Each successful read retires only its own service. No read may use
        # a sixth call, even if the malformed report needs correction.
        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event", id="two"),
                call("add_memory", memory="A second fixture."),
                completion(evidence=[]),
                call("calendar_mcp_server__list_events"),
                call("get_memory", query="Second fixture"),
                completion(summary=""),
                call("submit_autonomous_result", outcome={"summary": detailed}),
            ],
            budget=5,
            allowed_tools=[
                "calendar_mcp_server__create_event",
                "calendar_mcp_server__list_events",
                "get_memory",
                "add_memory",
            ],
        )
        require(
            result["outcome"]["summary"] == detailed
            and result["outcome"]["mutationAttempted"]
            and [item["name"] for item in peers.remote]
            == ["create_event", "list_events"]
            and {t["name"] for t in peers.requests[5]["tools"]}
            == {"get_memory", "submit_autonomous_result"}
            and all(
                [t["name"] for t in request["tools"]] == ["submit_autonomous_result"]
                for request in peers.requests[6:]
            ),
            "Verification crossed services or reopened action tools during correction",
        )

        check_edition(fixture, peers)
        check_next_run(fixture, peers, detailed)

        # A user-created non-Hue task can write through its saved tools. Other
        # operations in that same connected service remain outside its scope.
        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__update_event", id="outside-scope"),
                call("calendar_mcp_server__create_event", id="custom-event"),
                call("calendar_mcp_server__list_events"),
                completion(),
            ],
            allowed_tools=[
                "calendar_mcp_server__create_event",
                "calendar_mcp_server__list_events",
            ],
        )
        require(
            [item["name"] for item in peers.remote] == ["create_event", "list_events"],
            "Custom task failed its saved service/tool scope",
        )
        require(
            result["outcome"]["mutationAttempted"], "Custom mutation was not tracked"
        )
        selected = {
            "calendar_mcp_server__connect",
            "calendar_mcp_server__create_event",
            "calendar_mcp_server__list_events",
            "current_datetime_tool",
            "submit_autonomous_result",
        }
        for request in peers.requests:
            offered = {tool["name"] for tool in request["tools"]}
            require(
                offered <= selected
                and "update_event" not in json.dumps(request["tools"]),
                "Custom discovery advertised an unrelated operation",
            )
        require(
            {tool["name"] for tool in peers.requests[1]["tools"]} == selected,
            "Custom discovery dropped a selected operation or helper",
        )
        result = execute(
            "automation",
            [
                call("calendar_mcp_server__connect"),
                completion("failed", summary="The saved operation is unavailable."),
            ],
            allowed_tools=["calendar_mcp_server__unavailable"],
        )
        require(
            result["outcome"]["status"] == "failed"
            and "No saved operation" in peers.outputs[-1]["output"]
            and not peers.remote,
            "A connection without a selected operation claimed success",
        )

        # Two different drafts can produce the same additionalProperties
        # diagnostic. A final correction must not rerun the saved operation.
        custom_read = [
            call("k8s_mcp_server__connect"),
            call("k8s_mcp_server__getResource", id="app"),
        ]
        result = execute(
            "automation",
            [
                *custom_read,
                completion(unexpected="PRIVATE"),
                completion(other="PRIVATE"),
                completion("partial", summary="One check is still pending."),
            ],
            allowed_tools=["k8s_mcp_server__getResource"],
        )
        require(
            result["outcome"]["status"] == "partial"
            and [item["name"] for item in peers.remote] == ["getResource"]
            and len(peers.requests) == 5
            and all(
                [tool["name"] for tool in request["tools"]]
                == ["submit_autonomous_result"]
                for request in peers.requests[-2:]
            ),
            "A revised custom report lost its final correction or repeated a read",
        )

        # Count the connection too. The last read should go straight to
        # reporting, without needing a sixth proposal to reveal the limit.
        result = execute(
            "automation",
            [
                call("k8s_mcp_server__connect"),
                *[call("k8s_mcp_server__getResource", id=f"app-{i}") for i in range(4)],
                completion("partial", summary="One check is still pending."),
            ],
            allowed_tools=["k8s_mcp_server__getResource"],
            budget=5,
        )
        require(
            result["outcome"]["status"] == "partial"
            and len(peers.remote) == 4
            and len(peers.requests) == 6
            and [tool["name"] for tool in peers.requests[-1]["tools"]]
            == ["submit_autonomous_result"],
            "The exhausted custom task still advertised service operations",
        )
        for remaining in (2, 1):
            request = peers.requests[5 - remaining]
            receipt = request["input"][-1]
            require(
                receipt["type"] == "function_call_output"
                and f"Remaining tool calls: {remaining}." in receipt["output"]
                and any(
                    tool["name"] == "k8s_mcp_server__getResource"
                    for tool in request["tools"]
                ),
                "Missing or incorrect remaining allowance on a tool continuation",
            )

        # Reproduce structural and semantic failures with the actual worker
        # schema. Only completion is retried; the initial clock read runs once.
        game = {
            "sourceKey": "fixture-game",
            "sourceUrl": "https://example.org/game",
            "sport": "football",
            "opponent": "Fixture",
            "status": "scheduled",
            "start": "2099-11-09T12:00:00-05:00",
        }
        valid = completion()
        valid["arguments"]["games"] = [game]
        variants = []
        invalid = copy.deepcopy(valid)
        invalid["arguments"]["games"] = json.dumps([game])
        invalid["arguments"]["outcome"]["private-extra-key"] = "PRIVATE-VALUE"
        variants.append((invalid, "Allowed fields:"))
        for field, value, hint in [
            ("start", "2099-11-09T12:00:00", "explicit UTC offset"),
            ("sourceUrl", "PRIVATE-INVALID-URL", "HTTP(S) URL"),
        ]:
            invalid = copy.deepcopy(valid)
            invalid["arguments"]["games"][0][field] = value
            variants.append((invalid, hint))
        invalid = copy.deepcopy(valid)
        invalid["arguments"]["games"].append(copy.deepcopy(game))
        variants.append((invalid, "must be unique"))
        invalid = copy.deepcopy(valid)
        invalid["arguments"]["outcome"]["evidence"] = []
        variants.append((invalid, "require evidence"))
        invalid = copy.deepcopy(valid)
        invalid["arguments"]["calendarEvents"] = [
            {
                "sourceKey": "fixture-event",
                "sourceUrl": "https://example.org/event",
                "title": "Fixture",
                "applicability": "Fixture",
                "allDay": True,
                "start": "2099-11-09",
                "end": "2099-11-08",
            }
        ]
        variants.append((invalid, "end must follow start"))
        invalid = copy.deepcopy(valid)
        invalid["arguments"]["outcome"]["observedState"] = {"fixture": "x" * 32768}
        variants.append((invalid, "32768 serialized UTF-8 bytes"))
        for note, hint in [
            (OVERSIZED, f"{RESULT_CHARACTER_LIMIT} characters"),
            ("   ", "nonempty text"),
        ]:
            invalid = copy.deepcopy(valid)
            invalid["arguments"]["outcome"]["summary"] = note
            variants.append((invalid, hint))
        for invalid, hint in variants:
            result = execute(
                "sports_discovery",
                [
                    call("current_datetime_tool"),
                    invalid,
                    copy.deepcopy(valid),
                ],
            )
            require(result["games"] == [game], "Corrected games were not published")
            require(len(peers.requests) == 3, "Completion correction replayed research")
            feedback = json.dumps(peers.outputs)
            require(hint in feedback, "Correction lacks actionable validation feedback")
            require(
                "PRIVATE" not in feedback and "private-extra-key" not in feedback,
                "Correction leaked private argument values or keys",
            )

        # Detailed findings, paragraph breaks and lists survive on the first try.
        full = copy.deepcopy(valid)
        full["arguments"]["outcome"]["summary"] = detailed
        result = execute("sports_discovery", [full])
        require(
            result["outcome"]["summary"] == detailed and len(peers.requests) == 1,
            "Formatting triggered a needless retry or shortened the result",
        )
        # Fixing a missing note with an oversized result needs a different hint.
        absent = copy.deepcopy(valid)
        del absent["arguments"]["outcome"]["summary"]
        oversized = copy.deepcopy(valid)
        oversized["arguments"]["outcome"]["summary"] = OVERSIZED
        result = execute(
            "sports_discovery",
            [call("current_datetime_tool"), absent, oversized, full],
        )
        require(
            result["games"] == [game]
            and len(peers.requests) == 4
            and result["outcome"]["summary"] == detailed,
            "Summary repair lost the observations or repeated the source read",
        )
        feedback = [item["output"] for item in peers.outputs[-2:]]
        require(
            "nonempty text" in feedback[0]
            and f"{RESULT_CHARACTER_LIMIT} characters" in feedback[1],
            "The model could not distinguish a missing and oversized result",
        )
        for request in peers.requests[-2:]:
            require(
                [tool["name"] for tool in request["tools"]]
                == ["submit_autonomous_result"],
                "Summary repair offered action tools",
            )
        still_oversized = completion(summary=OVERSIZED + "more")
        result = execute("sports_discovery", [oversized, still_oversized])
        require(result["games"] == [game], "A revision silently dropped the game")
        revision = call(
            "submit_autonomous_result", outcome={"summary": "One game found."}
        )
        # A full replacement can be valid while silently dropping the game.
        # Keep the original work even if the first draft had no usable note.
        missing = copy.deepcopy(valid)
        del missing["arguments"]["outcome"]["summary"]
        missing["arguments"]["notes"] = "Schedule verified."
        blank = copy.deepcopy(missing)
        blank["arguments"]["outcome"]["summary"] = "   "
        for draft in (missing, blank):
            state = empty_state()
            result = execute(
                "sports_discovery",
                [
                    call("current_datetime_tool"),
                    draft,
                    completion(summary="One game found."),
                ],
                state=state,
            )
            pending = [
                item["payload"]["sourceKey"]
                for item in state["actions"].values()
                if item["kind"] == "game_lighting" and item["status"] == "pending"
            ]
            require(
                pending == [game["sourceKey"]]
                and result["notes"] == "Schedule verified."
                and result["outcome"]["summary"] == "One game found."
                and len(peers.requests) == 3,
                "Correcting a missing note lost the scheduled game or repeated work",
            )
        execute("sports_discovery", [missing, missing], expected_report_failure=False)
        for note in (" ", OVERSIZED):
            original = copy.deepcopy(valid)
            original["arguments"]["outcome"]["summary"] = note
            original["arguments"]["notes"] = "Keep this finding."
            result = execute("sports_discovery", [original, revision])
            require(
                result["games"] == [game]
                and result["notes"] == "Keep this finding."
                and result["outcome"]["evidence"]
                == valid["arguments"]["outcome"]["evidence"]
                and result["outcome"]["summary"] == "One game found.",
                "Summary correction changed findings",
            )
            offered = peers.requests[-1]["tools"]
            require(
                len(offered) == 1
                and list(
                    offered[0]["parameters"]["properties"]["outcome"]["properties"]
                )
                == ["summary"],
                "Summary correction exposed unrelated fields",
            )
        for kind in (
            "sports_discovery",
            "calendar_discovery",
            "cluster_maintenance",
            "evolution",
        ):
            result = execute(
                kind, [call("current_datetime_tool"), still_oversized, still_oversized]
            )
            require(
                result["outcome"]["status"] == "completed"
                and result["outcome"]["evidence"]
                and len(peers.requests) == 3,
                "Completed read lost to repeated formatting errors",
            )
        unsafe = completion("partial", summary=OVERSIZED)
        execute("sports_discovery", [unsafe, unsafe], expected_report_failure=False)
        # A skipped item rules out a generic fallback. Keep the findings and
        # let a changed note use the last correction even for the same limit.
        limited = copy.deepcopy(oversized)
        limited["arguments"]["outcome"]["skipped"] = ["Unknown kickoff time"]
        limited["arguments"]["notes"] = "Check the next schedule."
        state = empty_state()
        note = "One game found and one kickoff time still unknown."
        concise = call("submit_autonomous_result", outcome={"summary": note})
        result = execute(
            "sports_discovery",
            [call("current_datetime_tool"), limited, still_oversized, concise],
            state=state,
        )
        require(
            len(peers.requests) == 4
            and result["outcome"]["summary"] == note
            and result["outcome"]["skipped"] == ["Unknown kickoff time"]
            and result["notes"] == "Check the next schedule."
            and result["games"] == [game]
            and [
                item["payload"]["sourceKey"]
                for item in state["actions"].values()
                if item["kind"] == "game_lighting" and item["status"] == "pending"
            ]
            == [game["sourceKey"]],
            "A revised note lost a verified game or the unfinished work",
        )
        for request in peers.requests[-2:]:
            tools = request["tools"]
            require(
                [tool["name"] for tool in tools] == ["submit_autonomous_result"]
                and list(tools[0]["parameters"]["properties"]["outcome"]["properties"])
                == ["summary"],
                "Note correction reopened the research or findings menu",
            )
        execute(
            "sports_discovery",
            [limited, still_oversized, completion(summary=OVERSIZED + "last")],
            expected_report_failure=False,
        )
        execute(
            "cluster_maintenance",
            [
                call("k8s_mcp_server__connect"),
                call("k8s_mcp_server__rolloutRestart", id="once"),
                call("k8s_mcp_server__getEvents"),
                still_oversized,
                oversized,
            ],
            expected_report_failure=True,
        )
        require(
            [i["name"] for i in peers.remote] == ["rolloutRestart", "getEvents"],
            "Report repair repeated the write",
        )
        result = execute(
            "sports_discovery",
            [call("current_datetime_tool"), oversized, oversized],
        )
        require(
            result["games"] == [game]
            and result["outcome"]["evidence"]
            == valid["arguments"]["outcome"]["evidence"]
            and result["outcome"]["summary"]
            == "The schedule check found 1 game (1 scheduled)."
            and len(peers.requests) == 3,
            "Exhausted prose repair lost a verified discovery or retried research",
        )
        duplicate = copy.deepcopy(oversized)
        duplicate["arguments"]["games"].append(game)
        execute(
            "sports_discovery", [duplicate, duplicate], expected_report_failure=False
        )
        # A valid observation in the wrong task would otherwise be rejected
        # only by the scheduler, after the model lost the chance to repair it.
        calendar = completion()
        calendar["arguments"]["calendarEvents"] = [
            {
                "sourceKey": "fixture-event",
                "sourceUrl": "https://example.org/event",
                "title": "Fixture",
                "applicability": "Synthetic",
                "allDay": True,
                "start": "2099-11-09",
                "end": "2099-11-10",
            }
        ]
        result = execute("calendar_discovery", [valid, calendar])
        require(
            result.get("calendarEvents") == calendar["arguments"]["calendarEvents"]
            and "Only sports discovery" in json.dumps(peers.outputs)
            and len(peers.requests) == 2,
            "Cross-task observations escaped publication checks",
        )

        # At the tool budget, keep only the publisher available. The first
        # rejection exposes both fields. Fixing just the summary leaves a
        # different diagnostic, which still needs a correction of its own.
        invalid_summary = completion(summary="", evidence=[])
        missing_evidence = completion(evidence=[])
        reads = [
            call("calendar_mcp_server__connect"),
            *[call("calendar_mcp_server__list_events") for _ in range(5)],
        ]
        result = execute(
            "calendar_discovery",
            [*reads, invalid_summary, missing_evidence, calendar],
            budget=5,
        )
        require(
            result["outcome"]["status"] == "completed"
            and result["calendarEvents"] == calendar["arguments"]["calendarEvents"],
            "Corrected report lost its findings",
        )
        require(
            len(peers.requests) == 9, "Repair replayed research or exceeded its budget"
        )
        require(
            [item["name"] for item in peers.remote] == ["list_events"] * 4,
            "The rejected read or a replay reached the calendar",
        )
        for request in peers.requests[-3:]:
            require(
                [tool["name"] for tool in request["tools"]]
                == ["submit_autonomous_result"],
                "Report repair offered action tools",
            )
        feedback = [item["output"] for item in peers.outputs[-2:]]
        require(
            "/outcome/summary" in feedback[0] and "/outcome/evidence" in feedback[0],
            "Independent publication errors were hidden",
        )
        require(
            "/outcome/evidence" in feedback[1]
            and "/outcome/summary" not in feedback[1],
            "Corrected summary was still rejected",
        )

        # Repeating an unresolved failure stops early. Even changing errors
        # may spend at most two corrections. Keep the attempted-write receipt.
        with ThreadPoolExecutor(max_workers=1) as pool:
            chat = pool.submit(measure, fixture, message="CONCURRENT_TEXT_ONLY")
            try:
                require(peers.chat_open.wait(15), "Interactive stream did not open")
                execute(
                    "calendar_discovery",
                    [call("current_datetime_tool"), missing_evidence, missing_evidence],
                    expected_report_failure=False,
                )
            finally:
                peers.finish_chat.set()
            answer = chat.result(timeout=15)
            require(
                answer["terminal"] == "stop"
                and answer["done"]
                and not answer["errors"]
                and answer["answer"] == "Synthetic text response 雪🌲.",
                "Charter failure interrupted the interactive answer",
            )
        execute(
            "calendar_event",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event", id="once"),
                call("calendar_mcp_server__list_events"),
                invalid_summary,
                missing_evidence,
                completion(observedState={"fixture": "x" * 32768}),
            ],
            expected_report_failure=True,
        )
        require(
            [item["name"] for item in peers.remote] == ["create_event", "list_events"],
            "Repair replayed the calendar write",
        )

        for user in ("synthetic-alice", "synthetic-bob"):
            start, end = {"date": "2026-11-09"}, {"date": "2026-11-14"}
            result = execute(
                "calendar_event",
                [
                    call("calendar_mcp_server__connect"),
                    call("calendar_mcp_server__create_event", start=start, end=end),
                    call("calendar_mcp_server__list_events"),
                    completion(
                        externalId="event-one",
                        observedState={"start": start, "end": end},
                    ),
                ],
                user,
            )
            require(
                result["outcome"]["mutationAttempted"],
                "Mutation receipt was not stamped",
            )
            require(
                [item["authorization"] for item in peers.remote]
                == [f"Bearer {user}-grant"] * 2,
                "Calendar grant crossed users",
            )
            require(
                peers.remote[0]["arguments"] == {"start": start, "end": end},
                "Date-only calendar arguments shifted",
            )

        start = {"dateTime": "2026-11-09T18:00:00-05:00", "timeZone": "America/Detroit"}
        end = {"dateTime": "2026-11-09T20:00:00-05:00", "timeZone": "America/Detroit"}
        execute(
            "calendar_event",
            [
                call("calendar_mcp_server__connect"),
                call(
                    "calendar_mcp_server__update_event",
                    id="event-one",
                    start=start,
                    end=end,
                ),
                call("calendar_mcp_server__list_events"),
                completion(
                    externalId="event-one", observedState={"start": start, "end": end}
                ),
            ],
        )
        require(
            peers.remote[0]["name"] == "update_event"
            and peers.remote[0]["arguments"]["start"] == start,
            "Timed reconciliation was blocked or lost its Eastern offset",
        )

        execute(
            "calendar_discovery",
            [
                call("calendar_mcp_server__connect"),
                call("calendar_mcp_server__create_event"),
                completion("failed"),
            ],
        )
        require(not peers.remote, "Calendar discovery dispatched a write")
        require(
            all(
                tool["name"] != "calendar_mcp_server__create_event"
                and "create_event" not in tool.get("description", "")
                and "browser authorization" not in tool.get("description", "")
                for request in peers.requests
                for tool in request["tools"]
            ),
            "Calendar discovery offered a write",
        )

        result = execute(
            "calendar_discovery",
            [call("calendar_mcp_server__connect"), completion("deferred")],
            user="synthetic-no-grant",
        )
        require(
            not peers.remote and not result["outcome"]["mutationAttempted"],
            "Missing grant dispatched a request",
        )
        require(
            "oauth_required" not in json.dumps(peers.outputs),
            "Background work started consent",
        )

        result = execute(
            "game_lighting",
            [
                call("hue_mcp_server__connect"),
                call("hue_mcp_server__get_light", id="unreachable"),
                call("hue_mcp_server__set_light_state", id="reachable", on=True),
                call("hue_mcp_server__get_light", id="reachable"),
                completion("partial", skipped=["unreachable"]),
            ],
        )
        require(
            result["outcome"]["skipped"] == ["unreachable"],
            "Partial lighting evidence lost",
        )
        require(
            [item["name"] for item in peers.remote]
            == ["get_light", "set_light_state", "get_light"],
            "Unreachable light blocked reachable lighting or caused an extra write",
        )

        result = execute(
            "cluster_maintenance",
            [
                call("k8s_mcp_server__connect"),
                call("k8s_mcp_server__helmUpgrade", id="app"),
                call(
                    "k8s_mcp_server__deleteResource",
                    kind="Pod",
                    resourceType="PersistentVolumeClaim",
                ),
                call("k8s_mcp_server__rolloutRestart", id="app"),
                call("k8s_mcp_server__rolloutRestart", id="app"),
                completion("deferred"),
                completion("partial"),
                call("k8s_mcp_server__getRolloutStatus", id="app"),
                completion("partial"),
            ],
        )
        require(
            [item["name"] for item in peers.remote]
            == ["rolloutRestart", "getRolloutStatus"],
            "Upgrade, volume delete, or duplicate mutation escaped the charter",
        )
        require(
            result["outcome"]["mutationAttempted"],
            "An attempted repair was allowed to defer",
        )
        require(
            "no successful subsequent state read" in json.dumps(peers.outputs),
            "Unverified repair completion was not rejected",
        )

        backup_name = "daedalus-autonomy-backup-fixture"
        original = json.loads(json.dumps(peers.config_map))
        backup = f"kubectl create configmap {backup_name} --namespace=home --context=house --from-literal='snapshot={json.dumps(original)}'"
        read_backup = f"kubectl get configmap {backup_name} --namespace=home --context=house -o json"
        patch = 'kubectl patch configmap app --namespace=home --context=house --type=merge --patch=\'{"data":{"timeout":"30"}}\''
        execute(
            "cluster_maintenance",
            [
                call("k8s_mcp_server__connect"),
                call("k8s_mcp_server__getResource", id="app"),
                call("k8s_mcp_server__runKubectlCommand", command=patch),
                call("k8s_mcp_server__runKubectlCommand", command=backup),
                call("k8s_mcp_server__runKubectlCommand", command=patch),
                call("k8s_mcp_server__runKubectlCommand", command=read_backup),
                call(
                    "k8s_mcp_server__runKubectlCommand",
                    command=patch.replace("--context=house", "--context=other"),
                ),
                call("k8s_mcp_server__runKubectlCommand", command=patch),
                call("k8s_mcp_server__getResource", id="app"),
                call(
                    "k8s_mcp_server__execInPod",
                    id="app-pod",
                    command=[
                        "curl",
                        "--fail",
                        "--silent",
                        "--show-error",
                        "--max-time",
                        "10",
                        "http://127.0.0.1:8080/health",
                    ],
                ),
                completion(),
            ],
        )
        require(
            peers.backups[backup_name] == original
            and peers.config_map["data"]["timeout"] == "30",
            "Backup or cluster-managed patch was lost",
        )
        commands = [
            item["arguments"]["command"]
            for item in peers.remote
            if item["name"] == "runKubectlCommand"
        ]
        require(
            commands == [backup, read_backup, patch],
            "Unbacked or cross-context patch reached the cluster",
        )

        result = execute(
            "calendar_discovery",
            [*[call("current_datetime_tool") for _ in range(6)], completion()],
            budget=5,
        )
        require(
            not result["outcome"]["mutationAttempted"],
            "Read-only budget test marked mutation",
        )
        require(
            "Tool budget reached" in json.dumps(peers.outputs),
            "Tool budget was not enforced",
        )
        print(
            json.dumps(
                {
                    "preparation": preparation,
                    "calendar_user_isolation": True,
                    "no_background_consent": True,
                    "lighting_partial_result": True,
                    "upgrade_and_replay_rejected": True,
                    "cluster_backup_before_patch": True,
                    "application_probe": True,
                    "budget_enforced": True,
                    "report_recovery": True,
                    "verification_recovery": True,
                    "detailed_results": True,
                    "next_run_feedback": True,
                    "rendered_edition": True,
                    "concurrent_chat_completed": True,
                }
            )
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--redis-image", required=True)
    parser.add_argument("--preparation", choices=["rust", "python"], default="rust")
    args = parser.parse_args()
    main(args.image, args.redis_image, args.preparation)
