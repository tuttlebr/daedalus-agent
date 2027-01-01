import asyncio
import json
from pathlib import Path

import nat_helpers.hindsight_memory_context as context
import pytest
from nat_helpers.communication_style import SOURCE_SUMMARY_GUIDANCE


def run(coro):
    return asyncio.run(coro)


def test_shared_page_selection_contract():
    fixture = (
        Path(__file__).parents[1] / "runtime/tests/fixtures/memory-page-selection.json"
    )
    for name, queries in json.loads(fixture.read_text()).items():
        expected = name if name != "ordinary" else None
        for query in queries:
            rule = context._page_rule(query)
            assert (rule["title"] if rule is not None else None) == expected, query
        hits = [
            {"id": "task"},
            {"id": "second"},
            {"id": "third"},
            {"id": "rule", "name": f"02. Example — {name}"},
        ]
        assert context._selected_page_ids(hits, expected) == [
            "task",
            "rule" if expected else "second",
        ]
        hits[2]["name"] = name
        assert context._selected_page_ids(hits, expected) == ["task", "second"]


def test_scoped_selection_preserves_user_and_bounds_detail_reads():
    class Client:
        seen = []

        async def search_knowledge_pages(self, *, user_id, query, limit):
            assert user_id == "alice" and len(query) == 3000 and limit == 10
            return [
                {"id": "task"},
                {"id": "another"},
                {"id": "policy", "name": "Alice — Explicit Corrections and Boundaries"},
            ]

        async def get_knowledge_page(self, *, user_id, page_id):
            self.seen.append((user_id, page_id))
            return {"body": "data" * 800, "name": page_id}

    client = Client()
    pages = run(
        context._relevant_pages(
            client, user_id="alice", query="Write a report " + "α" * 4000, deadline=None
        )
    )
    assert client.seen == [("alice", "task"), ("alice", "policy")]
    assert [p["name"] for p in pages] == ["task", "policy"]
    assert all(len(p["body"]) <= 1800 for p in pages)


class FakeBootstrapClient:
    def __init__(self):
        self.config_updates = []
        self.created_pages = []
        self.config_reads = 0

    async def get_bank_config(self, **_kwargs):
        self.config_reads += 1
        return {"overrides": {"retain_mission": "operator custom mission"}}

    async def update_bank_config(self, **kwargs):
        self.config_updates.append(kwargs["updates"])
        return {"overrides": kwargs["updates"]}

    async def knowledge_tree(self, **_kwargs):
        return [
            {
                "kind": "page",
                "name": "Daedalus — User Profile & Preferences",
                "children": [],
            }
        ]

    async def create_knowledge_page(self, **kwargs):
        self.created_pages.append(kwargs)
        return {"page_id": f"kp-{len(self.created_pages)}"}


def test_bootstrap_applies_only_missing_overrides_and_missing_pages(monkeypatch):
    client = FakeBootstrapClient()
    context._process_bootstrap_cache.clear()
    context._process_bootstrap_locks.clear()

    async def unavailable_redis():
        raise RuntimeError("redis unavailable")

    monkeypatch.setattr(context, "_redis_client", unavailable_redis)
    run(context.ensure_bank_initialized(client, "alice"))
    run(context.ensure_bank_initialized(client, "alice"))

    assert client.config_reads == 1
    assert len(client.config_updates) == 1
    assert "retain_mission" not in client.config_updates[0]
    assert client.config_updates[0]["enable_observations"] is True
    assert client.config_updates[0]["enable_auto_consolidation"] is True
    assert [item["name"] for item in client.created_pages] == [
        "Daedalus — Active Projects, Decisions & Blockers",
        "Daedalus — Reusable Procedures & Constraints",
    ]
    assert all("tags" not in item for item in client.created_pages)
    assert all(
        SOURCE_SUMMARY_GUIDANCE in item["source_query"] for item in client.created_pages
    )


def test_memory_defense_uses_only_hindsight_supported_actions():
    actions = {rule["action"] for rule in context._MEMORY_DEFENSE["rules"]}

    assert actions <= {"allow", "block", "redact"}
    prompt_injection = next(
        rule
        for rule in context._MEMORY_DEFENSE["rules"]
        if rule["on"] == "prompt_injection"
    )
    assert prompt_injection["action"] == "block"


class FakeContextClient:
    def __init__(self):
        self.recall_queries = []

    async def recall(self, **kwargs):
        self.recall_queries.append(kwargs["query"])
        return [{"text": "An exact remembered fact", "type": "world"}]


@pytest.mark.parametrize("status", [500, 403])
def test_only_page_generation_outages_allow_existing_reads(monkeypatch, status):
    class Client(FakeContextClient, FakeBootstrapClient):
        def __init__(self):
            FakeContextClient.__init__(self)
            FakeBootstrapClient.__init__(self)

        async def create_knowledge_page(self, **kwargs):
            raise context.HindsightError("synthetic", status_code=status)

    async def unavailable_redis():
        raise RuntimeError("redis unavailable")

    monkeypatch.setattr(context, "_redis_client", unavailable_redis)
    monkeypatch.setattr(context, "_process_bootstrap_cache", {})
    client = Client()
    read = context.build_automatic_memory_context(
        client, user_id="synthetic", conversation_id=None, query="Which plan?"
    )
    if status == 500:
        assert "An exact remembered fact" in run(read)
        assert client.recall_queries == ["Which plan?"]
    else:
        with pytest.raises(context.HindsightError):
            run(read)
        assert not client.recall_queries


def test_layered_context_uses_pages_first_and_raw_recall_for_past_lookup(monkeypatch):
    client = FakeContextClient()

    async def initialized(*_args, **_kwargs):
        return None

    async def brief(*_args, **_kwargs):
        return "Stable user preference"

    async def pages(*_args, **_kwargs):
        return [{"name": "Profile", "body": "The user prefers concise answers."}]

    monkeypatch.setattr(context, "ensure_bank_initialized", initialized)
    monkeypatch.setattr(context, "_session_brief", brief)
    monkeypatch.setattr(context, "_relevant_pages", pages)

    first = run(
        context.build_automatic_memory_context(
            client,
            user_id="alice",
            conversation_id="conversation-1",
            query="Help with this project",
        )
    )
    assert "Stable user preference" in first
    assert "The user prefers concise answers" in first
    assert client.recall_queries == []

    second = run(
        context.build_automatic_memory_context(
            client,
            user_id="alice",
            conversation_id="conversation-1",
            query="What exactly did I decide last time?",
        )
    )
    assert "An exact remembered fact" in second
    assert client.recall_queries == ["What exactly did I decide last time?"]


def test_large_context_stays_valid_and_preserves_precise_facts(monkeypatch):
    class LargeContextClient:
        async def recall(self, **_kwargs):
            return [
                {
                    "text": f"Precise fact {index}: " + (str(index) * 1200),
                    "type": "world",
                    "mentioned_at": f"2026-09-0{index}T12:00:00Z",
                }
                for index in range(1, 7)
            ]

    async def initialized(*_args, **_kwargs):
        return None

    async def brief(*_args, **_kwargs):
        return "B" * 2400

    async def pages(*_args, **_kwargs):
        return [
            {"name": f"Page {index}", "body": str(index) * 1800}
            for index in range(1, 3)
        ]

    monkeypatch.setattr(context, "ensure_bank_initialized", initialized)
    monkeypatch.setattr(context, "_session_brief", brief)
    monkeypatch.setattr(context, "_relevant_pages", pages)

    result = run(
        context.build_automatic_memory_context(
            LargeContextClient(),
            user_id="alice",
            conversation_id="conversation-1",
            query="What exactly did I decide last time?",
        )
    )
    serialized = result.rsplit("\n", 1)[-1]
    payload = json.loads(serialized)

    assert payload["source"] == "automatic_hindsight"
    assert len(serialized) <= context._MAX_CONTEXT_CHARS
    assert payload["truncated"] is True
    assert len(payload["precise_facts"]) == 6
    assert all(
        fact["text"].startswith(f"Precise fact {index}: ")
        for index, fact in enumerate(payload["precise_facts"], start=1)
    )


@pytest.mark.parametrize(
    ("stalled", "want_page", "want_fact"),
    [
        ({"search"}, False, True),
        ({"recall"}, True, False),
        ({"page-1"}, True, True),
        ({"search", "recall"}, False, False),
    ],
)
def test_deadline_keeps_completed_reads_and_cancels_pending_ones(
    monkeypatch, stalled, want_page, want_fact
):
    cancelled = set()

    async def complete(name, value):
        if name in stalled:
            try:
                await asyncio.Future()
            finally:
                cancelled.add(name)
        return value

    class Client:
        async def recall(self, **kwargs):
            return await complete("recall", [{"text": "fixture fact"}])

        async def search_knowledge_pages(self, **kwargs):
            return await complete("search", [{"id": "page-1"}, {"id": "page-2"}])

        async def get_knowledge_page(self, *, page_id, **kwargs):
            return await complete(page_id, {"name": page_id, "body": "fixture page"})

    async def initialized(*args):
        pass

    monkeypatch.setattr(context, "ensure_bank_initialized", initialized)
    read = context.build_automatic_memory_context(
        Client(),
        user_id="alice",
        conversation_id=None,
        query="What did I decide earlier?",
        timeout=0.05,
    )
    if want_page or want_fact:
        content = run(read)
        assert ("fixture page" in content) == want_page
        assert ("fixture fact" in content) == want_fact
        if "page-1" in stalled:
            assert "page-1" not in content
            assert "page-2" in content
    else:
        with pytest.raises(TimeoutError):
            run(read)
    assert cancelled == stalled


def test_context_free_greeting_skips_memory_io(monkeypatch):
    client = FakeContextClient()
    calls = []

    async def unexpected(*_args, **_kwargs):
        calls.append(True)
        raise AssertionError("context-free chat must not call memory services")

    monkeypatch.setattr(context, "ensure_bank_initialized", unexpected)
    monkeypatch.setattr(context, "_session_brief", unexpected)
    monkeypatch.setattr(context, "_relevant_pages", unexpected)

    result = run(
        context.build_automatic_memory_context(
            client,
            user_id="alice",
            conversation_id="conversation-1",
            query="Hey!",
        )
    )

    assert result == ""
    assert calls == []
    assert client.recall_queries == []


def test_session_brief_reflects_only_for_explicit_synthesis(monkeypatch):
    class FakeRedis:
        def __init__(self):
            self.values = {}

        async def get(self, key):
            return self.values.get(key)

        async def set(self, key, value, **_kwargs):
            self.values[key] = value
            return True

        async def delete(self, key):
            self.values.pop(key, None)

        async def eval(self, _script, count, *args):
            if count == 1:
                key, token = args
                if self.values.get(key) != token:
                    return 0
                del self.values[key]
                return 1
            generation_key, key, generation, value, _ttl = args
            if self.values.get(generation_key, "") != generation:
                return 0
            self.values[key] = value
            return 1

    class FakeClient:
        def __init__(self):
            self.queries = []

        async def reflect(self, **kwargs):
            self.queries.append(kwargs["query"])
            return "Synthesized memory brief"

    redis = FakeRedis()
    client = FakeClient()

    async def fake_redis_client():
        return redis

    async def closed(_redis):
        return None

    monkeypatch.setattr(context, "_redis_client", fake_redis_client)
    monkeypatch.setattr(context, "close_redis_client", closed)

    routine = run(
        context._session_brief(
            client,
            user_id="alice",
            conversation_id="routine-conversation",
            query="Help me plan this project",
        )
    )
    synthesized = run(
        context._session_brief(
            client,
            user_id="alice",
            conversation_id="synthesis-conversation",
            query="Summarize my memory",
        )
    )

    assert routine == ""
    assert synthesized == "Synthesized memory brief"
    assert len(client.queries) == 1
    assert SOURCE_SUMMARY_GUIDANCE in client.queries[0]
    assert client.queries[0].endswith("Current request: Summarize my memory")

    def brief(query="Read my notes"):
        return run(
            context._session_brief(
                client,
                user_id="alice",
                conversation_id="synthesis-conversation",
                query=query,
            )
        )

    run(context.retire_session_briefs("bob"))
    assert brief() == synthesized
    run(context.retire_session_briefs("alice"))
    assert brief() == ""
    assert brief("Summarize my memory") == synthesized
    assert len(client.queries) == 2
    assert brief() == synthesized


def test_clear_user_memory_caches_removes_bootstrap_and_all_user_sessions(monkeypatch):
    deleted = []
    patterns = []

    class FakeRedis:
        async def set(self, *_args):
            return True

        async def scan_iter(self, *, match, count):
            patterns.append((match, count))
            yield f"{match[:-1]}conversation"

        async def delete(self, *keys):
            deleted.extend(keys)

    async def fake_redis_client():
        return FakeRedis()

    async def closed(_redis):
        return None

    monkeypatch.setattr(context, "_redis_client", fake_redis_client)
    monkeypatch.setattr(context, "close_redis_client", closed)
    bootstrap_cache_id = context._bootstrap_cache_id("alice")
    context._process_bootstrap_cache[bootstrap_cache_id] = 123.0

    run(context.clear_user_memory_caches("alice"))

    assert bootstrap_cache_id not in context._process_bootstrap_cache
    assert len(patterns) == 2
    assert patterns[0][0].startswith("daedalus:memory:session:v1:")
    assert patterns[1][0].startswith("daedalus:memory:session-lock:v1:")
    assert deleted[0] == f"daedalus:memory:bootstrap:{bootstrap_cache_id}"
    assert len(deleted) == 3


@pytest.mark.parametrize(
    "case",
    json.loads(
        (
            Path(__file__).resolve().parents[1]
            / "runtime/tests/fixtures/memory-page-excerpts.json"
        ).read_text()
    ),
    ids=lambda case: case["name"],
)
def test_ranked_page_excerpt_in_prepared_context(monkeypatch, case):
    class Pages:
        async def search_knowledge_pages(self, **_kwargs):
            return [{"id": "sample"}]

        async def get_knowledge_page(self, **_kwargs):
            return {"name": "Sample", "body": case["body"]}

    monkeypatch.setattr(context, "_MAX_PAGE_CHARS", case["limit"])
    pages = run(
        context._relevant_pages(
            Pages(),
            user_id="reader",
            query=case["query"] or "summarize my history",
            deadline=None,
        )
    )
    expected = case.get("excerpt", case["body"][: case["limit"]])
    assert pages == [{"name": "Sample", "body": expected}]


def test_correction_lookups_and_event_time_match_rust():
    root = Path(__file__).parents[1] / "runtime"
    fixture = json.loads((root / "tests/fixtures/memory-corrections.json").read_text())
    policy = json.loads((root / "resources/memory-policy.json").read_text())
    assert context._PAST_LOOKUP_QUERY.pattern == policy["past_lookup_pattern"]
    for query in fixture["parallel"]:
        assert context._PAST_LOOKUP_QUERY.search(query)
    for query in fixture["pages_first"]:
        assert not context._PAST_LOOKUP_QUERY.search(query)

    class Client:
        async def recall(self, **kwargs):
            assert kwargs["rerank_limit"] == 64
            return fixture["results"]

    facts = run(
        context._automatic_facts(Client(), user_id="alice", query="q", deadline=None)
    )
    assert len(facts) == 6
    assert facts[0]["occurred_start"] == "2025-01-01"
    assert facts[0]["occurred_end"] == "2025-12-31"
    assert facts[0]["mentioned_at"] == "2026-04-10"
    assert facts[1]["type"] == "experience"
    assert facts[5]["text"] == "The corrected venue is East"
    assert all("id" not in fact for fact in facts)


@pytest.mark.parametrize(
    "available", ["current", "page", "stale", "old-service", "timeout"]
)
def test_fresh_current_lookup_and_ordinary_fallback(available):
    class Client:
        searched = False

        async def current_context(self, **kwargs):
            assert kwargs == dict(
                user_id="alice", topic="documents", scope="task:atlas", direct=True
            )
            if available == "current":
                return {
                    "settings": [
                        {
                            "setting": "documents.format",
                            "scope": "task:atlas",
                            "text": None,
                        }
                    ]
                }
            if available == "page":
                return {"page": {"name": "Policy", "body": "Local Markdown."}}
            if available == "timeout":
                raise TimeoutError
            if available == "old-service":
                raise context.HindsightError("unavailable", status_code=404)
            return {"page": None}

        async def search_knowledge_pages(self, **kwargs):
            self.searched = True
            return [{"id": "task"}]

        async def get_knowledge_page(self, **kwargs):
            return {"name": "Task", "body": "fallback"}

    client = Client()
    pages = run(
        context._relevant_pages(
            client,
            user_id="alice",
            query="Where should you save my documents for task:atlas?",
            deadline=None,
        )
    )
    expected = {"current": "[withdrawn or expired]", "page": "Local Markdown."}
    assert client.searched == (available not in expected)
    assert expected.get(available, "fallback") in pages[0]["body"]


def test_current_lookup_never_drops_the_primary_task():
    assert not (context._page_rule("Does consent transfer to another job?") or {}).get(
        "setting"
    )
    for query in (
        "Write a memo for me.",
        "What did I say about my preferred document format?",
        "Where should you save my documents and how do I deploy the app?",
    ):
        assert not (context._page_rule(query) or {}).get("direct")

    started = asyncio.Event()

    class Client:
        async def current_context(self, **kwargs):
            await started.wait()
            assert kwargs["direct"] is False
            return {
                "settings": [
                    {
                        "setting": "documents.format",
                        "scope": "global",
                        "text": "Use PDF.",
                    }
                ]
            }

        async def search_knowledge_pages(self, **kwargs):
            started.set()
            return [{"id": "task"}]

        async def get_knowledge_page(self, **kwargs):
            return {"name": "Task", "body": "Keep this task."}

    pages = run(
        context._relevant_pages(
            Client(), user_id="alice", query="Write a memo.", deadline=None
        )
    )
    assert "Use PDF" in pages[0]["body"] and pages[1]["name"] == "Task"


def test_observation_keeps_trailing_correction_in_context():
    text = "λ" * 1350 + " except on Tuesdays"

    class Client:
        async def recall(self, **kwargs):
            return [{"type": "observation", "text": text}]

    facts = asyncio.run(
        context._automatic_facts(Client(), user_id="alice", query="q", deadline=None)
    )
    for pages in ([], [{"name": "page", "body": "page" * 900}]):
        serialized = context._bounded_context_payload(
            brief="s" * 2200, pages=pages, facts=facts
        )
        assert len(serialized) <= 6000
        assert json.loads(serialized)["precise_facts"][0]["text"] == text
