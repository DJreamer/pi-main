"""No paid APIs: boundary tests and opt-in real Docker integration checks."""

import json
from contextlib import closing
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import docker
import run
from sandbox_eval import (
    IsolatedRunner, SandboxBackend, TextDispatcher, check_private_absent,
    get_sandbox_tools, save_workspace, validate_task,
)
from claw_eval.models.content import ToolUseBlock
from claw_eval.models.task import TaskDefinition


def config():
    path = Path(os.environ.get("CLAW_EVAL_TEST_CONFIG", str(run.HERE / "sandbox-smoke.json")))
    return json.loads(path.read_text(encoding="utf-8"))


class SandboxBoundaries(unittest.TestCase):
    def test_no_local_execution_fallback(self):
        for url in ("", "http://example.invalid:8080", "http://localhost:8080"):
            with self.assertRaises(ValueError):
                TextDispatcher(url)

    def test_learning_constructor_does_not_copy_evaluation_material(self):
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml"
        )
        task.reference_solution = "PRIVATE_REFERENCE_SENTINEL"
        task.judge_rubric = "PRIVATE_RUBRIC_SENTINEL"
        with tempfile.TemporaryDirectory() as temp:
            backend = SandboxBackend.__new__(SandboxBackend)
            learned = backend.prepare_training(task, config()["cases"][0], Path(temp))
            validate_task(learned)
            self.assertEqual(learned.sandbox_files, ["calibration/catalog.json"])
            self.assertEqual(learned.sandbox_grader_files, [])
            self.assertEqual(learned.env_snapshot_commands, [])
            self.assertEqual(learned.scoring_components, [])
            self.assertEqual(learned.local_grader_files, [])
            self.assertNotIn("PRIVATE_", learned.model_dump_json())
            envelope = run.public_envelope(task, config(), Path(temp), Path(temp), "A", None)
            self.assertNotIn("PRIVATE_", json.dumps(envelope))
            self.assertNotIn("verify_encoder", json.dumps(envelope))

    def test_fixture_overlap_fails_before_any_model_request(self):
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml"
        )
        task.sandbox_files.append(task.sandbox_grader_files[0])
        with self.assertRaisesRegex(ValueError, "overlap"):
            validate_task(task)

    def test_six_tool_subset_is_explicit(self):
        self.assertEqual(
            [tool.name for tool in get_sandbox_tools(enable_browser=False, enable_media=False)],
            ["Bash", "Read", "Write", "Edit", "Glob", "Grep"],
        )

    def test_official_grader_receives_snapshot_without_judge_requests(self):
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml"
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            ledger = run.Ledger(config(), root / "ledger.json")
            envelope = run.public_envelope(task, config(), root, root, "A", None)
            trace = root / "trace.jsonl"
            run.write_trace(trace, task, envelope, None, [], {}, None)
            grading = run.grade_trace(trace, task, config(), ledger, "test-never-sent", env_snapshot={
                "cmd:python /workspace/fixtures/verify_encoder.py": {"stdout": json.dumps({
                    "file_exists": True, "exact_match": True,
                    "size_within_60pct": True, "size_within_75pct": True,
                })},
            })
            self.assertEqual(grading["scores"]["completion"], 1)
            self.assertTrue(grading["passed"])
            self.assertEqual(ledger.records, {})
            self.assertEqual(grading["judge_calls"], [])


@unittest.skipUnless(os.environ.get("CLAW_EVAL_DOCKER_TESTS") == "1", "Set CLAW_EVAL_DOCKER_TESTS=1")
class DockerIntegration(unittest.TestCase):
    def test_official_tools_checkpoint_and_private_grader_isolation(self):
        settings = config()
        backend = SandboxBackend(settings)
        runner = IsolatedRunner(backend.settings)
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml"
        )
        actor = grader = grading_runner = None
        checkpoint = None
        try:
            actor = runner.start_container(run_id=f"test-{uuid4().hex[:16]}")
            self.assertEqual(runner.inject_files(actor, task), 2)
            self.assertTrue(check_private_absent(actor, task)["allAbsent"])
            self.assertEqual(actor.container.attrs["Mounts"], [])
            self.assertFalse(any("DEEPSEEK" in value for value in actor.container.attrs["Config"]["Env"]))
            dispatcher = TextDispatcher(actor.sandbox_url)
            try:
                block, event = dispatcher.dispatch(ToolUseBlock(
                    id="write-test", name="Write", input={
                        "file_path": "/workspace/probe.txt", "content": "exact native artifact\n",
                    }), "docker-test")
                self.assertFalse(block.is_error)
                self.assertEqual(event.response_status, 200)
                block, event = dispatcher.dispatch(ToolUseBlock(
                    id="bash-test", name="Bash", input={
                        "command": "python -c \"from pathlib import Path; print(Path('/workspace/probe.txt').read_text()); Path('/tmp/installed-state.txt').write_text('retained')\"",
                    }), "docker-test")
                self.assertIn("exact native artifact", block.content[0].text)
            finally:
                dispatcher.close()
            actor.container.stop(timeout=2)
            actor.container.reload()
            self.assertEqual(actor.container.status, "exited")
            checkpoint = actor.container.commit()
            grading_runner = IsolatedRunner(backend.settings, image=checkpoint.id)
            grader = grading_runner.start_container(run_id=f"test-grade-{uuid4().hex[:16]}")
            self.assertNotEqual(actor.container.id, grader.container.id)
            self.assertTrue(check_private_absent(grader, task)["allAbsent"])
            self.assertEqual(grading_runner.inject_grader_files(grader, task), 1)
            dispatcher = TextDispatcher(grader.sandbox_url)
            try:
                block, _ = dispatcher.dispatch(ToolUseBlock(
                    id="read-test", name="Read", input={"file_path": "/tmp/installed-state.txt"}
                ), "docker-test")
                self.assertIn("retained", block.content[0].text)
            finally:
                dispatcher.close()
            with tempfile.TemporaryDirectory() as temp:
                archive = Path(temp) / "workspace.tar"
                save_workspace(grader, archive)
                with tarfile.open(archive) as saved:
                    self.assertEqual(saved.extractfile("workspace/probe.txt").read(), b"exact native artifact\n")
                    self.assertIn("workspace/fixtures/verify_encoder.py", saved.getnames())
        finally:
            if grader is not None:
                grading_runner.stop_container(grader)
            if grading_runner is not None:
                grading_runner.close()
            if actor is not None:
                runner.stop_container(actor)
            if checkpoint is not None:
                runner._docker.images.remove(checkpoint.id)
            runner.close()

    def test_real_pi_sandbox_boundary_with_zero_model_budget(self):
        settings = {**config(), "maxCampaignEstimatedUsd": 0}
        backend = SandboxBackend(settings)
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T100_reverse_decoder/task.yaml"
        )
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "DEEPSEEK_API_KEY": "test-never-sent", "PI_CODING_AGENT_DIR": str(Path(temp) / "auth"),
        }):
            root = Path(temp)
            ledger = run.Ledger(settings, root / "ledger.json")
            result, failure = backend.execute(task, settings, "A", root, root / "run", ledger)
            self.assertIsNone(failure)
            self.assertIsNotNone(result)
            self.assertEqual(ledger.records, {})
            self.assertFalse((root / "run/provider-requests.jsonl").exists())
            runtime = json.loads((root / "run/sandbox-runtime.json").read_text(encoding="utf-8"))
            self.assertLess(runtime["actorStoppedAt"], runtime["privateInjectedAt"])
            with tarfile.open(root / "run/workspace-agent.tar") as saved:
                self.assertNotIn("workspace/fixtures/verify_encoder.py", saved.getnames())
            with tarfile.open(root / "run/workspace-graded.tar") as saved:
                self.assertIn("workspace/fixtures/verify_encoder.py", saved.getnames())
            with closing(docker.from_env()) as client:
                try:
                    self.assertIn("checkpointDeletedAt", runtime)
                    with self.assertRaises(docker.errors.ImageNotFound):
                        client.images.get(runtime["checkpointImageId"])
                finally:
                    try:
                        client.images.remove(runtime["checkpointImageId"])
                    except docker.errors.ImageNotFound:
                        pass


if __name__ == "__main__":
    unittest.main()
