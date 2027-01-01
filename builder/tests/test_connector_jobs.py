"""Exercise the real scheduler with a local, credential-checkable Unix peer."""

import hashlib
import json
import secrets
import socketserver
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
from autonomous_agent import worker
from autonomous_agent.charter import AutomationRule, CharterConfig, revision
from autonomous_agent.scheduling import action, empty_state, schedule
from autonomous_agent.store import RedisStore, key, now_ms


def write(path, value):
    path.write_text(value if isinstance(value, str) else json.dumps(value))
    path.chmod(0o600)


@pytest.fixture
def jobs(monkeypatch):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        monkeypatch.setenv("DAEDALUS_JOB_AUTHORITY_DIR", directory)
        monkeypatch.setattr(worker, "SHUTDOWN", threading.Event())
        backend = Mock()
        prompt = Mock()
        monkeypatch.setattr(worker, "build_messages", prompt)
        monkeypatch.setattr(worker, "make_backend", backend)
        job = SimpleNamespace(
            root=root, frames=[], store=Mock(), backend=backend, replies=[], hook=None
        )
        job.store.cancel_requested.return_value = False
        job.store.owns_lease.return_value = True

        class Peer(socketserver.StreamRequestHandler):
            def handle(self):
                request = json.loads(self.rfile.readline())
                job.frames.append(request)
                if job.hook:
                    job.hook(request)
                if request["action"] == "propose":
                    value = {"state": "ready", "ticket": "ticket-1"}
                elif request["action"] == "cancel":
                    value = {"state": "cancelled"}
                else:
                    value = job.replies.pop(0)
                    if value is None:
                        return
                self.wfile.write(
                    json.dumps({"ok": True, "value": value}).encode() + b"\n"
                )

        with socketserver.ThreadingUnixStreamServer(
            str(root / "authority.sock"), Peer
        ) as peer:
            thread = threading.Thread(
                target=peer.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
            )
            thread.start()
            try:
                yield job
            finally:
                peer.shutdown()
                thread.join(timeout=2)
        backend.assert_not_called()
        backend.call.assert_not_called()
        prompt.assert_not_called()


def prepare(
    job, *, repair=False, op="kubernetes.status", args=None, tools=None, memory=False
):
    config = CharterConfig()
    now = now_ms()
    if repair:
        kind = "cluster_maintenance"
        settings = config.responsibilities.cluster
        settings.contexts = ["cluster1"]
        settings.excludedNamespaces = ["protected"]
        task = action(kind, "time", now)
        rule = "cluster@maintenance"
        op = "kubernetes.repair"
        args = {"policy": "cpu-v2"}
    else:
        kind = "automation"
        settings = AutomationRule(
            id="rule-1",
            title="Check",
            instructions="PRIVATE_INSTRUCTION",
            allowedTools=tools or ["k8s_mcp_server__getResource"],
        )
        config.responsibilities.automations.rules = [settings]
        rule = settings.id
        task = action(
            kind,
            "time",
            now,
            payload={
                "ruleId": rule,
                "ruleRevision": revision(settings.model_dump()),
                "manual": True,
                "operation": "kubernetes.exec",
                "args": {"command": "PRIVATE_COMMAND"},
                "token_file": "/PRIVATE_PATH",
            },
        )
    task.update(status="running", runId="run-1")
    run = {
        "id": "run-1",
        "actionId": task["id"],
        "status": "running",
        "kind": kind,
        "startedAt": now,
    }
    job.store.claim.return_value = dict(
        config=config.model_dump(), task=task, run=run, state={}
    )
    job.store.get_config.return_value = config
    job.task = task
    job.config = config
    job.key = hashlib.sha256(
        json.dumps(["alice", rule], separators=(",", ":")).encode()
    ).hexdigest()
    job.plan = {
        "owner": "alice",
        "rule": rule,
        "revision": revision(settings.model_dump()),
        "kind": kind,
        "operation": op,
        "resource": "target",
        "args": args or {},
    }
    if repair:
        job.plan["limits"] = {"cluster": "cluster1", "namespace": "stage"}
    if memory:
        job.plan["memory_resource"] = "bank"
    job.file = job.root / (job.key + ".json")
    write(job.file, job.plan)
    job.tokens = {}
    for role in ("scheduler", "repair", "report"):
        job.tokens[role] = secrets.token_urlsafe(36)
        write(job.root / f"{job.key}.{role}.token", job.tokens[role])


def completed(**result):
    return {"state": "completed", "result": result}


def run(job):
    output = worker.run_once(
        store=job.store, user_id="alice", task_id=job.task["id"], backend=job.backend
    )
    job.store.finish.assert_called_once()
    assert job.store.finish.call_args.args[3].model_dump() == output
    return output["outcome"]


def test_repair_binds_cluster_and_task_to_its_own_caller(jobs):
    prepare(jobs, repair=True)
    jobs.replies = [
        completed(
            health="available", observed=True, backup_version="7", rollback_mcpu=400
        )
    ]
    result = run(jobs)
    assert result["status"] == "completed" and result["mutationAttempted"]
    proposal, dispatch = jobs.frames
    assert proposal["action"] == "propose"
    assert proposal["params"] == dict(
        operation="kubernetes.repair",
        resource="target",
        args={"policy": "cpu-v2"},
        run="run-1",
        conversation="",
    )
    assert proposal["limits"] == jobs.plan["limits"]
    assert "limits" not in dispatch and dispatch["action"] == "dispatch"
    for frame in jobs.frames:
        assert frame["token"] == jobs.tokens["repair"]
        assert frame["owner"] == "alice" and frame["rule"] == "cluster@maintenance"
        assert frame["revision"] == jobs.plan["revision"]


def test_periodic_repair_reuses_the_grant_but_never_the_task_or_run(jobs):
    prepare(jobs, repair=True)
    state = empty_state()
    now = now_ms()
    interval = jobs.config.responsibilities.cluster.intervalSeconds * 1000
    claim = jobs.store.claim.return_value
    tasks = []
    for run_id, timestamp in (("run-1", now - interval), ("run-2", now)):
        schedule(state, jobs.config, timestamp)
        (task,) = (
            t
            for t in state["actions"].values()
            if t["kind"] == "cluster_maintenance" and t["status"] == "pending"
        )
        tasks.append(task["id"])
        task.update(status="running", runId=run_id)
        jobs.task = claim["task"] = task
        claim["run"].update(actionId=task["id"], id=run_id)
        jobs.store.finish.reset_mock()
        jobs.replies = [completed(health="available", observed=True, action="none")]
        result = run(jobs)
        assert result["status"] == "completed" and not result["mutationAttempted"]
        assert "No repair was needed" in result["summary"]
        assert not result["observedState"]
        task.update(status="completed", updatedAt=timestamp)
    assert tasks[0] != tasks[1]
    proposals = [f for f in jobs.frames if f["action"] == "propose"]
    assert [p["params"]["run"] for p in proposals] == ["run-1", "run-2"]
    assert all(p["rule"] == "cluster@maintenance" for p in proposals)


@pytest.mark.parametrize("failure", ["stale", "swapped", "rollback", "unobserved"])
def test_stable_repair_rule_rejects_wrong_claim_and_conflicting_receipts(jobs, failure):
    prepare(jobs, repair=True)
    if failure == "stale":
        write(jobs.file, dict(jobs.plan, rule=jobs.task["id"]))
    elif failure == "swapped":
        jobs.store.claim.return_value["run"]["actionId"] = "other"
    else:
        reply = dict(
            health="available", observed=failure != "unobserved", action="none"
        )
        if failure == "rollback":
            reply["rollback_mcpu"] = 400
        jobs.replies = [completed(**reply)]
        result = run(jobs)
        assert result["status"] == "uncertain" and result["mutationAttempted"]
        return
    assert run(jobs)["status"] == "failed" and not jobs.frames


def test_verified_render_then_separately_granted_observation(jobs):
    prepare(
        jobs,
        op="sandbox.render",
        args={"title": "Today", "text": "<text>"},
        tools=["briefing_renderer_tool", "add_memory"],
        memory=True,
    )
    page = b'<!doctype html><html><head><meta charset="utf-8"><title>Today</title></head><body><pre>&lt;text&gt;</pre></body></html>'
    jobs.replies = [
        completed(
            status="published", sha256=hashlib.sha256(page).hexdigest(), size=len(page)
        ),
        completed(status="completed"),
    ]
    result = run(jobs)
    assert result["status"] == "completed" and len(result["evidence"]) == 2
    publish, dispatch, memory, save = jobs.frames
    assert publish["params"]["args"] == jobs.plan["args"]
    assert publish["token"] == dispatch["token"] == jobs.tokens["report"]
    assert memory["token"] == save["token"] == jobs.tokens["scheduler"]
    assert memory["params"] == dict(
        operation="hindsight.retain_observation",
        resource="bank",
        run="run-1",
        conversation="",
        args=dict(
            status="completed",
            private=False,
            excluded=False,
            observation=result["summary"],
        ),
    )
    assert all(
        frame["rule"] == "rule-1" and frame["revision"] == jobs.plan["revision"]
        for frame in jobs.frames
    )
    assert "PRIVATE" not in repr(jobs.frames)


@pytest.mark.parametrize(
    ("op", "tool", "args", "response"),
    [
        (
            "github.read_commit",
            "github_mcp_server__get_commit",
            {"base": "a" * 40},
            {"oid": "a" * 40},
        ),
        (
            "kubernetes.status",
            "k8s_mcp_server__getResource",
            {},
            {"ready": 3, "replicas": 3, "observed": True},
        ),
        ("sandbox.capabilities", "llm_sandbox_tool", {}, {"commands": ["true"]}),
        (
            "context.search_curated",
            "domain_retriever_tool",
            {"query": "test"},
            {"results": [{"text": "PRIVATE_DATA"}]},
        ),
        (
            "hindsight.recall",
            "get_memory",
            {"query": "test"},
            {"results": [{"text": "PRIVATE_DATA"}]},
        ),
    ],
)
def test_reads_come_only_from_the_plan(jobs, op, tool, args, response):
    prepare(jobs, op=op, tools=[tool], args=args)
    jobs.replies = [completed(**response)]
    output = run(jobs)
    assert output["status"] == "completed" and not output["mutationAttempted"]
    assert jobs.frames[0]["params"]["operation"] == op
    assert all(frame["token"] == jobs.tokens["scheduler"] for frame in jobs.frames)
    assert "PRIVATE" not in repr(output) + repr(jobs.frames)


@pytest.mark.parametrize(
    "bad",
    [
        "missing",
        "owner",
        "revision",
        "rule",
        "kind",
        "operation",
        "token_path",
        "token_permissions",
        "token_symlink",
        "plan_permissions",
        "malformed",
        "extra_args",
        "revoked",
        "lease",
        "disabled",
        "unknown_tool",
        "task",
        "deadline",
        "empty_directory",
        "missing_memory_tool",
    ],
)
def test_missing_or_untrusted_plan_never_calls_the_legacy_backend(
    jobs, bad, monkeypatch, capsys
):
    prepare(jobs, memory=bad == "missing_memory_tool")
    token = jobs.root / (jobs.key + ".scheduler.token")
    if bad in ("owner", "revision", "rule", "kind", "operation", "token_path"):
        write(jobs.file, {**jobs.plan, bad: "PRIVATE"})
    elif bad == "missing":
        jobs.file.unlink()
    elif bad == "malformed":
        write(jobs.file, "{PRIVATE")
    elif bad == "token_permissions":
        token.chmod(0o644)
    elif bad == "plan_permissions":
        jobs.file.chmod(0o644)
    elif bad == "token_symlink":
        token.unlink()
        token.symlink_to(jobs.file)
    elif bad == "extra_args":
        write(jobs.file, dict(jobs.plan, args={"command": "PRIVATE"}))
    elif bad == "revoked":
        jobs.store.cancel_requested.return_value = True
    elif bad == "lease":
        jobs.store.owns_lease.return_value = False
    elif bad == "disabled":
        jobs.config.enabled = False
    elif bad == "unknown_tool":
        write(
            jobs.file,
            dict(jobs.plan, operation="hindsight.recall", args={"query": "read"}),
        )
    elif bad == "task":
        jobs.store.claim.return_value["run"]["actionId"] = "replacement"
    elif bad == "deadline":
        jobs.store.claim.return_value["run"]["startedAt"] = 0
    elif bad == "empty_directory":
        monkeypatch.setenv("DAEDALUS_JOB_AUTHORITY_DIR", "")
    output = run(jobs)
    assert output["status"] == "failed" and not output["mutationAttempted"]
    assert not jobs.frames
    assert "PRIVATE" not in repr(output) + capsys.readouterr().out


@pytest.mark.parametrize(
    "limits",
    [
        {"cluster": "elsewhere", "namespace": "stage"},
        {"cluster": "cluster1", "namespace": "protected"},
    ],
)
def test_repair_never_widens_charter_scope(jobs, limits):
    prepare(jobs, repair=True)
    write(jobs.file, dict(jobs.plan, limits=limits))
    assert run(jobs)["status"] == "failed" and not jobs.frames


def test_rule_edit_between_proposal_and_dispatch_cancels_before_effect(jobs):
    prepare(jobs, repair=True)
    jobs.hook = lambda request: setattr(
        jobs.config.responsibilities.cluster, "maintenancePolicy", "changed"
    )
    assert run(jobs)["status"] == "failed"
    assert [f["action"] for f in jobs.frames] == ["propose", "cancel"]


def test_unknown_repair_outcome_uses_receipt_without_replay(jobs):
    prepare(jobs, repair=True)
    jobs.replies = [None, {"state": "uncertain"}]
    result = run(jobs)
    assert result["status"] == "uncertain" and result["mutationAttempted"]
    assert [f["action"] for f in jobs.frames] == ["propose", "dispatch", "receipt"]


def test_mismatched_html_cannot_create_a_memory_write(jobs):
    prepare(
        jobs,
        op="sandbox.render",
        args={"title": "Today", "text": "<text>"},
        tools=["briefing_renderer_tool", "add_memory"],
        memory=True,
    )
    jobs.replies = [completed(status="published", size=1, sha256="0" * 64)]
    result = run(jobs)
    assert result["status"] == "uncertain"
    assert len(jobs.frames) == 2


@pytest.mark.parametrize("status", ["validated", "published"])
def test_saved_run_accepts_only_local_validated_document(jobs, status):
    prepare(
        jobs,
        op="sandbox.render",
        args={"title": "Today", "text": "<text>"},
        tools=["briefing_renderer_tool"],
    )
    page = b'<!doctype html><html><head><meta charset="utf-8"><title>Today</title></head><body><pre>&lt;text&gt;</pre></body></html>'
    jobs.replies = [
        completed(
            status=status, size=len(page), sha256=hashlib.sha256(page).hexdigest()
        )
    ]
    assert run(jobs)["status"] == "completed"
    document = jobs.store.finish.call_args.kwargs.get("document")
    if status == "validated":
        assert document == "```html\n" + page.decode() + "\n```"
        assert jobs.store.finish.call_args.kwargs["document_rule"] == (
            "rule-1",
            jobs.plan["revision"],
        )
    else:
        assert document is None
        assert "document_rule" not in jobs.store.finish.call_args.kwargs


def test_revocation_after_a_valid_response_withholds_document(jobs):
    prepare(
        jobs,
        op="sandbox.render",
        args={"title": "Today", "text": "<text>"},
        tools=["briefing_renderer_tool"],
    )
    page = b'<!doctype html><html><head><meta charset="utf-8"><title>Today</title></head><body><pre>&lt;text&gt;</pre></body></html>'
    jobs.replies = [
        completed(
            status="validated", size=len(page), sha256=hashlib.sha256(page).hexdigest()
        )
    ]

    def revoke(request):
        if request["action"] == "dispatch":
            jobs.config.enabled = False

    jobs.hook = revoke
    assert run(jobs)["status"] == "uncertain"
    assert "document" not in jobs.store.finish.call_args.kwargs


@pytest.mark.parametrize(
    "change", ["cancel_key", "cancel_flag", "pause", "edit", "unchanged"]
)
def test_local_publication_rechecks_permission_after_watch_retry(
    jobs, change, monkeypatch
):
    prepare(
        jobs,
        op="sandbox.render",
        args={"title": "Today", "text": "<text>"},
        tools=["briefing_renderer_tool"],
    )
    page = b'<!doctype html><html><head><meta charset="utf-8"><title>Today</title></head><body><pre>&lt;text&gt;</pre></body></html>'
    jobs.replies = [
        completed(
            status="validated", size=len(page), sha256=hashlib.sha256(page).hexdigest()
        )
    ]
    state = empty_state()
    state["actions"][jobs.task["id"]] = jobs.task
    state["runs"].append(jobs.store.claim.return_value["run"])
    config_key = key("alice", "config")
    state_key = key("alice", "state")
    cancel_key = key("alice", "cancel:run-1")
    document_key = key("alice", "document:run-1")
    values = {
        key("alice", "lease"): "active",
        config_key: jobs.config.model_dump_json(),
        state_key: json.dumps(state),
    }

    class WatchError(Exception):
        pass

    client = MagicMock()
    monkeypatch.setattr(
        "autonomous_agent.store.redis",
        SimpleNamespace(from_url=Mock(return_value=client), WatchError=WatchError),
    )
    store = RedisStore()
    store._lease_tokens["alice"] = "active"
    jobs.store.finish.side_effect = store.finish
    pipe = client.pipeline.return_value.__enter__.return_value
    pipe.get.side_effect = values.get
    staged = {}
    pipe.set.side_effect = staged.__setitem__

    def execute():
        if pipe.execute.call_count == 1:
            assert document_key in staged
            assert {config_key, state_key, cancel_key} <= set(pipe.watch.call_args.args)
            if change == "cancel_key":
                values[cancel_key] = "1"
            elif change == "cancel_flag":
                jobs.task["cancelledByUser"] = True
                values[state_key] = json.dumps(state)
            elif change in ("pause", "edit"):
                if change == "pause":
                    jobs.config.enabled = False
                else:
                    jobs.config.responsibilities.automations.rules[0].title = "changed"
                values[config_key] = jobs.config.model_dump_json()
            staged.clear()
            raise WatchError
        values.update(staged)

    pipe.execute.side_effect = execute
    result = worker.run_once(store=jobs.store, user_id="alice", task_id=jobs.task["id"])
    saved = json.loads(values[state_key])["runs"][0]
    if change == "unchanged":
        assert result["outcome"]["status"] == "completed"
        assert (
            saved["documentDigest"]
            == hashlib.sha256(values[document_key].encode()).hexdigest()
        )
    else:
        assert result["outcome"]["status"] == "uncertain"
        assert document_key not in values and "documentDigest" not in saved
    assert [f["action"] for f in jobs.frames] == ["propose", "dispatch"]


def test_lost_dispatch_reply_recovers_from_receipt_without_second_effect(jobs):
    prepare(jobs, repair=True)
    jobs.replies = [
        None,
        completed(
            health="available", observed=True, backup_version="7", rollback_mcpu=400
        ),
    ]
    result = run(jobs)
    assert result["status"] == "completed"
    assert result["observedState"] == {"backup_version": "7", "rollback_mcpu": 400}
    assert [f["action"] for f in jobs.frames] == ["propose", "dispatch", "receipt"]


def test_cancellation_during_dispatch_signals_the_authority_without_replay(jobs):
    prepare(jobs, repair=True)
    cancelled = threading.Event()

    def cancel(request):
        if request["action"] == "dispatch":
            jobs.store.cancel_requested.return_value = True
            cancelled.wait(timeout=4)
        elif request["action"] == "cancel":
            cancelled.set()

    jobs.hook = cancel
    jobs.replies = [None]
    result = run(jobs)
    assert result["status"] == "uncertain" and cancelled.is_set()
    assert [f["action"] for f in jobs.frames] == ["propose", "dispatch", "cancel"]


def test_bad_rollback_evidence_does_not_reach_the_saved_run(jobs):
    prepare(jobs, repair=True)
    jobs.replies = [
        completed(
            health="available",
            observed=True,
            backup_version="7",
            rollback_mcpu="PRIVATE",
        )
    ]
    result = run(jobs)
    assert result["status"] == "uncertain" and result["observedState"] == {}
    assert "PRIVATE" not in repr(result)
