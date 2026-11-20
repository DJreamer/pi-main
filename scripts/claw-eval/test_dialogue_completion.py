"""Check the fixed continuation boundary, public context, cost carryover and explicit learning retry offline."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import dialogue_completion as completion
import run
import variant_dialogue as protocol


def prefix_records():
    # Success is deliberately false: the continuation must depend on execution state, never on high scores.
    return [{"taskId": task, "group": group, "trial": 1, "status": "scored", "score": .1, "passed": False,
             "memoryUnchanged": True, "sourcesUnchanged": True}
            for task in protocol.TASKS[:5] for group in ("A", "B", "C")]


def failed_learning():
    reason = "RuntimeError: Tool transport failed for web_fetch (HTTP 500)."
    return ({"executionStatus": "infrastructure_failure", "freezeAllowed": False, "failure": reason},
            {"failure": reason, "hasPiResult": False})


class CompletionTests(unittest.TestCase):
    def test_only_the_original_tail_is_selected_even_when_all_previous_scores_are_low(self):
        records = prefix_records()
        before = deepcopy(records)
        self.assertEqual(completion.remaining_cases(records, *failed_learning()), protocol.cases("completion"))
        self.assertEqual([case["taskId"] for case in protocol.cases("completion")], list(protocol.TASKS[5:]))
        self.assertEqual(records, before)

    def test_missing_or_duplicate_previous_arm_cannot_enable_a_continuation(self):
        records = prefix_records()
        for changed in (records[:-1], records[:-1] + [records[0]]):
            with self.subTest(count=len(changed)), self.assertRaisesRegex(ValueError, "前五题"):
                completion.remaining_cases(changed, *failed_learning())

    def test_any_preceding_formal_attempt_in_the_tail_is_preserved_instead_of_replayed(self):
        records = prefix_records()
        records.append({**records[0], "taskId": protocol.TASKS[5], "status": "infrastructure_failure"})
        with self.assertRaisesRegex(ValueError, "不能按成绩"):
            completion.remaining_cases(records, *failed_learning())

    def test_source_extraction_or_a_completed_learning_result_is_not_the_registered_retry(self):
        failure, execution = failed_learning()
        with self.assertRaisesRegex(ValueError, "网页传输故障"):
            completion.remaining_cases(prefix_records(), {**failure, "failure": "extraction failed"}, execution)
        with self.assertRaisesRegex(ValueError, "网页传输故障"):
            completion.remaining_cases(prefix_records(), failure, {**execution, "hasPiResult": True})

    def test_configuration_keeps_models_tools_and_original_total_cap(self):
        old = {"cases": protocol.cases("eight"), "maxCampaignEstimatedUsd": 1., "modelId": "deepseek-flash",
               "simulatorModel": "deepseek-flash", "judgeModel": "deepseek-flash", "maxTurns": 25,
               "maxTotalOutputTokens": 16384, "timeoutSeconds": 900, "providerRetries": 0,
               "infrastructureReruns": 0, "protocolDifferences": ["original"], "retrieval": {"profile": "fixed"}}
        before = deepcopy(old)
        config = protocol.completion_configuration(old, {"retryOf": "retained-failure"}, {"id": "new-variant"})
        changed = {key for key in old if old[key] != config[key]}
        self.assertEqual(changed, {"cases", "protocolDifferences"})
        self.assertEqual(config["maxCampaignEstimatedUsd"], 1.)
        self.assertEqual(config["experimentProtocol"], protocol.COMPLETION_PROTOCOL)
        self.assertEqual(config["cases"], protocol.cases("completion"))
        self.assertEqual(old, before)

    def test_new_protocol_still_uses_only_the_public_dialogue_envelope(self):
        task = run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / protocol.TASKS[5] / "task.yaml")
        task.user_agent.persona, task.judge_rubric, task.reference_solution = "PRIVATE_PERSONA", "PRIVATE_RUBRIC", "PRIVATE_ANSWER"
        config = {"experimentProtocol": protocol.COMPLETION_PROTOCOL, "evolutionEngine": "hermes-v2", "retrieval": {},
                  "modelId": "deepseek-flash", "clawCommit": "fixed", "maxTurns": 25, "maxOutputTokens": 2048,
                  "maxTotalOutputTokens": 16384, "maxInputBytes": 150000, "timeoutSeconds": 900,
                  "completionFrom": {"retryOf": "PRIVATE_PREVIOUS_SOURCE"}}
        for group in ("learn", "A", "B", "C"):
            envelope = run.public_envelope(task, config, Path("."), Path("."), group,
                                           "current learning only" if group == "B" else None)
            self.assertEqual(envelope["dialogueRounds"], 8)
            self.assertNotIn("PRIVATE_", json.dumps(envelope))
            self.assertEqual("history" in envelope, group == "B")

    def test_prior_spending_consumes_the_same_original_budget(self):
        with TemporaryDirectory() as temporary:
            config = {"experimentProtocol": protocol.COMPLETION_PROTOCOL, "maxCampaignEstimatedUsd": 1.,
                      "priceBasis": "offline", "priceUsdPerMillion": {"input": 1., "output": 1., "cacheRead": 0.}}
            ledger = run.Ledger(config, Path(temporary) / "unused-ledger.json")
            ledger.records["previous"] = {"phase": "learning_source_execution", "estimatedUsd": .96,
                                           "reservedUsd": .96, "status": "reported"}
            self.assertFalse(ledger.reserve("new-request", "evaluation_execution", 50000, 1024))
            self.assertEqual(ledger.total_upper(), .96)
            self.assertEqual(list(ledger.records), ["previous"])

    def test_old_variant_refuses_the_new_stage(self):
        with self.assertRaisesRegex(ValueError, "original stages"):
            protocol.verify_variant(Path("."), {"dialogueStage": "completion"}, [])

    def test_learning_provenance_is_host_only_and_does_not_copy_partial_memory(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            previous = directory / "previous-learning"
            previous.mkdir()
            marker = previous / "wire.jsonl"
            marker.write_text("old-partial-source", encoding="utf-8")
            backend = completion.CompletionBackend.__new__(completion.CompletionBackend)
            backend.original_learning = str(previous)
            for index, attempt in ((5, 2), (6, 1)):
                project = directory / f"fresh-{index}"
                task = run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / protocol.TASKS[index] / "task.yaml")
                training = backend.prepare_training(task, {"learningInput": "same-task-public"}, project)
                saved = completion.read(project / "learning-attempt.json")
                self.assertEqual(saved["attempt"], attempt)
                self.assertEqual(saved["retryOf"], str(previous) if attempt == 2 else None)
                self.assertEqual(training.prompt.text, task.prompt.text)
                self.assertFalse((project / ".pi/evolution-v2").exists())
            self.assertEqual(marker.read_text(encoding="utf-8"), "old-partial-source")

    def test_repeated_click_never_starts_an_existing_batch(self):
        with TemporaryDirectory() as temporary:
            output = Path(temporary) / "existing"
            output.mkdir()
            state = ({}, output, {}, Path(temporary), Path(temporary), {})
            with patch.object(completion, "verify"), patch.object(completion, "read_prepared", return_value=state), \
                    patch.object(run, "credentials") as credential, patch.object(run, "campaign") as campaign:
                with self.assertRaisesRegex(FileExistsError, "不会自动重跑"):
                    completion.execute(Path(temporary) / "plan.json")
            credential.assert_not_called()
            campaign.assert_not_called()


if __name__ == "__main__":
    unittest.main()
