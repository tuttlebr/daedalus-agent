"""Offline adapters against synthetic, scoped GitHub and Kubernetes responses."""

import unittest
from copy import deepcopy
from dataclasses import replace
from unittest.mock import Mock, patch

from connectors.contract import Denied, Request
from connectors.infrastructure import ROWS, execute, validate

BASE = "a" * 40
BRANCH = "daedalus/review-1"
DEPLOYMENT = "/apis/apps/v1/namespaces/stage/deployments/web"
BUDGET = "/apis/policy/v1/namespaces/stage/poddisruptionbudgets/web-pdb"
POD = "/api/v1/namespaces/stage/pods/web-one"


def examples():
    github = {"owner": "alice", "repository_id": "repo1", "base": BASE}
    yield "G1", "github.read_commit", {"base": BASE}, github
    yield (
        "G2",
        "github.push_files",
        {"branch": BRANCH, "base": BASE, "files": {"docs/intro.md": "Hello"}},
        {
            **github,
            "upstream_id": "upstream",
            "account_id": "account1",
            "branch": BRANCH,
            "protections_enforced": True,
            "ref_id": "ref1",
            "paths": ["docs/intro.md"],
        },
    )
    kubernetes = {
        "owner": "alice",
        "cluster": "cluster1",
        "namespace": "stage",
        "uid": "uid1",
    }
    deployment = {**kubernetes, "deployment": "web"}
    yield "K1", "kubernetes.status", {}, deployment
    yield (
        "K2",
        "kubernetes.logs",
        {"container": "web", "seconds": 90, "lines": 5},
        {
            **kubernetes,
            "pod": "web-one",
            "container": "web",
        },
    )
    yield (
        "K3",
        "kubernetes.scale",
        {
            "uid": "uid1",
            "resource_version": "7",
            "replicas": 4,
            "rollback_replicas": 3,
        },
        {
            **deployment,
            "operator": True,
            "environment": "staging",
            "minimum": 2,
            "maximum": 5,
        },
    )
    yield (
        "K5",
        "kubernetes.repair",
        {"policy": "cpu-v2"},
        {
            **deployment,
            "policy": "cpu-v2",
            "rule": "rule-1",
            "revision": "v1",
            "pdb": "web-pdb",
            "container": "web",
            "from_mcpu": 400,
            "to_mcpu": 350,
            "cooldown_seconds": 300,
            "max_attempts": 2,
            "service": "web",
            "service_uid": "svc1",
            "slice": "web-abcd",
        },
    )


def fixture(row, unattended=False):
    _, operation, args, scope = next(x for x in examples() if x[0] == row)
    identity = (
        ("", "rule-1", "v1", "unattended")
        if unattended or row == "K5"
        else ("chat-1", "", "", "interactive")
    )
    return Request("alice", "run-1", *identity, operation, "target", args), scope


def metadata(name="web"):
    return {
        "name": name,
        "namespace": "stage",
        "uid": "uid1",
        "resourceVersion": "7",
        "generation": 2,
    }


def deployment():
    return {
        "kind": "Deployment",
        "apiVersion": "apps/v1",
        "metadata": metadata(),
        "spec": {
            "replicas": 3,
            "selector": {"matchLabels": {"app": "web"}},
            "strategy": {
                "type": "RollingUpdate",
                "rollingUpdate": {"maxUnavailable": 0},
            },
            "template": {
                "metadata": {"labels": {"app": "web"}},
                "spec": {
                    "containers": [
                        {
                            "name": "web",
                            "image": "preserve",
                            "env": [{"name": "PRIVATE", "value": "sensitive"}],
                            "resources": {"requests": {"cpu": "400m", "memory": "1Gi"}},
                        }
                    ]
                },
            },
        },
        "status": {
            "observedGeneration": 2,
            "readyReplicas": 2,
            "availableReplicas": 2,
            "updatedReplicas": 2,
            "conditions": [
                {
                    "type": "Progressing",
                    "status": "False",
                    "reason": "ProgressDeadlineExceeded",
                    "message": "sensitive",
                }
            ],
        },
    }


class RepairPeer:
    def __init__(self):
        self.target = deployment()
        self.pdb = {
            "kind": "PodDisruptionBudget",
            "metadata": metadata("web-pdb"),
            "spec": {"selector": {"matchLabels": {"app": "web"}}},
            "status": {
                "observedGeneration": 2,
                "disruptionsAllowed": 1,
                "currentHealthy": 2,
                "desiredHealthy": 1,
                "expectedPods": 3,
            },
        }
        self.backup = Mock(
            side_effect=lambda resource, revision, captured: deepcopy(captured)
        )
        self.endpoints = {
            "kind": "EndpointSlice",
            "metadata": {
                **metadata("web-abcd"),
                "labels": {"kubernetes.io/service-name": "web"},
                "ownerReferences": [
                    {"kind": "Service", "uid": "svc1", "controller": True}
                ],
            },
            "endpoints": [
                {
                    "conditions": {"ready": True},
                    "targetRef": {"kind": "Pod", "namespace": "stage"},
                }
            ],
        }
        self.writes = []
        self.healthy = True
        self.reads = 0

    def __call__(self, method, path, body):
        if method == "GET" and path == "/api/v1/namespaces/stage/services/web":
            return {
                "kind": "Service",
                "metadata": metadata() | {"uid": "svc1"},
                "spec": {"selector": {"app": "web"}},
            }
        if (
            method == "GET"
            and path
            == "/apis/discovery.k8s.io/v1/namespaces/stage/endpointslices/web-abcd"
        ):
            return deepcopy(self.endpoints)
        if method == "GET" and path == BUDGET:
            return deepcopy(self.pdb)
        if method == "GET" and path == DEPLOYMENT:
            self.reads += 1
            return deepcopy(self.target)
        if method == "PUT" and path == DEPLOYMENT:
            self.writes.append(body)
            self.target = deepcopy(body)
            self.target["metadata"].update(generation=3, resourceVersion="8")
            response = deepcopy(self.target)
            if self.healthy:
                self.target["status"].update(
                    observedGeneration=3,
                    readyReplicas=3,
                    updatedReplicas=3,
                    availableReplicas=3,
                )
                self.target["status"]["conditions"] = [
                    {"type": "Available", "status": "True"}
                ]
            return response
        raise AssertionError("unrecognized request")


def repository():
    return {
        "id": "repo1",
        "owner": {"id": "account1"},
        "parent": {"id": "upstream"},
        "isFork": True,
        "defaultBranchRef": {"name": "main"},
        "object": {"oid": BASE, "additions": 2, "deletions": 1, "message": "sensitive"},
        "ref": {
            "id": "ref1",
            "name": BRANCH,
            "target": {"oid": BASE},
            "branchProtectionRule": None,
        },
    }


class Infrastructure(unittest.TestCase):
    def test_only_selected_owner_actions(self):
        for row, operation, _, _ in examples():
            req, scope = fixture(row)
            self.assertEqual(ROWS[operation], row)
            validate(req, scope)
            for denied in (
                replace(req, owner="bob"),
                replace(req, args={**req.args, "url": "https://invalid.test"}),
                replace(req, operation="github.create_pull_request"),
                replace(req, operation="kubernetes.exec"),
                replace(req, operation="kubernetes.secrets"),
            ):
                peer = Mock()
                with self.subTest(
                    row=row, operation=denied.operation
                ), self.assertRaises(Denied):
                    execute(denied, scope, peer)
                peer.assert_not_called()
            with self.assertRaises(Denied):
                validate(req, {**scope, "credential": "unexpected"})
            scheduled = fixture(row, True)[0]
            if row in ("G1", "K1", "K5"):
                validate(scheduled, scope)
            else:
                with self.assertRaises(Denied):
                    validate(scheduled, scope)

    def test_commit_projection_and_immutable_selector(self):
        req, scope = fixture("G1")
        peer = Mock(return_value={"data": {"node": repository()}})
        self.assertEqual(
            execute(req, scope, peer), {"oid": BASE, "additions": 2, "deletions": 1}
        )
        method, path, body = peer.call_args.args
        self.assertEqual((method, path), ("POST", "/graphql"))
        self.assertEqual(body["variables"], {"repo": "repo1", "base": BASE})
        with self.assertRaises(Denied):
            execute(replace(req, args={"base": "b" * 40}), scope, peer)
        self.assertEqual(peer.call_count, 1)

    def test_branch_creation_pins_fork_and_commit(self):
        req, scope = fixture("G2")
        req = replace(
            req, operation="github.create_branch", args={"base": BASE, "branch": BRANCH}
        )
        del scope["ref_id"], scope["paths"]
        repo = repository()
        branch = repo["ref"]
        repo["ref"] = None
        peer = Mock(
            side_effect=[
                {"data": {"node": repo}},
                {"data": {"createRef": {"ref": branch}}},
            ]
        )
        self.assertEqual(execute(req, scope, peer)["oid"], BASE)
        self.assertEqual(
            peer.call_args.args[2]["variables"]["input"],
            {
                "name": "refs/heads/" + BRANCH,
                "repositoryId": "repo1",
                "oid": BASE,
            },
        )

    def test_atomic_commit_and_no_mutation_replay(self):
        req, scope = fixture("G2")
        saved = {"oid": "b" * 40, "parents": {"nodes": [{"oid": BASE}]}}
        for reply in (
            {"data": {"createCommitOnBranch": {"commit": saved}}},
            {"errors": [{"message": "sensitive"}]},
        ):
            peer = Mock(side_effect=[{"data": {"node": repository()}}, reply])
            if "errors" in reply:
                with self.assertRaisesRegex(RuntimeError, "verification failed"):
                    execute(req, scope, peer)
            else:
                self.assertEqual(execute(req, scope, peer)["oid"], saved["oid"])
            self.assertEqual(peer.call_count, 2)
            data = peer.call_args.args[2]["variables"]["input"]
            self.assertEqual(data["expectedHeadOid"], BASE)
            self.assertEqual(data["branch"], {"id": "ref1"})
            self.assertEqual(
                data["fileChanges"],
                {"additions": [{"path": "docs/intro.md", "contents": "SGVsbG8="}]},
            )

    def test_wrong_fork_protected_or_moved_ref_cannot_commit(self):
        req, scope = fixture("G2")
        for fields in (
            {"isFork": False},
            {"owner": {"id": "someone"}},
            {"parent": {"id": "other"}},
            {"defaultBranchRef": {"name": BRANCH}},
            *(
                {"ref": repository()["ref"] | {key: value}}
                for key, value in (
                    ("id", "other"),
                    ("target", {"oid": "b" * 40}),
                    ("branchProtectionRule", {"id": "rule"}),
                )
            ),
        ):
            peer = Mock(return_value={"data": {"node": repository() | fields}})
            with self.assertRaises(Denied):
                execute(req, scope, peer)
            self.assertEqual(peer.call_count, 1)

    def test_workflow_and_path_tricks_denied_even_when_configured(self):
        req, scope = fixture("G2")
        for path in (
            ".github/workflows/task.yml",
            ".GITHUB/workflows/run",
            "docs/../workflow",
            ".git/config",
            "CODEOWNERS",
            "a%2fb",
            "/etc/file",
        ):
            args = {**req.args, "files": {path: "test"}}
            with self.assertRaises(Denied):
                validate(replace(req, args=args), {**scope, "paths": [path]})

    def test_status_excludes_manifests_and_free_text(self):
        req, scope = fixture("K1", True)
        peer = Mock(return_value=deployment())
        view = execute(req, scope, peer)
        peer.assert_called_once_with("GET", DEPLOYMENT, None)
        self.assertEqual(view["available"], 2)
        self.assertNotIn("sensitive", repr(view))
        for field, value in (
            ("namespace", "elsewhere"),
            ("uid", "new"),
            ("name", "other"),
        ):
            obj = deployment()
            obj["metadata"][field] = value
            with self.assertRaises(Denied):
                execute(req, scope, Mock(return_value=obj))

    def test_pod_logs_bounded_redacted_and_rechecked(self):
        req, scope = fixture("K2")
        pod = {
            "kind": "Pod",
            "metadata": metadata("web-one"),
            "spec": {"containers": [{"name": "web"}]},
        }
        log = {"text": "date WARN sensitive\ndate DEBUG bearer sensitive"}
        peer = Mock(side_effect=[pod, log, pod])
        result = execute(req, scope, peer)
        self.assertNotIn("sensitive", repr(result))
        self.assertEqual(result["levels"]["WARN"], 1)
        self.assertEqual(
            peer.call_args_list[1].args,
            (
                "GET",
                POD
                + "/log?container=web&tailLines=5&sinceSeconds=90&limitBytes=16384&timestamps=true",
                None,
            ),
        )
        changed = deepcopy(pod)
        changed["metadata"]["uid"] = "new"
        with self.assertRaises(Denied):
            execute(req, scope, Mock(side_effect=[pod, log, changed]))
        with self.assertRaises(Denied):
            execute(req, scope, Mock(side_effect=[pod, {"text": "y" * 16385}]))
        for key, value in (
            ("lines", 101),
            ("seconds", True),
            ("seconds", 901),
            ("container", "other"),
        ):
            with self.assertRaises(Denied):
                validate(replace(req, args=req.args | {key: value}), scope)

    def test_scale_conditional_write_and_rollback(self):
        req, scope = fixture("K3")
        scale = {"kind": "Scale", "metadata": metadata(), "spec": {"replicas": 3}}
        response = deepcopy(scale)
        response["metadata"]["resourceVersion"] = "8"
        response["spec"]["replicas"] = 4
        peer = Mock(side_effect=[scale, response])
        result = execute(req, scope, peer)
        self.assertEqual(result["rollback_replicas"], 3)
        method, path, body = peer.call_args.args
        self.assertEqual((method, path), ("PUT", DEPLOYMENT + "/scale"))
        self.assertEqual(body["metadata"]["uid"], "uid1")
        self.assertEqual(body["metadata"]["resourceVersion"], "7")
        self.assertEqual(body["spec"], {"replicas": 4})
        for key, value in (("uid", "replaced"), ("resourceVersion", "8")):
            stale = deepcopy(scale)
            stale["metadata"][key] = value
            peer = Mock(return_value=stale)
            with self.assertRaises(Denied):
                execute(req, scope, peer)
            self.assertEqual(peer.call_count, 1)
        for tampered in (
            {"operator": False},
            {"environment": "production"},
            {"maximum": 3},
        ):
            with self.assertRaises(Denied):
                validate(req, scope | tampered)
        with self.assertRaises(Denied):
            validate(replace(req, args=req.args | {"replicas": True}), scope)

    @patch("connectors.infrastructure.time.time", return_value=2000000000)
    def test_repair_verifies_backup_writes_only_reviewed_fields_and_checks_health(
        self, clock
    ):
        req, scope = fixture("K5")
        peer = RepairPeer()
        expected = deployment()
        view = execute(req, scope, peer)
        peer.backup.assert_called_once_with("target", "cpu-v2", expected)
        expected["metadata"]["annotations"] = {
            "daedalus.ai/repair-count": "1",
            "daedalus.ai/repair-at": str(clock()),
        }
        expected["spec"]["template"]["spec"]["containers"][0]["resources"]["requests"][
            "cpu"
        ] = "350m"
        self.assertEqual(peer.writes, [expected])
        self.assertEqual(peer.reads, 3)
        self.assertEqual(view["rollback_mcpu"], 400)
        self.assertNotIn("sensitive", repr(view))

    def test_repair_rejects_empty_incomplete_or_changed_backup(self):
        req, scope = fixture("K5")
        altered = deployment()
        altered["metadata"]["uid"] = "replacement"
        for bad in (
            None,
            {},
            {"metadata": metadata()},
            altered,
            deployment() | {"status": {}},
        ):
            peer = RepairPeer()
            peer.backup = Mock(return_value=bad)
            with self.assertRaises(Denied):
                execute(req, scope, peer)
            self.assertFalse(peer.writes)

    def test_healthy_deployment_after_repair_needs_no_further_effect(self):
        req, scope = fixture("K5")
        peer = RepairPeer()
        execute(req, scope, peer)
        peer.backup.reset_mock()
        peer.writes.clear()
        self.assertEqual(
            execute(req, scope, peer),
            {"health": "available", "observed": True, "action": "none"},
        )
        peer.endpoints["endpoints"][0]["conditions"]["ready"] = False
        with self.assertRaises(Denied):
            execute(req, scope, peer)
        peer.backup.assert_not_called()
        self.assertFalse(peer.writes)

    def test_repair_races_and_plan_bounds(self):
        req, scope = fixture("K5")
        for key, value in (
            ("revision", "stale"),
            ("to_mcpu", 299),
            ("max_attempts", 10),
            ("rule", "other"),
        ):
            with self.assertRaises(Denied):
                validate(req, scope | {key: value})
        with self.assertRaises(Denied):
            validate(
                replace(
                    req, rule="", revision="", conversation="chat-1", mode="interactive"
                ),
                scope,
            )
        for change in (
            "replacement",
            "pdb",
            "healthy",
            "cooldown",
            "attempts",
            "version",
            "slice",
        ):
            peer = RepairPeer()
            meta = peer.target["metadata"]
            if change == "replacement":
                meta["uid"] = "new"
            if change == "slice":
                peer.endpoints["metadata"]["ownerReferences"][0]["uid"] = "replacement"
            if change == "pdb":
                peer.pdb["status"]["disruptionsAllowed"] = 0
            if change == "healthy":
                peer.target["status"]["availableReplicas"] = 3
            if change in ("cooldown", "attempts"):
                meta["annotations"] = {
                    "daedalus.ai/repair-count": "2" if change == "attempts" else "1",
                    "daedalus.ai/repair-at": "9999999999"
                    if change == "cooldown"
                    else "0",
                }
            if change == "version":

                def race(resource, revision, captured):
                    meta["resourceVersion"] = "8"
                    return captured

                peer.backup.side_effect = race
            with self.subTest(change=change), self.assertRaises(Denied):
                execute(req, scope, peer)
            self.assertFalse(peer.writes)

    @patch("connectors.infrastructure.time.sleep")
    def test_repair_never_replays_an_unhealthy_outcome(self, sleep):
        req, scope = fixture("K5")
        peer = RepairPeer()
        peer.healthy = False
        with self.assertRaisesRegex(RuntimeError, "verification failed"):
            execute(req, scope, peer)
        self.assertEqual(len(peer.writes), 1)
        self.assertEqual(sleep.call_count, 4)

    @patch("connectors.infrastructure.time.sleep")
    def test_repair_rechecks_the_service_without_replaying_a_write(self, sleep):
        req, scope = fixture("K5")
        peer = RepairPeer()

        def send(method, path, body):
            if method == "PUT":
                peer.endpoints["endpoints"][0]["conditions"]["ready"] = False
            return peer(method, path, body)

        send.backup = peer.backup
        with self.assertRaisesRegex(RuntimeError, "verification failed"):
            execute(req, scope, send)
        self.assertEqual(len(peer.writes), 1)
        self.assertEqual(sleep.call_count, 4)
