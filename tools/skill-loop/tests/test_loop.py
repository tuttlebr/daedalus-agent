import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "loop", Path(__file__).resolve().parents[1] / "loop.py"
)
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)


class LoopTests(unittest.TestCase):
    def test_editor_requires_unambiguous_local_replacement(self):
        self.assertEqual(
            loop.edit_text("one two", [{"old": "two", "new": "three"}]), "one three"
        )
        with self.assertRaises(ValueError):
            loop.edit_text("one one", [{"old": "one", "new": "two"}])

    def register_fixture(self, root):
        (root / "heldout/example").mkdir(parents=True)
        self.enterContext(patch.object(loop.gate, "HERE", root))
        self.enterContext(
            patch.dict(
                loop.gate.POLICY["automatic_surfaces"],
                {"example": ["scripts/helper.py"]},
            )
        )

    def test_invalid_python_is_restored_and_logged(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.register_fixture(root)
            paths = []

            def fake_git(*args, **kwargs):
                if args[:2] == ("worktree", "add"):
                    candidate = Path(args[4]) / "skills/example/scripts/helper.py"
                    candidate.parent.mkdir(parents=True)
                    candidate.write_text("x = 1\n")
                    paths.append(candidate)
                return ""

            proposal = {
                "skill": "example",
                "idea": "invalid-syntax",
                "edits": [
                    {
                        "path": "scripts/helper.py",
                        "old": "x = 1",
                        "new": "x = (",
                    }
                ],
            }
            with patch.object(loop, "git", side_effect=fake_git), patch.object(
                loop.gate, "evaluate", return_value={"score": 1}
            ), patch.object(loop.tempfile, "mkdtemp", return_value=str(root)):
                result = loop.run([proposal], root / "history.jsonl")
            self.assertEqual(paths[0].read_text(), "x = 1\n")
            self.assertEqual(result["rounds"][0]["decision"], "rejected")
            self.assertEqual(result["rounds"][0]["after"], "not run")
            self.assertEqual(result["gain"], "not run")

    def test_repeated_rejection_never_runs_another_evaluation(self):
        with tempfile.TemporaryDirectory() as directory:
            self.register_fixture(Path(directory))
            history = Path(directory) / "history.jsonl"
            loop.append_log(
                history,
                {
                    "skill": "example",
                    "idea": "bad-idea",
                    "decision": "reverted",
                },
            )
            proposal = {
                "skill": "example",
                "idea": "bad-idea",
                "edits": [
                    {
                        "path": "scripts/helper.py",
                        "old": "before",
                        "new": "after",
                    }
                ],
            }
            with patch.object(loop, "git", return_value=""), patch.object(
                loop.gate, "evaluate"
            ) as judge:
                result = loop.run([proposal], history)
            self.assertEqual(result["stop"], "repeated_rejection")
            self.assertEqual(result["gain"], "not run")
            judge.assert_not_called()

    def test_blocked_high_risk_proposal_has_no_measured_gain(self):
        with tempfile.TemporaryDirectory() as directory:
            proposal = {
                "skill": "network-health-check",
                "idea": "review-demo",
                "edits": [{"path": "SKILL.md", "old": "before", "new": "after"}],
            }
            with patch.object(loop, "git", return_value=""), patch.object(
                loop.gate, "evaluate"
            ) as judge:
                result = loop.run([proposal], Path(directory) / "history.jsonl")
            self.assertEqual(result["stop"], "review_required")
            self.assertEqual(result["gain"], "not run")
            judge.assert_not_called()

    def test_history_detects_tampering_and_retains_rejections(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rounds.jsonl"
            loop.append_log(
                path, {"decision": "reverted", "skill": "example", "idea": "discarded"}
            )
            loop.append_log(
                path, {"decision": "accepted", "skill": "example", "idea": "kept"}
            )
            self.assertEqual(loop.read_log(path)[0]["idea"], "discarded")
            path.write_text(path.read_text().replace("discarded", "changed"))
            with self.assertRaises(ValueError):
                loop.read_log(path)


if __name__ == "__main__":
    unittest.main()
