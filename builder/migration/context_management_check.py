#!/usr/bin/env python3
"""Exercise grouped evidence through the built Agent and a disposable Redis archive."""

import argparse
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from image_check import environment, require
from leaf_check import measure
from research_check import ResearchPeers, fixture

MARKER = "_daedalus_compacted_tool_output"
FACT = "雪🌲7391"
URL = "https://sources.test/station/"


class GroupPeers(ResearchPeers):
    def __init__(self):
        super().__init__()
        self.research_enabled = False
        self.history = []
        self.case = "hard"
        self.window = 4500
        self.reads = []
        self.rejections = 0
        self.fact = FACT
        self.fact_position = 91
        self.plan = [("webscrape_tool", {"url": URL + str(i)}) for i in range(4)]

    def handler(self):
        peers = self

        class Handler(super().handler()):
            def do_GET(self):
                index = int(
                    parse_qs(urlsplit(self.path).query)["url"][0].rsplit("/", 1)[1]
                )
                peers.reads.append(index)
                fact = peers.fact if index == 0 else f"station-{index}"
                data = (
                    "<html><head><meta charset='utf-8'><title>Station</title></head><body><p>"
                    + "An ordinary observation. " * peers.fact_position
                    + f"Verification code: {fact}."
                    + " An ordinary observation." * (185 - peers.fact_position)
                    + "</p></body></html>"
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                peers.history.append(body)
                tools = {t["name"] for t in body.get("tools", [])}
                outputs = {
                    i["call_id"]: i["output"]
                    for i in body["input"]
                    if i.get("type") == "function_call_output"
                }
                self.gateway = False
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                if peers.window:
                    self.send_header("x-model-router-selected-model", "fixture")
                    self.send_header("x-switchyard-context-window", str(peers.window))
                self.end_headers()
                self.close_connection = True
                size = len(json.dumps(body["input"], ensure_ascii=False))
                if peers.case in ("hard", "unknown", "no-store") and size > 16000:
                    peers.rejections += 1
                    self.event(
                        {
                            "type": "error",
                            "sequence_number": 0,
                            "message": f"The decoder prompt (length {size}) is longer than the maximum model length of 16000.",
                        }
                    )
                    return
                if not outputs:
                    items = [
                        self.call(name, args, str(i))
                        for i, (name, args) in enumerate(peers.plan)
                    ]
                elif (
                    peers.case == "chosen"
                    and "call_list" not in outputs
                    and "manage_context" in tools
                ):
                    items = [self.call("manage_context", {"operation": "list"}, "list")]
                elif (
                    peers.case == "chosen"
                    and "call_list" in outputs
                    and "call_collapse" not in outputs
                    and "manage_context" in tools
                ):
                    rows = json.loads(outputs["call_list"])["receipts"]
                    tags = [r["tag"] for r in rows if not r["archived"]][:2]
                    items = [
                        self.call(
                            "manage_context",
                            {
                                "operation": "collapse",
                                "tags": tags,
                                "summary": "Two earlier station reports.",
                            },
                            "collapse",
                        )
                    ]
                else:
                    archived = [
                        text
                        for key, text in outputs.items()
                        if key.startswith("call_")
                        and key[-1].isdigit()
                        and MARKER in text
                    ]
                    if archived and "call_reopen" not in outputs:
                        marker = json.loads(
                            outputs["call_0"]
                            if MARKER in outputs.get("call_0", "")
                            else archived[0]
                        )
                        items = [
                            self.call(
                                "tool_output_retriever_tool",
                                {
                                    "reference": marker[MARKER]["reference"],
                                    "query": "Verification code",
                                },
                                "reopen",
                            )
                        ]
                    else:
                        supported = any(
                            peers.fact in value for value in outputs.values()
                        )
                        answer = peers.fact if supported else "MISSING"
                        items = [
                            {
                                "type": "message",
                                "id": "msg_final",
                                "role": "assistant",
                                "status": "completed",
                                "content": [
                                    {
                                        "type": "output_text",
                                        "text": answer,
                                        "annotations": [],
                                    }
                                ],
                            }
                        ]
                for i, item in enumerate(items):
                    self.event(
                        {
                            "type": "response.output_item.added",
                            "output_index": i,
                            "item": {
                                **item,
                                "status": "in_progress",
                                **(
                                    {"content": []} if item["type"] == "message" else {}
                                ),
                            },
                        }
                    )
                    if item["type"] == "message":
                        self.event(
                            {
                                "type": "response.output_text.delta",
                                "output_index": i,
                                "content_index": 0,
                                "delta": item["content"][0]["text"],
                            }
                        )
                    self.event(
                        {
                            "type": "response.output_item.done",
                            "output_index": i,
                            "item": item,
                        }
                    )
                tokens = (
                    len(json.dumps(body["input"], ensure_ascii=False))
                    + len(json.dumps(body["tools"]))
                ) // 4
                self.event(
                    {
                        "type": "response.completed",
                        "response": {
                            "id": "resp_fixture",
                            "object": "response",
                            "created_at": 1,
                            "status": "completed",
                            "model": "fixture",
                            "output": items,
                            "usage": {
                                "input_tokens": tokens,
                                "output_tokens": 20,
                                "total_tokens": tokens + 20,
                            },
                        },
                    }
                )

        return Handler


def run(image, redis_image, report_path, trace_path):
    summaries = []
    for prep, case, window in (
        ("rust", "hard", 4500),
        ("rust", "unknown", None),
        ("rust", "chosen", 6950),
        ("rust", "short", 524288),
        ("rust", "no-store", 4500),
        ("python", "hard", 4500),
    ):
        peers = GroupPeers()
        peers.case, peers.window = case, window
        with fixture(
            image,
            redis_image,
            peers,
            preparation=prep,
            context_management=True,
            model_edits=case == "chosen",
        ) as env:
            if case == "no-store":
                env["redis"].execute_command("ACL", "SETUSER", "backend", "-set")
            result = measure(
                env,
                message="Read the four station reports. Return station zero's exact verification code.",
            )
        originals = {
            e["id"]: e["payload"]
            for e in result["ends"]
            if e["name"] == "Function Complete: webscrape_tool"
        }
        snapshots = []
        for body in peers.history:
            outputs = [
                i for i in body["input"] if i.get("type") == "function_call_output"
            ]
            markers = {}
            for item in outputs:
                if item["call_id"] not in originals:
                    continue
                value = (
                    json.loads(item["output"]) if item["output"].startswith("{") else {}
                )
                if MARKER in value:
                    markers[item["call_id"]] = value
            snapshots.append(
                {
                    "input_chars": len(json.dumps(body["input"], ensure_ascii=False)),
                    "archived": list(markers),
                    "sources": [m["source"] for m in markers.values()],
                    "menu": [t["name"] for t in body.get("tools", [])],
                }
            )
        if trace_path:
            with trace_path.open("a") as stream:
                print(
                    json.dumps(
                        {
                            "case": prep + "-" + case,
                            "requests": peers.history,
                            "originals": originals,
                        },
                        ensure_ascii=False,
                    ),
                    file=stream,
                )
        names = [e["name"].removeprefix("Function Start: ") for e in result["starts"]]
        archived = set().union(*(s["archived"] for s in snapshots))
        row = {
            "preparation": prep,
            "case": case,
            "answer": result["answer"],
            "terminal": result["terminal"],
            "errors": result["errors"],
            "reads": sorted(peers.reads),
            "rejections": peers.rejections,
            "calls": names,
            "frames": snapshots,
            "first_answer_ms": result["first_answer_ms"],
            "completion_ms": result["latency_ms"],
        }
        summaries.append(row)
        report_path.write_text(
            json.dumps(summaries, indent=2, ensure_ascii=False) + "\n"
        )
        require(
            sorted(peers.reads) == [0, 1, 2, 3]
            and len(originals) == 4
            and all(256 < len(s) < 8000 for s in originals.values()),
            f"{prep}/{case}: source replay",
        )
        if case == "no-store":
            require(
                result["errors"] and not archived and peers.rejections == 1,
                "Failed persistence must preserve all originals",
            )
            continue
        require(
            result["terminal"] == "stop"
            and not result["errors"]
            and result["answer"] == FACT,
            f"{prep}/{case}: exact answer",
        )
        if case == "short":
            require(
                not archived and "manage_context" not in snapshots[-1]["menu"],
                "Short control",
            )
        else:
            require(
                archived and names.count("tool_output_retriever_tool") == 1,
                f"{prep}/{case}: exact reopen",
            )
            require(
                peers.rejections == int(case == "unknown"),
                f"{prep}/{case}: overflow handling",
            )
            require(
                all(
                    source.get("url", "").startswith(URL)
                    for s in snapshots
                    for source in s["sources"]
                ),
                "Missing source",
            )
        if case == "chosen":
            require(
                names.count("manage_context") == 2 and len(archived) == 2,
                "Model-selected group",
            )
        print(f"{prep}/{case} passed ({len(peers.history)} requests)", flush=True)


def sandbox_check(image, redis_image):
    from export_llm_sandbox import execution
    from llm_sandbox_check import SandboxPeer, scenarios
    from nvidia_docs_check import secure_peer

    sandbox = SandboxPeer()
    peers = GroupPeers()
    peers.case, peers.fact = "sandbox", "SBOX-4831"
    receipt = execution()
    receipt["stdout"] = (
        ("ordinary log line " * 1100) + "Verification code: " + peers.fact
    )
    sandbox.reset({"responses": {"/v1/execute": [{"body": receipt}]}})
    with secure_peer(sandbox) as secure:
        case = next(
            c
            for c in scenarios(secure["endpoint"], "", secure["bad_endpoint"])
            if c["name"] == "argv"
        )
        peers.plan = [("sandbox", case["steps"][0]["input"])]

        def configure(config, *_):
            config["functions"] = {
                "sandbox": case["config"],
                "tool_output_retriever_tool": {"_type": "tool_output_retriever"},
            }
            config["workflow"].update(
                tools=list(config["functions"]), context_management_enabled=True
            )

        with environment(
            image,
            redis_image,
            minimal=True,
            memory=False,
            peers=peers,
            configure=configure,
            fixture_mounts=[(secure["root"], secure["root"])],
            extra_env=lambda _: secure["environment"],
        ) as env:
            result = measure(env)
    require(
        result["answer"] == peers.fact and not result["errors"],
        "Sandbox output unavailable",
    )
    require(
        sum(c["path"] == "/v1/execute" for c in sandbox.calls) == 1,
        "Repeated sandbox execution",
    )
    model_receipt = next(
        i["output"]
        for i in peers.history[1]["input"]
        if i.get("type") == "function_call_output"
    )
    metadata = json.loads(model_receipt)["source"]["execution_receipt"]
    require(
        peers.fact not in metadata
        and all(
            t in metadata
            for t in ("Request ID:", "Exit code:", "Collected file", "Truncated:")
        ),
        "Sandbox receipt lost status or artifacts",
    )
    print("Sandbox execution and exact archived stdout passed", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--redis-image", required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument(
        "--trace", type=Path, help="Write synthetic requests for offline rendering"
    )
    args = parser.parse_args()
    if args.trace:
        args.trace.write_text("")
    run(args.image, args.redis_image, args.report, args.trace)
    sandbox_check(args.image, args.redis_image)
