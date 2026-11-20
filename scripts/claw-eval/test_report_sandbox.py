"""Official offline grading must retain Agent failures rather than erase or rerun them."""

import json
from pathlib import Path
import tempfile
import unittest

import run
from report_sandbox import artifact_scores
from claw_eval.models.task import TaskDefinition


class FinalArtifactScoring(unittest.TestCase):
    def test_limit_failure_gets_official_score_with_original_status_preserved(self):
        config = json.loads((run.HERE / "sandbox-smoke.json").read_text(encoding="utf-8"))
        task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml")
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            envelope = run.public_envelope(task, config, directory, directory, "A", None)
            run.write_trace(directory / "claw-trace.jsonl", task, envelope, None, [], {}, "Agent limit")
            run.save(directory / "env-snapshot.json", {
                "cmd:python /workspace/fixtures/verify_encoder.py": {"stdout": '{"file_exists":false}'},
            })
            row = {"taskId": task.task_id, "group": "A", "trial": 1,
                   "status": "agent_limit_failure", "score": None, "runDir": str(directory)}
            scored = artifact_scores(directory, {"rows": [row]})
            self.assertEqual(scored[0]["executionStatus"], "agent_limit_failure")
            self.assertIsNone(scored[0]["originalScore"])
            self.assertFalse(scored[0]["artifactPassed"])
            self.assertEqual(scored[0]["dimensions"]["completion"], 0)
            self.assertEqual(row["status"], "agent_limit_failure")
            self.assertIsNone(row["score"])
            with self.assertRaisesRegex(AssertionError, "differs"):
                artifact_scores(directory, {"rows": [{**row, "score": 1}]})


if __name__ == "__main__":
    unittest.main()
