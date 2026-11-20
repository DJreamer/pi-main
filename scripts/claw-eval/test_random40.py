"""Check fixed sampling, strict protocol separation, grading projection and incomplete-report accounting offline."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import run
import random40
import random40_backend
import report_random40
import variant_random40 as protocol
import variant_dialogue


class RandomFortyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.population = protocol.inventory(run.ROOT)
        cls.selected = protocol.sample(cls.population)

    def test_selection_is_forty_distinct_uniform_candidates_and_never_uses_scores(self):
        self.assertEqual(len(self.population), 300)
        self.assertGreaterEqual(sum(row["eligible"] for row in self.population), 40)
        self.assertEqual(len(self.selected), 40)
        self.assertEqual(len({row["taskId"] for row in self.selected}), 40)
        self.assertTrue(all(row["eligible"] and row["split"] != "multimodal" for row in self.selected))
        self.assertEqual(protocol.sample(list(reversed(self.population))), self.selected)
        self.assertTrue(all("score" not in row for row in self.population))
        with self.assertRaisesRegex(ValueError, "Fewer than forty"):
            protocol.sample(self.selected[:39])

    def test_all_selected_tasks_pass_public_boundary_without_private_material(self):
        for selected in self.selected:
            task = run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / selected["taskPath"])
            config = protocol.configuration(run.ROOT, selected, {}, {}, {})
            task.judge_rubric = "PRIVATE_RANDOM40_RUBRIC"
            task.reference_solution = "PRIVATE_RANDOM40_SOLUTION"
            task.user_agent.persona = "PRIVATE_RANDOM40_PERSONA"
            if selected["kind"] == "dialogue":
                random40_backend.check_dialogue(task)
            for group in ("learn", "A", "B", "C"):
                envelope = run.public_envelope(task, config, Path("project"), Path("run"), group, "public history" if group == "B" else None)
                self.assertNotIn("PRIVATE_RANDOM40_", json.dumps(envelope))
                self.assertEqual(envelope["workflow"], "review-select-check-v1")
                self.assertEqual("dialogueRounds" in envelope, selected["kind"] == "dialogue")
                self.assertLessEqual(envelope["maxTurns"], task.environment.max_turns)
                self.assertEqual("history" in envelope, group == "B")

    def test_new_protocol_does_not_extend_the_old_dialogue_or_reviewed_allowlist(self):
        self.assertFalse(protocol.PROTOCOLS & variant_dialogue.PROTOCOLS)
        self.assertIn(protocol.DIALOGUE, run.DIALOGUE_PROTOCOLS)
        self.assertNotIn(protocol.GENERAL, run.DIALOGUE_PROTOCOLS)
        self.assertTrue(protocol.PROTOCOLS <= run.REVIEWED_PROTOCOLS)
        self.assertTrue(protocol.PROTOCOLS <= run.HYBRID_PROTOCOLS)

    def test_configuration_requires_exact_frozen_sample_models_allocations_and_sources(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            selection = directory / "selection.json"
            run.save(selection, {"seed": protocol.SEED, "population": self.population, "selected": self.selected})
            proof = {"file": str(selection), "sha256": run.digest(selection), "position": 0}
            variant = {"baseCommit": run.git("rev-parse", "HEAD"), "files": {}}
            probe = {"directory": str(directory / "embedding-probe"), "maxEstimatedUsd": protocol.PROBE_CAP, "chargeToBatch": False}
            config = protocol.configuration(run.ROOT, self.selected[0], proof, variant, probe)
            with patch.object(protocol, "create_variant", return_value=variant), patch.object(protocol.variant_reviewed, "verify_changed_paths") as changed:
                protocol.verify_variant(run.ROOT, config, [])
                changed.assert_called_once()
                for key, value in (("modelId", "other"), ("maxCampaignEstimatedUsd", 2), ("groups", ["C"]), ("trials", 3)):
                    altered = {**config, key: value}
                    with self.subTest(key=key), self.assertRaisesRegex(ValueError, "task, source, model or policy"):
                        protocol.verify_variant(run.ROOT, altered, [])
                altered = deepcopy(config)
                altered["embeddingProbe"]["chargeToBatch"] = True
                with self.assertRaises(ValueError):
                    protocol.verify_variant(run.ROOT, altered, [])
                selection.write_text("{}", encoding="utf8")
                with self.assertRaisesRegex(ValueError, "sample proof changed"):
                    protocol.verify_variant(run.ROOT, config, [])

    def test_reference_projection_removes_only_exact_prefix_and_keeps_event_order_and_bytes(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            run.save(directory / "agent-input.json", {"history": "historical write, not current"})
            events = [{"type": "trace_start"}, {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "historical write, not current"}]}},
                {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "current task"}]}},
                {"type": "tool_dispatch", "request_body": {"amount": 100}}, {"type": "message", "message": {"role": "user", "content": []}},
                {"type": "audit_snapshot"}, {"type": "trace_end"}]
            lines = [(json.dumps(event) + "\r\n").encode() for event in events]
            original = b"".join(lines)
            (directory / "claw-trace.jsonl").write_bytes(original)
            random40_backend.clean_trace("B", directory, {"entries": []})
            self.assertEqual((directory / "trace-before-reference-filter.jsonl").read_bytes(), original)
            self.assertEqual((directory / "claw-trace.jsonl").read_bytes(), b"".join([lines[0], *lines[2:]]))
            self.assertEqual(report_random40.optional(directory / "trace-projection.json", {})["removedReferenceCount"], 1)

    def test_mismatched_reference_fails_without_changing_the_trace(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            run.save(directory / "agent-input.json", {"history": "expected"})
            events = [{"type": "trace_start"}, {"type": "message", "message": {"role": "user", "content": [{"text": "different"}]}}]
            content = "\n".join(json.dumps(event) for event in events).encode()
            (directory / "claw-trace.jsonl").write_bytes(content)
            with self.assertRaisesRegex(ValueError, "prefix differs"):
                random40_backend.clean_trace("B", directory, {})
            self.assertEqual((directory / "claw-trace.jsonl").read_bytes(), content)

    def test_memory_and_catalog_prefixes_are_both_projected_for_c_and_a_is_unchanged(self):
        for group in ("A", "C"):
            with TemporaryDirectory() as temporary:
                directory = Path(temporary)
                events = [{"type": "trace_start"}]
                if group == "C":
                    events += [{"type": "message", "message": {"role": "user", "content": [{"text": text}]}} for text in ("memory", "catalog")]
                events.append({"type": "trace_end"})
                content = b"".join((json.dumps(event) + "\n").encode() for event in events)
                (directory / "claw-trace.jsonl").write_bytes(content)
                native = {"entries": [{"type": "custom", "customType": "evolution-v2-retrieval", "data": {"memoryContent": "memory", "catalogContent": "catalog"}}]}
                random40_backend.clean_trace(group, directory, native)
                projected = report_random40.jsonlines(directory / "claw-trace.jsonl")
                self.assertEqual([event["type"] for event in projected], ["trace_start", "trace_end"])
                if group == "A":
                    self.assertEqual((directory / "claw-trace.jsonl").read_bytes(), content)

    def test_missing_results_stay_missing_and_unknown_cost_is_not_zero(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            item = {"runDir": str(directory / "tasks/task"), "taskId": "task", "position": 0, "kind": "dialogue"}
            task = report_random40.collect_task(item, {})
            self.assertEqual(len(task["rows"]), 3)
            self.assertTrue(all(row["score100"] is None for row in task["rows"]))
            usage = report_random40.costs([{"usage": None, "estimatedUsd": None, "reservedUsd": .01}])
            self.assertIsNone(usage["estimatedUsd"])
            self.assertEqual(usage["upperAccountingUsd"], .01)
            self.assertEqual(usage["unknownUsageRequests"], 1)

    def test_means_distinguish_paired_coverage_and_never_report_pass_at_three(self):
        rows = [{"taskId": str(index), "group": group, "status": "scored", "score100": value,
                 "passed": value >= 75, "validFrozenEvidence": True, "experience": None}
                for index in range(2) for group, value in (("A", 80), ("B", 90), ("C", 85))]
        rows[-1].update(status="grading_failure", score100=None, passed=None)
        summary = report_random40.summarize(rows)
        self.assertEqual(summary["pairedComplete"]["tasks"], 1)
        self.assertEqual(summary["pairedComplete"]["C-A"]["meanDifference"], 5)
        self.assertIsNone(summary["groups"]["A"]["meanOfAll40"])
        self.assertEqual(summary["groups"]["C"]["scored"], 1)
        self.assertIsNone(summary["passAt3"])
        self.assertIsNone(summary["passAll3"])

    def test_existing_output_is_rejected_before_any_task_or_paid_call(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            with self.assertRaises(FileExistsError):
                random40.prepare(directory)

    def test_complete_report_always_contains_all_forty_tasks_and_120_expected_arms(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            selection = directory / "selection.json"
            run.save(selection, {"selected": self.selected})
            items = []
            for position, selected in enumerate(self.selected):
                config = directory / "configs" / f"{position}.json"
                run.save(config, {"piCommit": "offline-pi", "clawCommit": "offline-claw"})
                items.append({"taskId": selected["taskId"], "position": position, "kind": selected["kind"],
                    "configuration": str(config), "configurationSha256": run.digest(config),
                    "runDir": str(directory / "tasks" / selected["taskId"])})
            run.save(directory / "plan.json", {"protocol": "random40-text-reviewed-v1", "selection": str(selection),
                "selectionSha256": run.digest(selection), "configurations": items, "runDir": str(directory / "runs"),
                "populationCount": 300, "eligibleCount": 67, "sampleKinds": {}, "seed": protocol.SEED})
            report = report_random40.report(directory / "plan.json")
            self.assertTrue(report.is_file())
            data = report_random40.optional(report.parent / "complete-results.json", {})
            self.assertEqual(len(data["tasks"]), 40)
            self.assertEqual(len(data["rows"]), 120)
            self.assertEqual(data["summary"]["pairedComplete"]["tasks"], 0)
            self.assertTrue(all(row["score100"] is None for row in data["rows"]))
            self.assertEqual(len((report.parent / "all-120-attempts.csv").read_text(encoding="utf-8-sig").splitlines()), 121)

    def test_unsettled_request_stops_its_task_without_consuming_another_tasks_allocation(self):
        with TemporaryDirectory() as temporary:
            config = protocol.configuration(run.ROOT, self.selected[0], {}, {}, {})
            first = run.Ledger(config, Path(temporary) / "first.json")
            second = run.Ledger(config, Path(temporary) / "second.json")
            self.assertTrue(first.reserve("first/request", "learning_source_execution", 100, 10))
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                first.reserve("first/retry", "learning_source_execution", 100, 10)
            self.assertTrue(second.reserve("second/request", "learning_source_execution", 100, 10))
            self.assertNotIn("first/request", second.records)
            self.assertNotIn("first/retry", first.records)


if __name__ == "__main__":
    unittest.main()
