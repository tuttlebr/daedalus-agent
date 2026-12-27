"""Derive short, scoped comparisons from the owner's retained attempts.

Run records stay authoritative. Deriving the comparison at claim time also
respects feedback edits, expiry and rule revisions without a second memory store.
"""

from __future__ import annotations

from collections import Counter
from itertools import islice, takewhile

from .charter import TASK_RESPONSIBILITY, Proposal


def history_excerpt(text: str) -> str:
    """Bound previous results in model input without shortening the saved report."""
    return text if len(text) <= 1000 else text[:999] + "…"


def _issue(run: dict) -> str | None:
    reason = (run.get("reportFailure") or {}).get("reason") or run.get(
        "reportCorrection"
    )
    return reason if reason in ("summary_format", "report_validation") else None


def _rating(run: dict) -> str | None:
    feedback = run.get("feedback")
    if not isinstance(feedback, dict):
        return None
    comment = feedback.get("comment")
    if not isinstance(comment, str) or len(comment) > 300:
        return None
    # A lone UTF-16 surrogate in a saved comment cannot travel over UTF-8.
    if any(0xD800 <= ord(char) <= 0xDFFF for char in comment):
        return None
    rating = feedback.get("rating")
    return rating if rating in ("helpful", "needs_work") else None


def _setback(run: dict) -> bool:
    return run["status"] != "completed" or _rating(run) == "needs_work"


def _finished(state: dict):
    # The serial worker prepends each attempt. A deferred retry has the
    # same action ID but a distinct run and can teach the next attempt.
    for run in state["runs"]:
        if run.get("completedAt") is not None and run.get("outcome"):
            yield run


def task_history(state: dict, task: dict) -> dict:
    def matches(run):
        if run["kind"] != task["kind"]:
            return False
        item = state["actions"].get(run["actionId"])
        if not item:
            return False
        # A one-off event can be rescheduled or reconciled. Its feedback
        # applies to that source, never to the next unrelated event.
        return all(
            item["payload"].get(key) == task["payload"].get(key)
            for key in ("ruleId", "ruleRevision", "sourceKey", "sport")
        )

    runs = [run for run in _finished(state) if matches(run)]
    if not runs:
        return {}
    recent = runs[:8]
    history = {
        "recentOutcomes": dict(Counter(run["status"] for run in recent)),
        "consecutiveSetbacks": len(list(takewhile(_setback, recent))),
    }
    if issue := _issue(recent[0]):
        history["lastReportIssue"] = issue
    # An infrequent correction or useful example can predate a busy week.
    feedback = []
    for run in runs:
        outcome = run["outcome"]
        if len(feedback) < 3 and (rating := _rating(run)):
            feedback.append(
                {
                    "rating": rating,
                    "comment": run["feedback"]["comment"],
                    "summary": history_excerpt(outcome["summary"]),
                    "completedAt": run["completedAt"],
                }
            )
        if (
            history["consecutiveSetbacks"]
            and "previousSuccess" not in history
            and not _setback(run)
            and outcome.get("evidence")
        ):
            history["previousSuccess"] = {
                "completedAt": run["completedAt"],
                "summary": history_excerpt(outcome["summary"]),
                "check": outcome["evidence"][0]["description"][:300],
            }
    if feedback:
        history["feedback"] = feedback
    return history


def review_history(state: dict) -> dict:
    """Compare a bounded window per area without copying the owner's comments."""
    review = {}
    for area in dict.fromkeys(TASK_RESPONSIBILITY.values()):
        runs = list(
            islice(
                (run for run in _finished(state) if run["responsibility"] == area), 30
            )
        )
        if runs:
            review[area] = {
                "recentOutcomes": dict(Counter(run["status"] for run in runs)),
                "reportIssues": dict(
                    Counter(issue for run in runs if (issue := _issue(run)))
                ),
                "ratings": dict(
                    Counter(rating for run in runs if (rating := _rating(run)))
                ),
            }
    return review


def review_proposals(proposals: dict) -> list[dict]:
    """Reserve space for explicit decisions even after a flood of new ideas."""
    recent = sorted(
        proposals.values(), key=lambda p: p.get("updatedAt", 0), reverse=True
    )
    decisions = [p for p in recent if p["status"] in ("accepted", "dismissed")][:10]
    pinned = {p["id"] for p in decisions}
    selected = (
        decisions + [p for p in recent if p["id"] not in pinned][: 30 - len(decisions)]
    )
    return [
        {
            key: p[key]
            for key in ("id", "title", "benefit", "status", "updatedAt")
            if key in p
        }
        for p in selected
    ]


def remember_proposals(stored: dict, proposals: list[Proposal], timestamp: int) -> None:
    """Match what the owner reviewed even when the model changes the ID."""
    if not proposals:
        return

    def identity(idea):
        return tuple(
            " ".join(idea[field].casefold().split()) for field in ("title", "benefit")
        )

    # Older decisions may have only an ID and status.
    seen = {
        identity(idea)
        for idea in stored.values()
        if isinstance(idea.get("title"), str) and isinstance(idea.get("benefit"), str)
    }
    for proposal in proposals:
        existing = stored.get(proposal.id)
        if existing and existing["status"] != "proposed":
            continue
        idea = proposal.model_dump()
        key = identity(idea)
        if key in seen:
            continue
        stored[proposal.id] = {**idea, "status": "proposed", "updatedAt": timestamp}
        seen.add(key)
