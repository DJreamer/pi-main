"""Offline protocol, budget, provenance and aggregation tests; no real provider APIs."""

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch

import httpx
import run
from report import request_texts, usage_total
from summarize import validate_lineage

sys.path.insert(0, str(run.DEFAULT_UPSTREAM / "src"))
from claw_eval.models.task import TaskDefinition
from claw_eval.models.content import ToolUseBlock
from claw_eval.runner.dispatcher import ToolDispatcher


class EvaluationBoundaries(unittest.TestCase):
    def test_request_audit_reads_string_and_block_text_encodings(self):
        self.assertEqual(
            request_texts(
                {
                    "messages": [
                        {"role": "user", "content": "whole history"},
                        {
                            "role": "user",
                            "content": [{"type": "text", "text": "whole memory"}],
                        },
                    ]
                }
            ),
            ["whole history", "whole memory"],
        )

    def setUp(self):
        self.config = json.loads((run.HERE / "smoke.json").read_text(encoding="utf-8"))

    def test_hidden_material_never_crosses_agent_boundary(self):
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks/T010_contact_lookup/task.yaml"
        )
        task.reference_solution = "HIDDEN_REFERENCE_SENTINEL"
        task.judge_rubric = "HIDDEN_RUBRIC_SENTINEL"
        task.local_grader_files = ["HIDDEN_GRADER_PATH_SENTINEL"]
        envelope = run.public_envelope(
            task, self.config, Path("project"), Path("project/run"), "A", None
        )
        serialized = json.dumps(envelope)
        self.assertNotIn("HIDDEN_", serialized)
        self.assertNotIn("scoring_components", envelope)
        self.assertNotIn("tool_endpoints", envelope)
        self.assertEqual(envelope["prompt"], task.prompt.text)

    def test_learning_data_is_disjoint_from_evaluation_fixtures(self):
        configs = [
            self.config,
            json.loads((run.HERE / "frozen-baseline.json").read_text(encoding="utf-8")),
            json.loads(
                (run.HERE / "inventory-repair.json").read_text(encoding="utf-8")
            ),
        ]
        for config in configs:
            for case in config["cases"]:
                task = TaskDefinition.from_yaml(
                    run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
                )
                path = (
                    run.DEFAULT_UPSTREAM
                    / task.services[0].env[case["trainingFixtureEnv"]]
                )
                evaluation = json.loads(path.read_text(encoding="utf-8"))
                key = case.get(
                    "recordIdField",
                    "contact_id" if case["family"] == "contacts" else "task_id",
                )
                self.assertTrue(
                    {r[key] for r in evaluation}.isdisjoint(
                        {r[key] for r in case["trainingFixture"]}
                    )
                )

    def test_frozen_baseline_has_balanced_group_order_and_54_planned_trials(self):
        config = json.loads(
            (run.HERE / "frozen-baseline.json").read_text(encoding="utf-8")
        )
        orders = [run.trial_groups(config, n) for n in range(1, 4)]
        self.assertEqual(
            len(config["cases"]) * config["trials"] * len(config["groups"]), 54
        )
        self.assertTrue(
            all(sorted(column) == ["A", "B", "C"] for column in zip(*orders))
        )
        with self.assertRaises(ValueError):
            run.trial_groups({**config, "groupOrderByTrial": [["A", "B", "B"]] * 3}, 1)

    def test_agent_limit_is_distinct_from_campaign_budget_and_infrastructure(self):
        for reason, status in (
            ("Model turn budget exceeded.", "agent_limit_failure"),
            (
                "Campaign cost reservation rejected; no request was sent.",
                "campaign_budget_stop",
            ),
            ("HTTP 503 provider unavailable", "infrastructure_failure"),
        ):
            self.assertEqual(
                run.stopped_run_status({"runError": reason, "responses": []}), status
            )

    def test_inventory_repair_preserves_all_nine_original_attempt_links(self):
        config = json.loads(
            (run.HERE / "inventory-repair.json").read_text(encoding="utf-8")
        )
        self.assertEqual(len(config["priorAttempts"]), 9)
        for trial in range(1, 4):
            for group in run.trial_groups(config, trial):
                task_id = config["cases"][0]["taskId"]
                lineage = run.attempt_fields(config, task_id, group, trial)
                self.assertEqual(lineage["attempt"], 2)
                self.assertEqual(
                    lineage["retryOf"],
                    config["priorAttempts"][f"{task_id}/{group}/{trial}"]["runDir"],
                )
                self.assertIn(f"{group}-{trial}-", lineage["retryOf"])
        with self.assertRaises(KeyError):
            run.attempt_fields(config, "unrelated-task", "A", 1)

    def test_inventory_training_uses_public_response_field_names(self):
        config = json.loads(
            (run.HERE / "inventory-repair.json").read_text(encoding="utf-8")
        )
        original = json.loads(
            (run.HERE / "frozen-baseline.json").read_text(encoding="utf-8")
        )
        case = config["cases"][0]
        task = TaskDefinition.from_yaml(
            run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
        )
        evaluation = json.loads(
            (
                run.DEFAULT_UPSTREAM / task.services[0].env[case["trainingFixtureEnv"]]
            ).read_text(encoding="utf-8")
        )
        shared_fields = set.intersection(*(set(record) for record in evaluation))
        self.assertEqual(set(case["trainingFixture"][0]), shared_fields)
        for key in (
            "piCommit",
            "clawCommit",
            "modelId",
            "judgeModel",
            "groups",
            "trials",
            "groupOrderByTrial",
            "maxTurns",
            "maxOutputTokens",
            "maxTotalOutputTokens",
            "maxInputBytes",
            "timeoutSeconds",
            "judgeMaxCallsPerRun",
            "judgeMaxOutputTokens",
        ):
            self.assertEqual(config[key], original[key])

    def test_summary_rejects_a_repair_link_to_a_different_group(self):
        with tempfile.TemporaryDirectory() as temp:
            parent = {
                "taskId": "task",
                "group": "A",
                "trial": 1,
                "attempt": 1,
                "runDir": temp,
            }
            child = {
                **parent,
                "attempt": 2,
                "retryOf": temp,
                "runDir": str(Path(temp) / "child"),
            }
            self.assertEqual(validate_lineage([parent], [child]), 1)
            with self.assertRaises(AssertionError):
                validate_lineage([parent], [{**child, "group": "B"}])

    def test_six_training_fixtures_work_with_unmodified_official_services(self):
        config = json.loads(
            (run.HERE / "frozen-baseline.json").read_text(encoding="utf-8")
        )
        with tempfile.TemporaryDirectory() as temp:
            for case in config["cases"]:
                with self.subTest(task=case["taskId"]):
                    task = TaskDefinition.from_yaml(
                        run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
                    )
                    fixture = Path(temp) / (case["taskId"] + ".json")
                    run.save(fixture, case["trainingFixture"])
                    task.services[0].env[case["trainingFixtureEnv"]] = str(fixture)
                    task.apply_port_offset(run.unused_port() - task.services[0].port)
                    with run.LocalServiceManager(
                        task.services, cwd=run.DEFAULT_UPSTREAM
                    ):
                        with httpx.Client(trust_env=False, timeout=10) as client:
                            reset = client.post(task.services[0].reset_endpoint)
                            self.assertEqual(reset.json()["status"], "reset")
                        dispatcher = ToolDispatcher(task.get_endpoint_map())
                        params = {}
                        if case["family"] == "finance":
                            params = {
                                "start_date": "2001-01-01",
                                "end_date": "2001-01-31",
                            }
                        elif case["family"] == "kb":
                            params = {"query": "telescope"}
                        try:
                            result, dispatch = dispatcher.dispatch(
                                ToolUseBlock(
                                    id="fixture-test",
                                    name=task.tools[0].name,
                                    input=params,
                                ),
                                "offline-fixture-test",
                            )
                            self.assertEqual(dispatch.response_status, 200)
                            self.assertFalse(result.is_error)
                            self.assertIn(
                                case["trainingFixture"][0][case["recordIdField"]],
                                result.content[0].text,
                            )
                        finally:
                            dispatcher.close()

    def test_no_pass_three_claim_for_one_or_incomplete_trials(self):
        self.assertIsNone(run.metrics([1.0], 1)["passAll3"])
        self.assertIsNone(run.metrics([1.0, 1.0], 3)["passAll3"])
        mixed = run.metrics([1.0, 1.0, 0.0], 3)
        self.assertEqual(mixed["passAt3"], 1)
        self.assertEqual(mixed["passAll3"], False)
        self.assertAlmostEqual(mixed["upstreamProbabilityPassHat3"], (2 / 3) ** 3)

    def test_unknown_and_failed_usage_remains_reserved(self):
        with tempfile.TemporaryDirectory() as temp:
            ledger = run.Ledger(self.config, Path(temp) / "cost.json")
            self.assertTrue(ledger.reserve("failed", "learning", 1000, 100))
            before = ledger.total_upper()
            ledger.finish("failed", {"input": 0, "output": 0}, False)
            self.assertEqual(before, ledger.total_upper())
            summary = usage_total(list(ledger.records.values()))
            self.assertIsNone(summary["estimatedUsd"])
            self.assertEqual(summary["upperAccountingUsd"], before)
            self.assertFalse(ledger.reserve("too-large", "grading", 1_000_000, 100))

    def test_complete_history_preserves_tools_without_private_reasoning(self):
        result = {
            "entries": [
                {
                    "type": "message",
                    "id": "a",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": "PRIVATE"},
                            {
                                "type": "toolCall",
                                "id": "call",
                                "name": "lookup",
                                "arguments": {"query": "source"},
                            },
                        ],
                    },
                },
                {
                    "type": "message",
                    "id": "b",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": "call",
                        "toolName": "lookup",
                        "content": [{"type": "text", "text": "FULL_RESULT"}],
                        "isError": False,
                    },
                },
            ]
        }
        history = run.visible_history(result)
        self.assertIn("FULL_RESULT", history)
        self.assertIn('"query": "source"', history)
        self.assertNotIn("PRIVATE", history)

    def test_snapshot_preserves_long_windows_evidence_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            if os.name == "nt":
                root = Path("\\\\?\\" + str(root.resolve()))
            evidence = root / "evidence"
            source = (
                evidence
                / ("a" * 60)
                / ("b" * 60)
                / ("c" * 60)
                / ("d" * 60)
                / "source.json"
            )
            source.parent.mkdir(parents=True)
            source.write_text("native evidence", encoding="utf-8")
            archive = root / "snapshot.zip"
            try:
                run.write_snapshot(evidence, archive)
                with zipfile.ZipFile(archive) as saved:
                    self.assertEqual(
                        saved.read(source.relative_to(evidence).as_posix()),
                        b"native evidence",
                    )
            finally:
                self.assertEqual(
                    str(root).removeprefix("\\\\?\\"), str(Path(temp).resolve())
                )
                shutil.rmtree(root)

    def test_bridge_uses_identical_learning_and_receiving_scopes_without_sending_requests(
        self,
    ):
        with tempfile.TemporaryDirectory() as temp, patch.dict(
            os.environ, {"DEEPSEEK_API_KEY": "test-never-sent"}
        ):
            project = Path(temp)
            os.environ["PI_CODING_AGENT_DIR"] = str(project / "credentials")
            task = TaskDefinition(
                task_id="unit", task_name="unit", prompt={"text": "Independent task"}
            )
            config = {**self.config, "maxCampaignEstimatedUsd": 0}
            ledger = run.Ledger(config, project / "ledger.json")
            scopes = []
            for mode in ("learn", "C"):
                run_dir = project / mode
                run_dir.mkdir()
                envelope = run.public_envelope(
                    task, config, project, run_dir, mode, None
                )
                result, events, failure = run.run_bridge(
                    envelope, ledger, run_dir, task
                )
                self.assertIsNone(failure)
                self.assertIsNotNone(result)
                scopes.append(result["scope"])
                self.assertEqual(result["scope"]["serviceId"], envelope["serviceId"])
                self.assertFalse((run_dir / "provider-requests.jsonl").exists())
            self.assertEqual(scopes[0], scopes[1])
            self.assertEqual(ledger.records, {})


if __name__ == "__main__":
    unittest.main()
