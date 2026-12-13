#!/usr/bin/env python3
"""Compare shared legacy contracts and both current preparation implementations.

The retained image predates required-tool enforcement and batch/decode recovery.
Those current safety contracts run against both candidate profiles, while the
legacy comparison uses a fixed text/clock workload with no explicit profile.
No live providers or production Redis are contacted.
"""

import argparse
import copy
import itertools
import json
import re
import sys
from pathlib import Path

from image_check import compare_preparation, environment, require

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime_http_check import check


def normalize_discovery(request):
    """Compare the same deferred tools after the forced read and MCP error."""
    items = [item for item in request["input"] if isinstance(item, dict)]
    calls = {
        item["call_id"]: item["name"]
        for item in items
        if item.get("type") == "function_call"
    }
    # After a forced deferred read, Python appends the newly available tools
    # while Rust inserts them at the group's original position. Preserve the
    # order within each group and every other tool definition.
    tools = request.get("tools", [])
    if list(calls.values()) == ["fixture_deferred__next_read"] and [
        tool["name"] for tool in tools[-3:]
    ] == [
        "k8s_mcp_server__connect",
        "fixture_deferred__slow_read",
        "fixture_deferred__next_read",
    ]:
        tools.append(tools.pop(-3))
    for item in items:
        if (
            item.get("type") == "function_call_output"
            and calls.get(item.get("call_id")) == "k8s_mcp_server__getEvents"
        ):
            # Only the nested JSON uses different separator whitespace.
            try:
                envelope = json.loads(item["output"])
                if not isinstance(envelope, dict) or envelope.get("status") != "error":
                    continue
                content = json.loads(envelope["content"])
            except (KeyError, TypeError, json.JSONDecodeError):
                continue  # Leave other error text intact for comparison.
            if (
                isinstance(content, dict)
                and isinstance(content.get("error"), dict)
                and content["error"].get("type") == "mcp_rpc_error"
            ):
                envelope["content"] = json.dumps(content, separators=(",", ":"))
                item["output"] = json.dumps(envelope, separators=(",", ":"))


def requests_by_conversation(report):
    """Retain ordered rounds while ignoring independent tool completion order."""
    grouped = {}
    for request in copy.deepcopy(report["requests"]):
        if isinstance(request.get("input"), list):
            normalize_discovery(request)
            # Parallel tool results may finish in either order. Only reorder
            # adjacent outputs; never move them past a message or tool call.
            inputs = []
            for outputs, items in itertools.groupby(
                request["input"],
                key=lambda item: isinstance(item, dict)
                and item.get("type") == "function_call_output",
            ):
                batch = list(items)
                if outputs:
                    batch.sort(key=lambda item: json.dumps(item, sort_keys=True))
                inputs.extend(batch)
            request["input"] = inputs
        grouped.setdefault(request["user"], []).append(request)
    return grouped


def compatibility_check(image, redis_image, *, preparation):
    """Compare text/clock requests without the retired baseline profile contract."""
    with environment(
        image, redis_image, minimal=preparation == "rust", memory=False
    ) as fixture:
        client, base, headers, peers = (
            fixture[key] for key in ("client", "base", "headers", "peers")
        )
        for scenario in ("TEXT_ONLY", "BASIC"):
            run = f"compat-v1-{scenario}"
            response = client.post(
                base + "/v1/chat/completions",
                headers={
                    **headers,
                    "x-daedalus-request-id": run,
                    "x-conversation-id": run,
                },
                json={
                    "stream": True,
                    "messages": [{"role": "user", "content": scenario}],
                    "additional_props": {},
                },
            )
            require(response.status_code == 200, f"{run}: HTTP {response.status_code}")
            require('"finish_reason":"stop"' in response.text, f"{run}: no completion")
            answer = (
                "Synthetic text response 雪🌲."
                if scenario == "TEXT_ONLY"
                else "The real datetime tool completed"
            )
            require(answer in response.text, f"{run}: missing answer")
            if scenario == "BASIC":
                require(
                    "Function Complete: current_datetime_tool" in response.text,
                    f"{run}: clock was not executed",
                )
        requests = json.loads(json.dumps(peers.requests))
        for request in requests:
            clocks = {
                item["call_id"]
                for item in request.get("input", [])
                if item.get("type") == "function_call"
                and item.get("name") == "current_datetime_tool"
            }
            for item in request.get("input", []):
                if (
                    item.get("type") == "function_call_output"
                    and item.get("call_id") in clocks
                    and re.fullmatch(
                        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?[+-]\d\d:\d\d",
                        item.get("output", ""),
                    )
                ):
                    item["output"] = "<clock-instant>"
        return {"version": 1, "model_requests": requests}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--redis-image", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    compatible = []
    for name, image, preparation in [
        ("baseline", args.baseline, "python"),
        ("candidate", args.candidate, "rust"),
        ("candidate-python", args.candidate, "python"),
    ]:
        report = compatibility_check(image, args.redis_image, preparation=preparation)
        (args.output / f"compatibility-{name}.json").write_text(
            json.dumps(report, indent=2) + "\n"
        )
        compatible.append(report)
    # Reuse the existing, explicit three-field tool-policy compatibility rule.
    # Current Python/Rust requests must match without any such adjustment.
    compare_preparation(compatible[1], compatible[0], compatible[2])

    reports = []
    for name, preparation in [("candidate", "rust"), ("candidate-python", "python")]:
        report = args.output / f"{name}.json"
        check(
            image=args.candidate,
            redis_image=args.redis_image,
            preparation=preparation,
            report=report,
        )
        reports.append(requests_by_conversation(json.loads(report.read_text())))
    require(
        reports[0] == reports[1],
        f"Current preparation difference: compare {args.output}",
    )
    print(
        "Legacy text/clock compatibility and full current HTTP/model/tool "
        "contracts passed in both preparation modes. Clock instants normalized; "
        "round ordering retained within each conversation."
    )


if __name__ == "__main__":
    main()
