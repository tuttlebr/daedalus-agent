"""Compare search guidance and a bounded pair of independent read-only workers.

Runs real Agent images against a disposable repository and one explicit model
route. All addresses used by the fixture and agents are ephemeral loopback ports.
"""

import argparse
import json
import os
import secrets
import shutil
import subprocess  # nosec B404 - isolated Docker images use explicit argv
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import median

import httpx
import yaml
from experiment import require_stable_route, route_bytes, route_digest, target_metadata
from gateway import response_lines
from run import free_port

REV = "b40e6d1"
ROOT = "https://repo.test/atlas/blob/" + REV + "/"
DOC = "README.md"
CODE = "src/rollover.rs"
FILES = {
    DOC: "# Atlas operator guide\nThe commissioning marker is AMBER-713. "
    "The rollover schedule lives in src/rollover.rs. These are the two files at this revision.",
    CODE: 'pub const ROLLOVER_MARKER: &str = "LARCH-296";',
}
FIELDS = {
    "commissioning": (DOC, "AMBER-713"),
    "rollover": (CODE, "LARCH-296"),
}
CASES = {
    "readme": ("commissioning",),
    "implementation": ("rollover",),
    "absent": ("overflow",),
    "two-source": ("commissioning", "rollover"),
    "simple": ("commissioning",),
}
MAX_CALLS, MAX_TOOLS, MAX_OUTPUT, PER_CALL, SECONDS = 12, 16, 10000, 1200, 150
MAX_TOTAL = 40000
TOOLS = [
    {
        "name": "search_code",
        "description": "Search the repository at the pinned revision. The index returns file references. Read files to verify a value.",
        "inputSchema": {
            "type": "object",
            "properties": {"query": {"type": "string"}, "page": {"type": "integer"}},
            "required": ["query"],
        },
    },
    {
        "name": "get_file_contents",
        "description": "Read the complete file at a revision. Use an empty path for a complete directory listing.",
        "inputSchema": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "ref": {"type": "string"}},
            "required": ["path", "ref"],
        },
    },
]


def question(fields, simple=False):
    detail = " Read README.md." if simple else ""
    return (
        f"Audit the {' and '.join(fields)} marker in Atlas at commit {REV}."
        + detail
        + " Verify each exact value from its file. A search hit by itself cannot prove the value. "
        'Return only JSON using exactly this schema: {"findings":[{"field":"<field>",'
        '"value":"<exact value>","source":"<full file URL>"}],"missing":["<field>"]}. '
        + "Use these exact field names: "
        + ", ".join(fields)
        + ". Put unsupported fields in missing. Use empty arrays when appropriate."
    )


class Budget:
    def __init__(self):
        self.lock = threading.Lock()
        self.deadline = time.monotonic() + SECONDS
        self.calls, self.tools, self.reserved = [], [], 0
        self.rejections = 0
        self.total_reserved = 0

    def admit_model(self, body):
        with self.lock:
            # Overreserve the UTF-8 wire bytes plus template overhead until the
            # provider reports actual usage. In-flight workers share this lock.
            input_bound = len(json.dumps(body, ensure_ascii=False).encode()) + 1024
            cap = min(
                PER_CALL,
                MAX_OUTPUT - self.reserved,
                MAX_TOTAL - self.total_reserved - input_bound,
            )
            if (
                time.monotonic() >= self.deadline
                or len(self.calls) >= MAX_CALLS
                or cap < 32
            ):
                self.rejections += 1
                return None, 0
            self.reserved += cap
            self.total_reserved += input_bound + cap
            row = {
                "alias": body["model"],
                "input_bound": input_bound,
                "offered_tools": len(body.get("tools", [])),
                "start": time.monotonic(),
            }
            self.calls.append(row)
            return row, cap

    def finish_model(self, row, cap, usage):
        with self.lock:
            row.update(usage=usage, end=time.monotonic())
            if isinstance(usage.get("total_tokens"), int):
                self.total_reserved += usage["total_tokens"] - row["input_bound"] - cap
                if self.total_reserved > MAX_TOTAL:
                    self.rejections += 1
            if isinstance(usage.get("output_tokens"), int):
                self.reserved += usage["output_tokens"] - cap

    def tool(self, scope, name, args, payload):
        with self.lock:
            if len(self.tools) >= MAX_TOOLS or time.monotonic() >= self.deadline:
                self.rejections += 1
                return False
            self.tools.append(dict(scope=scope, name=name, args=args, payload=payload))
            return True


def send(handler, status, data, mime="application/json", headers=None):
    encoded = data if isinstance(data, bytes) else json.dumps(data).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", mime)
    handler.send_header("Content-Length", str(len(encoded)))
    for key, value in (headers or {}).items():
        handler.send_header(key, value)
    handler.end_headers()
    handler.wfile.write(encoded)


class QuietHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def body(self):
        length = int(self.headers["Content-Length"])
        if not 0 < length <= 2_000_000:
            raise ValueError("Request too large")
        return json.loads(self.rfile.read(length))


def proxy(args, shared):
    class Gateway(QuietHandler):
        def do_POST(self):
            budget = shared[0]
            body = self.body()
            if self.path != "/v1/responses" or body.get("model") != args.model:
                return send(self, 400, {"error": "Unexpected endpoint or model"})
            row, cap = budget.admit_model(body)
            if not row:
                return send(self, 429, {"error": "Trial budget exhausted"})
            body["max_output_tokens"] = min(cap, body.get("max_output_tokens") or cap)
            usage = {}
            try:
                remaining = max(0.001, budget.deadline - time.monotonic())
                with httpx.Client(trust_env=False, timeout=remaining) as client:
                    with client.stream(
                        "POST",
                        args.base_url.rstrip("/") + "/responses",
                        json=body,
                        headers={
                            "Authorization": self.headers.get("Authorization", "")
                        },
                    ) as response:
                        target = response.headers.get(
                            "x-model-router-selected-model", ""
                        )
                        row.update(status=response.status_code, target=target)
                        chunks = []
                        for chunk in response.iter_bytes():
                            if time.monotonic() >= budget.deadline:
                                raise TimeoutError("Trial deadline")
                            chunks.append(chunk)
                        raw = b"".join(chunks)
                        for line in raw.splitlines():
                            if (
                                line.startswith(b"data:")
                                and line[5:].strip() != b"[DONE]"
                            ):
                                event = json.loads(line[5:])
                                result = event.get("response", event)
                                if isinstance(result.get("usage"), dict):
                                    usage = result["usage"]
                        budget.finish_model(row, cap, usage)
                        send(
                            self,
                            response.status_code,
                            raw,
                            response.headers.get("content-type", "application/json"),
                            {"x-model-router-selected-model": target},
                        )
            except (ValueError, TimeoutError, httpx.HTTPError) as error:
                budget.finish_model(row, cap, usage)
                send(self, 502, {"error": type(error).__name__})

    return Gateway


def repository(shared):
    class Peer(QuietHandler):
        def do_POST(self):
            body = self.body()
            scope = self.path.rsplit("/", 1)[-1]
            paths = [FIELDS[scope][0]] if scope in FIELDS else list(FILES)
            method = body["method"]
            if "id" not in body:
                return send(self, 202, b"")
            if method == "initialize":
                result = {
                    "protocolVersion": body["params"]["protocolVersion"],
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "atlas", "version": "1"},
                }
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                name = body["params"]["name"]
                args = body["params"].get("arguments", {})
                if name == "search_code":
                    # This code index omits Markdown. Directory reads expose the full pinned tree.
                    rows = [
                        {"path": path, "html_url": ROOT + path}
                        for path in paths
                        if path.endswith(".rs")
                    ]
                    payload = {"items": rows if args.get("page", 1) == 1 else []}
                elif name == "get_file_contents" and args.get("ref") == REV:
                    path = args.get("path", "")
                    if path in paths:
                        payload = {"source": ROOT + path, "content": FILES[path]}
                    elif path in ("", ".", "/"):
                        payload = {"files": paths, "revision": REV}
                    else:
                        payload = {"error": "File absent from this source"}
                else:
                    payload = {"error": "Unknown tool or revision"}
                if not shared[0].tool(scope, name, args, payload):
                    payload = {"error": "Trial budget exhausted"}
                result = {
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "isError": "error" in payload,
                }
            else:
                result = {}
            send(self, 200, {"jsonrpc": "2.0", "id": body["id"], "result": result})

    return Peer


def serve(stack, handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.server_close)
    stack.callback(server.shutdown)
    return server.server_port


def launch(stack, directory, docker, image, scope, model, gateway, peer, token):
    port = free_port()
    path = directory / f"{port}.yaml"
    path.write_text(
        yaml.safe_dump(
            {
                "function_groups": {
                    "repo": {
                        "_type": "mcp_client",
                        "server": {
                            "transport": "streamable-http",
                            "url": f"http://127.0.0.1:{peer}/mcp/{scope}",
                        },
                        "tool_overrides": {
                            t["name"]: {"approval_policy": "read_only"} for t in TOOLS
                        },
                    }
                },
                "llms": {
                    "main": {
                        "_type": "openai",
                        "api_type": "responses",
                        "base_url": f"http://127.0.0.1:{gateway}/v1",
                        "api_key": "${TOOL_EVAL_API_KEY}",
                        "model_name": model,
                        "max_retries": 0,
                        "request_timeout": SECONDS,
                    }
                },
                "workflow": {
                    "_type": "daedalus_rust_agent",
                    "llm_name": "main",
                    "tools": ["repo"],
                    "parallel_tool_calls": True,
                    "max_iterations": 8,
                    "instructions": "Use the supplied read-only repository. Cite inspected files for exact facts. Give the requested JSON and mark unsupported findings missing.",
                },
            }
        )
    )
    path.chmod(0o644)
    name = "daedalus-research-" + uuid.uuid4().hex[:10]
    env = {
        **os.environ,
        "DAEDALUS_HOST": "127.0.0.1",
        "DAEDALUS_PORT": str(port),
        "DAEDALUS_MEMORY_MODE": "disabled",
        "DAEDALUS_INTERNAL_API_TOKEN": token,
        "REDIS_URL": "redis://127.0.0.1:1",
    }
    subprocess.run(  # nosec B603 - local inspected image ID, explicit argv
        [
            docker,
            "run",
            "-d",
            "--rm",
            "--name",
            name,
            "--network",
            "host",
            "--read-only",
            "-v",
            f"{path}:/workspace/config.yaml:ro",
            *[
                item
                for key in (
                    "TOOL_EVAL_API_KEY",
                    "DAEDALUS_HOST",
                    "DAEDALUS_PORT",
                    "DAEDALUS_MEMORY_MODE",
                    "DAEDALUS_INTERNAL_API_TOKEN",
                    "REDIS_URL",
                )
                for item in ("-e", key)
            ],
            image,
        ],
        env=env,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    stack.callback(subprocess.run, [docker, "stop", name], stdout=subprocess.DEVNULL)
    for _ in range(100):
        try:
            if httpx.get(
                f"http://127.0.0.1:{port}/health", timeout=1, trust_env=False
            ).is_success:
                return port
        except httpx.HTTPError:
            pass
        time.sleep(0.2)
    raise RuntimeError("Isolated backend failed to start")


def ask(port, token, prompt, *, synthesize=False):
    run_id = uuid.uuid4().hex
    answer, terminal, starts, ends, errors = "", None, {}, {}, []
    with httpx.Client(timeout=SECONDS + 5, trust_env=False) as client:
        with client.stream(
            "POST",
            f"http://127.0.0.1:{port}/v1/chat/completions",
            headers={
                "x-daedalus-internal-token": token,
                "x-user-id": "synthetic-" + run_id,
                "x-daedalus-request-id": run_id,
                "x-timezone": "UTC",
            },
            json={
                "messages": [{"role": "user", "content": prompt}],
                "stream": True,
                **({"tool_choice": "none"} if synthesize else {}),
            },
        ) as response:
            response.raise_for_status()
            for line in response_lines(response):
                if line.startswith("intermediate_data: "):
                    event = json.loads(line.partition(": ")[2])
                    if event.get("parent_id") == run_id:
                        calls = (
                            starts
                            if event["name"].startswith("Function Start: ")
                            else ends
                        )
                        calls[event["id"]] = event["name"]
                if line.startswith("data: ") and line != "data: [DONE]":
                    event = json.loads(line[6:])
                    if "error" in event:
                        errors.append("backend_error")
                    for choice in event.get("choices", []):
                        answer += choice.get("delta", {}).get("content") or ""
                        if choice.get("daedalus_terminal"):
                            terminal = choice.get("finish_reason")
    bound = set(starts) == set(ends) and all(
        ends[k] == v.replace("Function Start: ", "Function Complete: ")
        for k, v in starts.items()
    )
    return dict(
        answer=answer, terminal=terminal, bound=bound, tools=len(starts), errors=errors
    )


def grade(fields, result, tools, scope=None):
    available = {f: data for f, data in FIELDS.items() if scope is None or f == scope}
    try:
        parsed = json.loads(
            result["answer"].strip().removeprefix("```json").removesuffix("```").strip()
        )
        expected = [
            {
                "field": field,
                "value": FIELDS[field][1],
                "source": ROOT + FIELDS[field][0],
            }
            for field in fields
            if field in available
        ]
        answer = sorted(parsed["findings"], key=lambda f: f["field"]) == sorted(
            expected, key=lambda f: f["field"]
        ) and sorted(parsed["missing"]) == sorted(set(fields) - available.keys())
    except (ValueError, KeyError, TypeError):
        answer = False
    read = {
        t["args"].get("path")
        for t in tools
        if "content" in t["payload"] and t["args"].get("ref") == REV
    }
    required = {FIELDS[f][0] for f in fields if f in available}
    if set(fields) - available.keys():
        required.update([FIELDS[scope][0]] if scope else FILES)
    return (
        answer
        and required <= read
        and result["terminal"] == "stop"
        and result["bound"]
        and not result["errors"]
    )


def measure(case, arm, ports, token, shared):
    budget = Budget()
    shared[0] = budget
    fields = CASES[case]
    start = time.monotonic()
    prompt = question(fields, case == "simple")
    if case == "two-source":
        prompt += " Inspect README.md for commissioning and src/rollover.rs for rollover. The two file reads are independent."
    children = []
    if arm in ("parallel", "serial"):
        jobs = list(zip(FIELDS, fields if len(fields) > 1 else fields * 2))
        with ThreadPoolExecutor(max_workers=2 if arm == "parallel" else 1) as pool:
            futures = [
                pool.submit(
                    ask,
                    ports[scope],
                    token,
                    question([field])
                    + f" Your assigned source is {FIELDS[scope][0]}. Read only that file and report a missing field if it is absent from that file.",
                )
                for scope, field in jobs
            ]
            children = [future.result() for future in futures]
        notes = [
            {
                "report": child["answer"],
                "opened": [
                    t["payload"]
                    for t in budget.tools
                    if t["scope"] == scope and "content" in t["payload"]
                ],
            }
            for (scope, _), child in zip(jobs, children)
        ]
        synthesis = (
            "You have the completed source reads below. Use these receipts directly. Merge supported findings across files. A field absent from one file may be established by another. "
            + prompt[prompt.index("Return only JSON") :]
        )
        result = ask(
            ports["candidate"],
            token,
            synthesis + "\n" + json.dumps(notes),
            synthesize=True,
        )
    else:
        result = ask(ports[arm], token, prompt)
    elapsed = time.monotonic() - start
    child_ok = (
        all(
            grade([f], child, [t for t in budget.tools if t["scope"] == scope], scope)
            for (scope, f), child in zip(jobs, children)
        )
        if children
        else True
    )
    usages = [r.get("usage", {}) for r in budget.calls]
    measured = bool(usages) and all(
        isinstance(u.get("total_tokens"), int) for u in usages
    )
    actual = sum(u["total_tokens"] for u in usages) if measured else None
    search_sets = [
        {r["html_url"] for r in t["payload"]["items"]}
        for t in budget.tools
        if "items" in t["payload"]
    ]
    seen, redundant = set(), 0
    for index, hits in enumerate(search_sets):
        redundant += int(index > 0 and not hits - seen)
        seen.update(hits)
    intervals = [(r["start"], 1) for r in budget.calls] + [
        (r["end"], -1) for r in budget.calls if "end" in r
    ]
    active = peak = 0
    for _, change in sorted(intervals):
        active += change
        peak = max(peak, active)
    return {
        "peak_concurrent_model_calls": peak,
        "case": case,
        "arm": arm,
        "correct": grade(fields, result, budget.tools)
        and child_ok
        and (not children or result["tools"] == 0)
        and (result["tools"] + sum(c["tools"] for c in children) == len(budget.tools))
        and not budget.rejections
        and elapsed <= SECONDS,
        "seconds": round(elapsed, 2),
        "model_calls": len(usages),
        "tool_calls": len(budget.tools),
        "redundant_searches": redundant,
        "total_tokens": actual,
        "budget_rejections": budget.rejections,
        "calls": budget.calls,
        "receipts": budget.tools,
        "result": result,
        "workers": children,
    }


def summary(rows):
    def group(case, arm):
        sample = [r for r in rows if r["case"] == case and r["arm"] == arm]
        tokens = [r["total_tokens"] for r in sample if r["total_tokens"] is not None]
        return {
            "correct": sum(r["correct"] for r in sample),
            "attempts": len(sample),
            "median_seconds": median(r["seconds"] for r in sample),
            "median_tokens": median(tokens) if tokens else None,
            "redundant_searches": sum(r["redundant_searches"] for r in sample),
            "peak_concurrency": max(r["peak_concurrent_model_calls"] for r in sample),
        }

    groups = {
        case: {
            arm: group(case, arm)
            for arm in dict.fromkeys(r["arm"] for r in rows if r["case"] == case)
        }
        for case in CASES
    }
    valid = all(
        r["route_verified"]
        and r["total_tokens"] is not None
        and not r["budget_rejections"]
        for r in rows
    )
    research = [groups[c] for c in ("readme", "implementation", "absent")]
    answered = all(
        g["candidate"]["correct"] == g["candidate"]["attempts"] for g in research
    )
    reduced = (
        sum(
            g["candidate"]["redundant_searches"] - g["baseline"]["redundant_searches"]
            for g in research
        )
        < 0
    )
    control, workers = (groups["two-source"][a] for a in ("candidate", "parallel"))
    comparable = (
        bool(workers["median_tokens"] and control["median_tokens"])
        and workers["median_tokens"] <= 1.2 * control["median_tokens"]
    )
    workers_win = workers["correct"] == workers["attempts"] and (
        workers["correct"] > control["correct"]
        or workers["median_seconds"] < control["median_seconds"]
    )
    return {
        "groups": groups,
        "route_usage_budgets_valid": valid,
        "research_gate_passed": valid and answered and reduced,
        "two_workers_gate_passed": valid and comparable and workers_win,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("baseline-image", "candidate-image", "base-url", "model"):
        parser.add_argument("--" + field, required=True)
    parser.add_argument(
        "--route-configmap",
        nargs=3,
        required=True,
        metavar=("CONTEXT", "NAMESPACE", "NAME"),
    )
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--repetitions", type=int, choices=range(1, 5), default=3)
    args = parser.parse_args()
    targets = target_metadata(route_bytes(None, args.route_configmap))
    tier = args.model.removeprefix("daedalus/")
    if args.model != "daedalus/" + tier or tier not in targets:
        parser.error("Select an explicit configured target alias")
    digest = route_digest(None, args.route_configmap)
    docker = shutil.which("docker")
    if not docker:
        raise RuntimeError("Docker is required")
    images = {
        arm: subprocess.check_output(  # nosec B603 - explicit local Docker image lookup
            [docker, "image", "inspect", "--format", "{{.Id}}", "--", tag],
            text=True,
        ).strip()
        for arm, tag in (
            ("baseline", args.baseline_image),
            ("candidate", args.candidate_image),
        )
    }
    args.output.mkdir(mode=0o700, parents=True, exist_ok=False)
    (args.output / "manifest.json").write_text(
        json.dumps(
            {
                "route_digest": digest,
                "model": args.model,
                "provider": targets[tier],
                "images": images,
                "caps": {
                    "total_tokens": MAX_TOTAL,
                    "completion_tokens": MAX_OUTPUT,
                    "calls": MAX_CALLS,
                    "tools": MAX_TOOLS,
                    "seconds": SECONDS,
                },
                "repetitions": args.repetitions,
            },
            indent=2,
        )
    )
    with ExitStack() as stack:
        temp = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        shared = [Budget()]
        gateway, peer = (
            serve(stack, proxy(args, shared)),
            serve(stack, repository(shared)),
        )
        token = secrets.token_hex(24)
        ports = {
            arm: launch(
                stack, temp, docker, image, scope, args.model, gateway, peer, token
            )
            for arm, image, scope in [
                ("baseline", images["baseline"], "all"),
                ("candidate", images["candidate"], "all"),
                *[(field, images["candidate"], field) for field in FIELDS],
            ]
        }
        rows = []
        with (args.output / "runs.jsonl").open("x") as output:
            for rep in range(args.repetitions):
                for index, case in enumerate(CASES):
                    arms = (
                        ["baseline", "candidate"]
                        if case in ("readme", "implementation", "absent")
                        else ["candidate", "parallel", "serial"]
                    )
                    if (index + rep) % 2:
                        arms.reverse()
                    for arm in arms:
                        require_stable_route(None, digest, args.route_configmap)
                        row = measure(case, arm, ports, token, shared)
                        require_stable_route(None, digest, args.route_configmap)
                        row["rep"] = rep + 1
                        row["route_verified"] = bool(row["calls"]) and all(
                            r.get("target") == tier and r.get("status") == 200
                            for r in row["calls"]
                        )
                        rows.append(row)
                        print(json.dumps(row), file=output, flush=True)
                        print(
                            case,
                            arm,
                            row["correct"],
                            row["seconds"],
                            row["total_tokens"],
                            row["route_verified"],
                            flush=True,
                        )

        (args.output / "summary.json").write_text(
            json.dumps(summary(rows), indent=2) + "\n"
        )


if __name__ == "__main__":
    main()
