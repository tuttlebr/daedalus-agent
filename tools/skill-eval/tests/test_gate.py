import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "gate", Path(__file__).resolve().parents[1] / "gate.py"
)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


class GateTests(unittest.TestCase):
    def proposal(
        self,
        skill="example",
        path="scripts/helper.py",
        count=1,
    ):
        return {
            "skill": skill,
            "idea": "example",
            "edits": [{"path": path, "old": "before", "new": "after"}] * count,
        }

    def test_high_risk_requires_human_review(self):
        for skill in [
            "daily-summary",
            "use-hue-api",
            "network-health-check",
            "unknown",
        ]:
            with self.assertRaises(gate.ReviewRequired):
                gate.validate_proposal(self.proposal(skill=skill))

    def test_frozen_fixture_cannot_authorize_a_runtime_edit(self):
        proposal = self.proposal(
            skill="fantasy-football-recap", path="scripts/check_scoreboard.py"
        )
        with self.assertRaises(gate.ReviewRequired):
            gate.validate_proposal(proposal)
        with self.assertRaises(gate.ReviewRequired):
            gate.evaluate(proposal["skill"], gate.ROOT / "skills" / proposal["skill"])

    def register_fixture(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (directory / "heldout/example").mkdir(parents=True)
        self.enterContext(patch.object(gate, "HERE", directory))
        self.enterContext(
            patch.dict(
                gate.POLICY["automatic_surfaces"], {"example": ["scripts/helper.py"]}
            )
        )
        self.assertEqual(gate.validate_proposal(self.proposal()), "example")

    def test_protected_files_and_traversal_are_rejected(self):
        self.register_fixture()
        for path in [
            "evals/eval.yaml",
            "../../tools/skill-eval/evaluate.py",
            "../../../AGENTS.md",
            "scripts/../../evals/cases/a.yaml",
        ]:
            with self.assertRaises(gate.ReviewRequired):
                gate.validate_proposal(self.proposal(path=path))

    def test_learning_rate_and_whole_file_replacement_bound(self):
        self.register_fixture()
        with self.assertRaisesRegex(ValueError, "Textual learning rate"):
            gate.validate_proposal(self.proposal(count=4))
        proposal = self.proposal()
        proposal["edits"][0]["new"] = "line\n" * 61
        with self.assertRaisesRegex(ValueError, "Changed-line budget"):
            gate.validate_proposal(proposal)


if __name__ == "__main__":
    unittest.main()
