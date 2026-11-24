"""Offline V2 protocol tests: no credentials, Agent, provider, service or Docker execution."""

import io
import json
from pathlib import Path
import queue
import tempfile
import unittest
from unittest.mock import patch

import prepare_v2
import report_v2
import run
from claw_eval.models.task import TaskDefinition
from variant_v2 import create_variant, FILES
import variant_v2


class V2Protocol(unittest.TestCase):
    def test_pilot_and_ten_are_independent_empty_library_plans(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_v2.run.verify_versions", return_value={}):
            root = Path(temp)
            pilot = prepare_v2.prepare(root / "v2-pilot")
            ten = prepare_v2.prepare(root / "v2-ten", stage="ten")
            self.assertEqual((pilot["taskCount"], pilot["learningRuns"], pilot["evaluationRuns"]), (1, 1, 3))
            self.assertEqual((ten["taskCount"], ten["learningRuns"], ten["evaluationRuns"]), (10, 10, 30))
            self.assertEqual(pilot["estimatedUsdCap"], 0.2)
            self.assertEqual(ten["estimatedUsdCap"], 1.5)
            self.assertNotEqual(pilot["protocol"], ten["protocol"])
            self.assertFalse(pilot["executionStarted"])
            self.assertEqual(pilot["batches"]["http"]["taskIds"], ["T010_contact_lookup"])
            config = json.loads((root / "v2-pilot/http.json").read_text(encoding="utf-8"))
            self.assertEqual(config["evolutionEngine"], "hermes-v2")
            self.assertEqual(config["backgroundReview"], {
                "modelId": "deepseek-flash", "maxRequests": 16, "timeoutSeconds": 300, "maxOutputTokens": 4096,
            })
            self.assertEqual(config["trials"], 1)
            self.assertIsNone(run.metrics([0.9], 1)["passAt3"])
            with self.assertRaises(FileExistsError):
                prepare_v2.prepare(root / "v2-pilot")

    def test_public_v2_envelope_never_passes_hidden_grading_material(self):
        config = prepare_v2.configurations(prepare_v2.DEFAULT_IMAGE)["http"]
        config["evolutionEngine"] = "hermes-v2"
        task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks/T010_contact_lookup/task.yaml")
        task.reference_solution = "HIDDEN_REFERENCE_SENTINEL"
        task.judge_rubric = "HIDDEN_RUBRIC_SENTINEL"
        envelope = run.public_envelope(task, config, Path("project"), Path("run"), "learn", None)
        encoded = json.dumps(envelope, ensure_ascii=False)
        self.assertEqual(envelope["engine"], "hermes-v2")
        self.assertEqual(envelope["prompt"], task.prompt.text)
        self.assertNotIn("HIDDEN_", encoded)
        self.assertNotIn("judge_rubric", envelope)
        self.assertNotIn("reference_solution", envelope)

    def test_exact_variant_covers_untracked_v2_sources_and_rejects_hash_changes(self):
        variant = create_variant(run.ROOT)
        self.assertEqual(set(variant["files"]), set(FILES))
        self.assertIsNone(
            variant["files"][".pi/lib/evolution-v2/security-policy.ts"]["baseSha256"]
        )
        self.assertIsNone(
            variant["files"]["packages/coding-agent/test/suite/evolution-v2-security-policy.test.ts"]["baseSha256"]
        )
        config = prepare_v2.configurations(prepare_v2.DEFAULT_IMAGE)["http"]
        config.update(
            evolutionEngine="hermes-v2",
            experimentProtocol="same-task-10-hermes-v2",
            piCommit=variant["baseCommit"],
            coreVariant=variant,
        )
        # The exact keyword source manifest must accept its registered files and reject later hash changes.
        self.assertEqual(run.verify_versions(config)["coreVariant"], variant)
        real_invoke = variant_v2.invoke
        def keyword_layout(root, *args):
            if args[:3] == ("diff", "--name-only", "HEAD"):
                return "\n".join(p for p, proof in variant["files"].items()
                    if proof["baseSha256"] != proof["sha256"]).encode()
            if args[0] == "ls-files":
                return b""
            return real_invoke(root, *args)
        # Controlled historical file layout, with real source/patch hashes; production allowlists remain strict.
        with patch("variant_v2.invoke", side_effect=keyword_layout):
            self.assertEqual(run.verify_versions(config)["coreVariant"], variant)
            variant["files"][".pi/lib/evolution-v2/review.ts"]["sha256"] = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "hashes changed"):
                run.verify_versions(config)

    def test_review_deadline_is_separate_and_does_not_extend_formal_agent_deadlines(self):
        class FakeProcess:
            def __init__(self, *args, **kwargs):
                self.stdin = io.StringIO()
                self.stdout = io.StringIO(json.dumps({"type": "result", "mode": "learn"}) + "\n")
                self.returncode = 0
            def wait(self, timeout): return 0
            def poll(self): return 0

        class Dispatcher:
            def close(self): pass

        observed = []
        class ObservedQueue(queue.Queue):
            def get(self, block=True, timeout=None):
                observed.append(timeout)
                return super().get(block=block, timeout=timeout)

        with tempfile.TemporaryDirectory() as temp:
            for index, (mode, engine, expected) in enumerate((
                ("learn", "hermes-v2", 376), ("C", "hermes-v2", 76), ("learn", None, 76),
            )):
                observed.clear()
                directory = Path(temp) / str(index)
                directory.mkdir()
                envelope = {"timeoutMs": 1000, "mode": mode, **({"engine": engine} if engine else {})}
                with patch("run.subprocess.Popen", FakeProcess), patch("run.time.monotonic", return_value=10), \
                     patch("run.queue.Queue", ObservedQueue):
                    result, _, failure = run.run_bridge(envelope, None, directory, None, dispatcher=Dispatcher())
                self.assertIsNone(failure)
                self.assertIsNotNone(result)
                self.assertEqual(observed[0], expected)

    def test_background_review_is_counted_and_unknown_usage_is_not_free(self):
        config = prepare_v2.configurations(prepare_v2.DEFAULT_IMAGE)["http"]
        with tempfile.TemporaryDirectory() as temp:
            ledger = run.Ledger(config, Path(temp) / "ledger.json")
            self.assertTrue(ledger.reserve("learn/review-1", "background_review", 5000, 4096))
            summary = report_v2.usage_total(list(ledger.records.values()))
            self.assertEqual(summary["unknownUsageRequests"], 1)
            self.assertIsNone(summary["estimatedUsd"])
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            ledger.finish("learn/review-1", {"input": 100, "cacheRead": 50, "cacheWrite": 0, "output": 40}, True)
            ledger.require_settled()
            summary = report_v2.usage_total(list(ledger.records.values()))
            self.assertEqual(summary["unknownUsageRequests"], 0)
            self.assertGreater(summary["estimatedUsd"], 0)

    def test_v2_campaign_stops_after_recording_transport_grading_or_billing_failure(self):
        config = prepare_v2.configurations(prepare_v2.DEFAULT_IMAGE)["http"]
        config.update(evolutionEngine="hermes-v2", cases=config["cases"][:1])
        for fault in ("transport", "grading", "billing"):
            with self.subTest(fault=fault):
                modes = []

                class OfflineBackend(run.HttpBackend):
                    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
                        modes.append(mode)
                        run_dir.mkdir(parents=True)
                        native = {
                            "scope": {"projectRoot": str(project)}, "runError": None, "errors": [],
                            "queue": {"issues": [], "jobs": []}, "learningUsage": [],
                            "responses": [{"content": [], "stopReason": "stop"}],
                            "entries": [{"type": "message", "id": "user", "message": {
                                "role": "user", "content": "Public task",
                            }}], "sessionFile": str(run_dir / "session.jsonl"), "durationMs": 1,
                        }
                        run.save(run_dir / "pi-result.json", native)
                        run.save(run_dir / "execution-status.json", {"failure": None})
                        if mode == "A" and fault == "transport":
                            return None, "Service transport unavailable"
                        if mode == "A" and fault == "billing":
                            ledger.reserve(f"{run_dir.name}/main-1", "evaluation_execution", 100, 100)
                        return native, None

                with tempfile.TemporaryDirectory() as temp, \
                     patch.object(run, "verify_versions", return_value={}), \
                     patch.object(run, "grade_trace", side_effect=RuntimeError("Grader unavailable")) as grader:
                    output = Path(temp) / "failed-campaign"
                    with self.assertRaisesRegex(RuntimeError, "V2 campaign stopped|billing is incomplete"):
                        run.campaign(config, output, "offline-never-sent", backend=OfflineBackend())
                    self.assertEqual(modes, ["learn", "A"])
                    self.assertEqual(grader.call_count, 1 if fault == "grading" else 0)
                    rows = json.loads((output / "results.json").read_text(encoding="utf-8"))
                    self.assertEqual(len(rows), 1)
                    self.assertEqual(rows[0]["status"], "grading_failure" if fault == "grading" else "infrastructure_failure")
                    self.assertIsNone(rows[0]["score"])
                    self.assertTrue(rows[0]["memoryUnchanged"] and rows[0]["sourcesUnchanged"])

    def test_report_keeps_unstarted_rows_and_does_not_fabricate_zero_scores(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_v2.run.verify_versions", return_value={}):
            output = Path(temp) / "v2-empty-report"
            prepare_v2.prepare(output)
            data = report_v2.collect(output / "plan.json")
            self.assertEqual(len(data["rows"]), 3)
            self.assertTrue(all(row["status"] == "not_started" and row["score"] is None for row in data["rows"]))
            self.assertTrue(all(item["meanScore"] is None for item in data["groups"].values()))
            self.assertIsNone(data["audits"]["http"]["passed"])
            self.assertIsNone(data["passAt3"])
            self.assertIn("官方", report_v2.markdown(data))

    def test_directory_display_and_actual_injection_are_distinguished(self):
        native = {"entries": [{"type": "custom", "customType": "evolution-v2-retrieval", "data": {
            "snapshotHead": "0" * 64, "selectedMemoryIds": ["memory-id"], "catalogIds": ["skill-id"],
            "memoryContent": "memory reference", "catalogContent": "skill directory",
        }}]}
        rows = report_v2.injected(native, ["memory reference"])
        self.assertEqual([row["kind"] for row in rows], ["memory", "skill_catalog"])
        self.assertEqual([row["inActualRequest"] for row in rows], [True, False])


if __name__ == "__main__":
    unittest.main()
