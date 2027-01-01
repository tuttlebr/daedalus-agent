"""Typed calls to one owner-scoped GitHub or Kubernetes origin.

The authority binds scope to the owner, operation, resource and pinned origin.
Each scope also carries the owner ID for an independent equality check.
GitHub scopes pin the repository node and approved commit. Work branches
also pin the account, upstream and branch, and an existing ref and file
allowlist for commits. Only use credentials unable to bypass protection.
Kubernetes scopes pin cluster, namespace and object UID. Cluster identifies
the configured origin and never becomes a caller-selected context. The
scale scope adds operator limits. A repair scope binds a saved rule to
one Deployment, container, CPU change, disruption budget, Service and
EndpointSlice. Cooldown and attempt counts live on the Deployment. They
survive rule edits until an operator reviews and resets them.
See connector_tests.test_infrastructure.examples for exact configuration.

send rechecks authority for each call. Its backup method must durably store
and independently read back the original object inside the trusted adapter.
No raw Kubernetes objects, file contents, provider errors or logs leave here.
"""

import base64
import re
import time
from copy import deepcopy
from urllib.parse import urlencode

from .contract import Denied, Request, encode, identifier, require

ROWS = {
    "github.read_commit": "G1",
    "github.create_branch": "G2",
    "github.push_files": "G2",
    "github.create_pull_request": "G3",
    "kubernetes.status": "K1",
    "kubernetes.logs": "K2",
    "kubernetes.scale": "K3",
    "kubernetes.exec": "K4",
    "kubernetes.repair": "K5",
}


def _fields(value, keys):
    require(type(value) is dict and set(value) == set(keys.split()))


def _match(value, pattern):
    require(isinstance(value, str) and re.fullmatch(pattern, value))
    return value


def _number(value, low=0, high=2**31 - 1):
    require(type(value) is int and low <= value <= high)
    return value


def _name(value):
    return _match(value, r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _sha(value):
    return _match(value, r"[0-9a-f]{40}")


def _github_scope(req, scope):
    args = req.args
    keys = "owner repository_id base"
    if req.operation == "github.read_commit":
        _fields(scope, keys)
        _fields(args, "base")
    else:
        keys += " upstream_id account_id branch protections_enforced"
        create = req.operation == "github.create_branch"
        _fields(scope, keys if create else keys + " ref_id paths")
        _fields(args, "base branch" if create else "base branch files")
        require(scope["protections_enforced"] is True)
        require(identifier(scope["upstream_id"]) != scope["repository_id"])
        identifier(scope["account_id"])
        require(
            _match(args["branch"], r"daedalus/[a-z0-9][a-z0-9-]{0,62}")
            == scope["branch"]
        )
        if not create:
            identifier(scope["ref_id"])
            require(type(scope["paths"]) is list)
            files = args["files"]
            require(type(files) is dict and 1 <= len(files) <= 8)
            for path, text in files.items():
                require(
                    isinstance(path, str)
                    and len(path) <= 240
                    and path in scope["paths"]
                )
                for part in path.split("/"):
                    _match(part, r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")
                    require(part.lower() != "codeowners" and not part.endswith("."))
                require(
                    isinstance(text, str)
                    and text
                    and not re.search(r"[\x00\ud800-\udfff]", text)
                )
            require(len(encode(files)) <= 48 * 1024)
    identifier(scope["repository_id"])
    require(_sha(args["base"]) == scope["base"])


def _kubernetes_scope(req, scope, row):
    keys = "owner cluster namespace uid "
    args = req.args
    if row == "K2":
        _fields(scope, keys + "pod container")
        _fields(args, "container seconds lines")
        _name(scope["pod"])
        require(_name(args["container"]) == scope["container"])
        _number(args["seconds"], 1, 900)
        _number(args["lines"], 1, 100)
    else:
        keys += "deployment"
        if row == "K1":
            _fields(scope, keys)
            _fields(args, "")
        elif row == "K3":
            _fields(scope, keys + " operator environment minimum maximum")
            _fields(args, "uid resource_version replicas rollback_replicas")
            require(
                scope["operator"] is True
                and scope["environment"] in ("dev", "test", "staging")
            )
            require(args["uid"] == scope["uid"])
            identifier(args["resource_version"])
            low = _number(scope["minimum"], 1, 100)
            high = _number(scope["maximum"], low, 100)
            old = _number(args["rollback_replicas"], low, high)
            new = _number(args["replicas"], low, high)
            require(1 <= abs(old - new) <= 2)
        else:
            _fields(
                scope,
                keys
                + " policy rule revision pdb container from_mcpu to_mcpu cooldown_seconds max_attempts service service_uid slice",
            )
            _fields(args, "policy")
            require(req.rule == scope["rule"] and req.revision == scope["revision"])
            require(identifier(args["policy"]) == scope["policy"])
            _name(scope["container"])
            _name(scope["pdb"])
            _name(scope["service"])
            _name(scope["slice"])
            identifier(scope["service_uid"])
            old = _number(scope["from_mcpu"], 10, 4000)
            # Reduce an unschedulable request by at most 25 percent.
            _number(scope["to_mcpu"], max(10, (3 * old + 3) // 4), old - 1)
            _number(scope["cooldown_seconds"], 60, 86400)
            _number(scope["max_attempts"], 1, 3)
        _name(scope["deployment"])
    _name(scope["namespace"])
    identifier(scope["cluster"])
    identifier(scope["uid"])


def validate(req: Request, scope: dict) -> None:
    req.check()
    require(type(scope) is dict and scope.get("owner") == req.owner)
    row = ROWS.get(req.operation)
    require(row and row not in ("G3", "K4"))
    if row in ("G2", "K2", "K3"):
        require(req.mode == "interactive")
    if row == "K5":
        require(req.mode == "unattended")
    if row.startswith("G"):
        _github_scope(req, scope)
    else:
        _kubernetes_scope(req, scope, row)


# Static documents keep provider methods and selections outside model control.
_COMMIT = """query Read($repo:ID!, $base:GitObjectID!) {
  node(id:$repo) { ... on Repository {
    id object(oid:$base) { ... on Commit { oid additions deletions } }
  } }
}"""
_FORK = """query Work($repo:ID!, $base:GitObjectID!, $branch:String!) {
  node(id:$repo) { ... on Repository {
    id object(oid:$base) { ... on Commit { oid } }
    isFork owner { id } parent { id } defaultBranchRef { name }
    ref(qualifiedName:$branch) { id name target { oid } branchProtectionRule { id } }
  } }
}"""
_CREATE = """mutation Branch($input:CreateRefInput!) {
  createRef(input:$input) { ref { id name target { oid } } }
}"""
_PUSH = """mutation Commit($input:CreateCommitOnBranchInput!) {
  createCommitOnBranch(input:$input) { commit { oid parents(first:1) { nodes { oid } } } }
}"""


def _graphql(send, query, variables):
    reply = send("POST", "/graphql", {"query": query, "variables": variables})
    require("errors" not in reply and type(reply.get("data")) is dict)
    return reply["data"]


def _github(req, scope, send):
    variables = {"repo": scope["repository_id"], "base": scope["base"]}
    read = req.operation == "github.read_commit"
    if not read:
        variables["branch"] = "refs/heads/" + scope["branch"]
    repo = _graphql(send, _COMMIT if read else _FORK, variables)["node"]
    commit = repo["object"]
    require(repo["id"] == scope["repository_id"] and commit["oid"] == scope["base"])
    if read:
        return {
            "oid": commit["oid"],
            "additions": _number(commit["additions"]),
            "deletions": _number(commit["deletions"]),
        }
    require(repo["isFork"] is True and repo["owner"]["id"] == scope["account_id"])
    require(repo["parent"]["id"] == scope["upstream_id"])
    require(repo["defaultBranchRef"]["name"] != scope["branch"])
    ref = repo["ref"]
    create = req.operation == "github.create_branch"
    if create:
        require(ref is None)
        fields = {
            "repositoryId": scope["repository_id"],
            "name": variables["branch"],
            "oid": scope["base"],
        }
    else:
        require(ref["branchProtectionRule"] is None and ref["name"] == scope["branch"])
        require(ref["id"] == scope["ref_id"] and ref["target"]["oid"] == scope["base"])
        additions = [
            {"path": path, "contents": base64.b64encode(text.encode()).decode()}
            for path, text in sorted(req.args["files"].items())
        ]
        fields = {
            "branch": {"id": scope["ref_id"]},
            "expectedHeadOid": scope["base"],
            "message": {"headline": "Update reviewed files"},
            "fileChanges": {"additions": additions},
        }
    try:
        data = _graphql(send, _CREATE if create else _PUSH, {"input": fields})
        if create:
            created = data["createRef"]["ref"]
            require(
                created["name"] == scope["branch"]
                and created["target"]["oid"] == scope["base"]
            )
            return {"branch": scope["branch"], "oid": scope["base"]}
        saved = data["createCommitOnBranch"]["commit"]
        require(saved["parents"]["nodes"] == [{"oid": scope["base"]}])
        require(_sha(saved["oid"]) != scope["base"])
        return {"branch": scope["branch"], "oid": saved["oid"]}
    except (Denied, KeyError, TypeError, ValueError, AttributeError):
        raise RuntimeError("verification failed") from None


def _object(value, scope, kind, name):
    meta = value["metadata"]
    require(value["kind"] == kind and meta["name"] == scope[name])
    require(
        meta["namespace"] == scope["namespace"] and not meta.get("deletionTimestamp")
    )
    require(meta["uid"] == scope["uid"])
    identifier(meta["resourceVersion"])
    return meta


def _status(deployment, scope):
    meta = _object(deployment, scope, "Deployment", "deployment")
    status = deployment["status"]
    return {
        "uid": scope["uid"],
        "resource_version": meta["resourceVersion"],
        "replicas": _number(deployment["spec"]["replicas"]),
        "ready": _number(status.get("readyReplicas", 0)),
        "available": _number(status.get("availableReplicas", 0)),
        "updated": _number(status.get("updatedReplicas", 0)),
        "observed": _number(status.get("observedGeneration", 0))
        == _number(meta["generation"], 1),
    }


def _logs(req, scope, send):
    path = f"/api/v1/namespaces/{scope['namespace']}/pods/{scope['pod']}"

    def check():
        pod = send("GET", path, None)
        _object(pod, scope, "Pod", "pod")
        require(any(c["name"] == scope["container"] for c in pod["spec"]["containers"]))

    check()
    query = urlencode(
        {
            "container": scope["container"],
            "tailLines": req.args["lines"],
            "sinceSeconds": req.args["seconds"],
            "limitBytes": 16384,
            "timestamps": "true",
        }
    )
    text = send("GET", path + "/log?" + query, None)["text"]
    require(type(text) is str and len(text.encode()) <= 16384)
    check()
    # Only emit fixed labels. Free text may contain credentials in arbitrary formats.
    levels = ("ERROR", "WARN", "INFO", "DEBUG")
    counts = dict.fromkeys((*levels, "other"), 0)
    for line in text.splitlines()[-req.args["lines"] :]:
        tokens = line.upper().split()
        counts[next((level for level in levels if level in tokens), "other")] += 1
    return {"levels": counts}


def _scale(req, scope, send, path):
    args = req.args
    old = send("GET", path, None)
    meta = _object(old, scope, "Scale", "deployment")
    require(meta["resourceVersion"] == args["resource_version"])
    require(_number(old["spec"]["replicas"]) == args["rollback_replicas"])
    update = {
        "apiVersion": "autoscaling/v1",
        "kind": "Scale",
        "metadata": {
            k: meta[k] for k in ("name", "namespace", "uid", "resourceVersion")
        },
        "spec": {"replicas": args["replicas"]},
    }
    result = send("PUT", path, update)
    try:
        saved = _object(result, scope, "Scale", "deployment")
        require(saved["resourceVersion"] != args["resource_version"])
        require(_number(result["spec"]["replicas"]) == args["replicas"])
        return {
            "replicas": args["replicas"],
            "rollback_replicas": args["rollback_replicas"],
            "uid": scope["uid"],
            "resource_version": saved["resourceVersion"],
        }
    except (Denied, KeyError, TypeError):
        raise RuntimeError("verification failed") from None


def _budget(scope, deployment, send):
    namespace = scope["namespace"]
    pdb = send(
        "GET",
        f"/apis/policy/v1/namespaces/{namespace}/poddisruptionbudgets/{scope['pdb']}",
        None,
    )
    meta, status = pdb["metadata"], pdb["status"]
    require(pdb["kind"] == "PodDisruptionBudget" and not meta.get("deletionTimestamp"))
    require(meta["namespace"] == namespace and meta["name"] == scope["pdb"])
    require(_number(status["observedGeneration"]) == _number(meta["generation"], 1))
    selector = pdb["spec"]["selector"]
    _fields(selector, "matchLabels")
    require(
        selector == deployment["spec"]["selector"] and bool(selector["matchLabels"])
    )
    require(
        selector["matchLabels"].items()
        <= deployment["spec"]["template"]["metadata"]["labels"].items()
    )
    _number(status["disruptionsAllowed"], 1)
    require(not status.get("disruptedPods"))
    require(_number(status["expectedPods"]) == deployment["spec"]["replicas"])
    require(_number(status["currentHealthy"]) > _number(status["desiredHealthy"], 1))


def _requests(deployment, scope):
    containers = deployment["spec"]["template"]["spec"]["containers"]
    matches = [c for c in containers if c["name"] == scope["container"]]
    require(len(matches) == 1)
    return matches[0]["resources"]["requests"]


def _service_ready(send, scope, deployment):
    ns = scope["namespace"]
    service = send("GET", f"/api/v1/namespaces/{ns}/services/{scope['service']}", None)
    meta = service["metadata"]
    require(service["kind"] == "Service" and not meta.get("deletionTimestamp"))
    require(
        meta["uid"] == scope["service_uid"]
        and meta["namespace"] == ns
        and meta["name"] == scope["service"]
    )
    require(
        service["spec"]["selector"] == deployment["spec"]["selector"]["matchLabels"]
    )
    require(not service["spec"].get("publishNotReadyAddresses"))
    path = f"/apis/discovery.k8s.io/v1/namespaces/{ns}/endpointslices/{scope['slice']}"
    endpoints = send("GET", path, None)
    meta = endpoints["metadata"]
    require(endpoints["kind"] == "EndpointSlice" and not meta.get("deletionTimestamp"))
    require(meta["name"] == scope["slice"] and meta["namespace"] == ns)
    require(meta["labels"]["kubernetes.io/service-name"] == scope["service"])
    require(
        any(
            o.get("controller") is True
            and o["kind"] == "Service"
            and o["uid"] == scope["service_uid"]
            for o in meta["ownerReferences"]
        )
    )
    return any(
        e["conditions"].get("ready") is True
        and not e["conditions"].get("terminating")
        and e["targetRef"]["kind"] == "Pod"
        and e["targetRef"]["namespace"] == ns
        for e in endpoints["endpoints"]
    )


def _healthy(send, scope, deployment, status):
    conditions = deployment["status"]["conditions"]
    return (
        status["observed"]
        and status["replicas"] > 0
        and all(
            status[k] == status["replicas"] for k in ("ready", "available", "updated")
        )
        and any(c["type"] == "Available" and c["status"] == "True" for c in conditions)
        and not any(
            c["type"] == "Progressing" and c["status"] == "False" for c in conditions
        )
        and _service_ready(send, scope, deployment)
    )


def _check_rollout(send, scope, path, expected, generation, annotations):
    # Only repeat reads. Stop immediately on identity, generation or spec drift.
    for delay in (0, 1, 2, 4, 8):
        if delay:
            time.sleep(delay)
        current = send("GET", path, None)
        after = _status(current, scope)
        require(current["metadata"]["generation"] == generation)
        require(current["spec"] == expected["spec"])
        require(
            all(
                current["metadata"]["annotations"][k] == value
                for k, value in annotations.items()
            )
        )
        if _healthy(send, scope, current, after):
            return after
    raise RuntimeError("verification failed")


def _repair(req, scope, send, path, source, status):
    if _healthy(send, scope, source, status):
        return {"health": "available", "observed": True, "action": "none"}
    require(callable(getattr(send, "backup", None)))
    require(status["observed"] and 0 < status["available"] < status["replicas"])
    require(
        any(
            c["type"] == "Progressing"
            and c["status"] == "False"
            and c.get("reason") == "ProgressDeadlineExceeded"
            for c in source["status"]["conditions"]
        )
    )
    strategy = source["spec"]["strategy"]
    require(not source["spec"].get("paused") and strategy["type"] == "RollingUpdate")
    limit = strategy["rollingUpdate"]["maxUnavailable"]
    require(limit == "0%" or type(limit) is int and limit == 0)
    require(_requests(source, scope)["cpu"] == f"{scope['from_mcpu']}m")
    updated = deepcopy(source)
    annotations = updated["metadata"].setdefault("annotations", {})
    count_key, at_key = "daedalus.ai/repair-count", "daedalus.ai/repair-at"
    require((count_key in annotations) == (at_key in annotations))
    count = int(_match(annotations.get(count_key, "0"), r"[0-9]"))
    now = int(time.time())
    last = int(_match(annotations.get(at_key, "0"), r"[0-9]{1,12}"))
    require(count < scope["max_attempts"] and last + scope["cooldown_seconds"] <= now)
    _budget(scope, source, send)
    require(_service_ready(send, scope, source))
    original = encode(source)
    require(len(original) <= 256 * 1024)
    saved = send.backup(req.resource, scope["policy"], deepcopy(source))
    require(type(saved) is dict and encode(saved) == original)
    # Compare the exact captured object once more before a single conditional write.
    require(encode(send("GET", path, None)) == original)
    _budget(scope, source, send)
    counters = {count_key: str(count + 1), at_key: str(now)}
    annotations.update(counters)
    target = f"{scope['to_mcpu']}m"
    _requests(updated, scope)["cpu"] = target
    result = send("PUT", path, updated)
    try:
        written = _status(result, scope)
        require(written["resource_version"] != status["resource_version"])
        require(
            result["metadata"]["generation"] == source["metadata"]["generation"] + 1
        )
        require(result["spec"] == updated["spec"])
        after = _check_rollout(
            send, scope, path, updated, result["metadata"]["generation"], counters
        )
        return {
            "health": "available",
            "rollback_mcpu": scope["from_mcpu"],
            "backup_version": status["resource_version"],
            **after,
        }
    except (Denied, KeyError, TypeError, AttributeError):
        raise RuntimeError("verification failed") from None


def execute(req: Request, scope: dict, send) -> dict:
    validate(req, scope)
    row = ROWS[req.operation]
    try:
        if row.startswith("G"):
            return _github(req, scope, send)
        if row == "K2":
            return _logs(req, scope, send)
        path = f"/apis/apps/v1/namespaces/{scope['namespace']}/deployments/{scope['deployment']}"
        if row == "K3":
            return _scale(req, scope, send, path + "/scale")
        source = send("GET", path, None)
        status = _status(source, scope)
        if row == "K1":
            return status
        return _repair(req, scope, send, path, source, status)
    except (KeyError, ValueError, TypeError, AttributeError):
        raise Denied() from None
