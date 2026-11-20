"""Offline checks for the same-task protocol; no Docker, Agent or provider execution."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import prepare_same_task
import report_same_task
import run
from sandbox_eval import SandboxBackend
from claw_eval.models.task import TaskDefinition


IMAGE = "sha256:" + "0" * 64


def learned_result(reason=None):
    return {
        "scope": {"projectId": "offline-scope"},
        "runError": reason, "errors": [], "queue": {"issues": [], "jobs": []},
        "responses": [{"content": [], "stopReason": "error" if reason else "stop", "errorMessage": reason}],
        "entries": [{"type": "message", "id": "source-user", "message": {"role": "user", "content": "Public task"}}],
        "sessionFile": "offline-test.jsonl", "durationMs": 1,
        "library": {"items": []}, "requests": 0,
    }


def input_limit_result(project: Path):
    """Build a local pre-request refusal with its owned extraction evidence."""
    native = learned_result()
    native["scope"] = {"projectRoot": str(project.resolve()), "projectId": "offline-scope"}
    native["errors"] = ["The complete learning source exceeds the input budget."]
    native["learningUsage"] = []
    source = {"sessionId": "offline-source", "sessionFile": str(project / "source.jsonl")}
    extraction = project / ".pi/evolution/extractions/input-limit.json"
    model = {"provider": "deepseek", "id": "deepseek-flash"}
    run.save(extraction, {
        "status": "error", "reason": native["errors"][0],
        "scope": native["scope"], "source": source, "sourceDigest": "0" * 64,
        "model": model, "context": {"messages": [{"content": "x" * 60_001}]},
        "budget": {"maxSourceChars": 60_000}, "response": None,
        "savedFacts": [], "savedMemories": [],
    })
    native["queue"]["jobs"] = [{"job": {
        "scope": native["scope"], "source": source, "sourceDigest": "0" * 64,
        "model": model, "state": {
            "status": "finished", "extractionStatus": "error", "resultFile": str(extraction),
        },
    }}]
    return native


class SameTaskProtocol(unittest.TestCase):
    def test_tuning_variant_rejects_undeclared_or_modified_sources(self):
        config = prepare_same_task.configurations(IMAGE)["http"]
        with self.assertRaisesRegex(RuntimeError, "uncommitted changes"):
            run.verify_versions(config)
        variant = prepare_same_task.uncapped_variant()
        config.update(
            coreVariant=variant,
            experimentProtocol="same-task-10-no-extraction-character-limit-v1",
        )
        # V2 adds separately registered core files: an old V1 variant must continue to reject them.
        with self.assertRaisesRegex(RuntimeError, "Core changes differ"):
            run.verify_versions(config)
        real_git = run.git

        def v1_source_layout(*args, cwd=run.ROOT):
            if args[:3] == ("diff", "--name-only", "HEAD"):
                return "\n".join(sorted(variant["files"]))
            return real_git(*args, cwd=cwd)

        # Exercise the retained V1 allowlist against a controlled V1-only diff, using real source hashes.
        with patch.object(run, "git", side_effect=v1_source_layout):
            self.assertEqual(run.verify_versions(config)["coreVariant"], variant)
            variant["files"][".pi/lib/evolution/fact-extractor.ts"]["sha256"] = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "registered hash"):
                run.verify_versions(config)

    def test_selection_is_ten_tasks_and_one_trial_with_all_costs_capped(self):
        configs = prepare_same_task.configurations(IMAGE)
        cases = [case for config in configs.values() for case in config["cases"]]
        self.assertEqual(len(cases), 10)
        self.assertEqual(len({case["taskId"] for case in cases}), 10)
        self.assertIn("T100_reverse_decoder", {case["taskId"] for case in cases})
        self.assertTrue(all(case["learningInput"] == "same-task-public" for case in cases))
        self.assertEqual(sum(config["maxCampaignEstimatedUsd"] for config in configs.values()), 1.5)
        for config in configs.values():
            self.assertEqual(config["trials"], 1)
            self.assertEqual(config["modelId"], "deepseek-flash")
            self.assertEqual(config["judgeModel"], "deepseek-flash")
            self.assertEqual(run.trial_groups(config, 1), ["A", "B", "C"])
            self.assertEqual(config["providerRetries"], 0)
            self.assertTrue(config["gradeStoppedAgentRuns"])
            self.assertIsNone(run.metrics([1.0], 1)["passAt3"])

    def test_http_learning_preserves_original_public_prompt_and_reset_fixture(self):
        config = prepare_same_task.configurations(IMAGE)["http"]
        with tempfile.TemporaryDirectory() as temp:
            for case in config["cases"]:
                task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml")
                training = run.HttpBackend().prepare_training(task, case, Path(temp))
                self.assertEqual(training.model_dump(), task.model_dump())
                self.assertIsNot(training, task)
                training.services[0].port += 1
                self.assertNotEqual(training.services[0].port, task.services[0].port)
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_file_learning_keeps_public_files_without_passing_grader_material(self):
        config = prepare_same_task.configurations(IMAGE)["sandbox"]
        backend = SandboxBackend.__new__(SandboxBackend)
        for case in config["cases"]:
            task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml")
            task.reference_solution = "HIDDEN_REFERENCE_SENTINEL"
            task.judge_rubric = "HIDDEN_RUBRIC_SENTINEL"
            training = backend.prepare_training(task, case, Path("unused"))
            self.assertEqual(training.sandbox_files, task.sandbox_files)
            self.assertEqual(training.task_file, task.task_file)
            envelope = run.public_envelope(training, config, Path("project"), Path("run"), "learn", None)
            self.assertEqual(envelope["prompt"], task.prompt.text)
            text = json.dumps(envelope)
            self.assertNotIn("HIDDEN_", text)
            for private in task.sandbox_grader_files:
                self.assertNotIn(private, text)
            self.assertNotIn("env_snapshot_commands", envelope)

    def test_empty_memory_and_agent_failure_do_not_trigger_source_replay(self):
        case = {"learningInput": "same-task-public"}
        self.assertTrue(run.learning_readiness(learned_result(), None, case)["freezeAllowed"])
        limited = learned_result("Model turn budget exceeded.")
        self.assertTrue(run.learning_readiness(limited, None, case)["freezeAllowed"])
        self.assertFalse(run.learning_readiness(limited, None, {})["freezeAllowed"])
        self.assertFalse(run.learning_readiness(limited, "Docker unavailable", case)["freezeAllowed"])
        for reason in ("Campaign cost reservation rejected", "HTTP 503 provider unavailable"):
            self.assertFalse(run.learning_readiness(learned_result(reason), None, case)["freezeAllowed"])
        for state in ("running", "failed"):
            native = learned_result()
            native["queue"]["jobs"] = [{"job": {"state": {"status": state}}}]
            self.assertFalse(run.learning_readiness(native, None, case)["freezeAllowed"])
        native = learned_result()
        native["queue"]["issues"] = ["extraction failed"]
        self.assertFalse(run.learning_readiness(native, None, case)["freezeAllowed"])

    def test_campaign_scores_final_artifacts_but_keeps_agent_failure_status(self):
        config = prepare_same_task.configurations(IMAGE)["http"]
        config["cases"] = config["cases"][:1]
        modes = []

        class OfflineBackend(run.HttpBackend):
            def metadata(self):
                return {"name": "offline-protocol-test"}

            def execute(self, task, config, mode, project, run_dir, ledger, history=None):
                modes.append(mode)
                run_dir.mkdir(parents=True)
                native = learned_result("Model turn budget exceeded.")
                run.save(run_dir / "pi-result.json", native)
                run.save(run_dir / "execution-status.json", {"failure": None})
                return native, None

        grading = {"task_score": 0.2, "passed": False, "scores": {}, "judge_calls": []}
        with tempfile.TemporaryDirectory() as temp, patch.object(run, "verify_versions", return_value={}), patch.object(run, "grade_trace", return_value=grading) as grader:
            directory = Path(temp) / "campaign"
            run.campaign(config, directory, "offline-never-sent", backend=OfflineBackend())
            rows = json.loads((directory / "results.json").read_text(encoding="utf-8"))
            self.assertEqual(modes, ["learn", "A", "B", "C"])
            self.assertEqual(grader.call_count, 3)
            self.assertEqual([row["score"] for row in rows], [0.2] * 3)
            self.assertTrue(all(row["status"] == "scored" and row["executionStatus"] == "agent_limit_failure" for row in rows))
            self.assertTrue(all(row["memoryUnchanged"] and row["sourcesUnchanged"] for row in rows))
            self.assertEqual(len(list((directory / "projects" / config["cases"][0]["taskId"]).glob("learn-*"))), 1)

    def test_local_input_refusal_requires_explicit_amendment_and_original_evidence(self):
        case = {"learningInput": "same-task-public"}
        with tempfile.TemporaryDirectory() as temp:
            native = input_limit_result(Path(temp))
            before = run.digest(Path(native["queue"]["jobs"][0]["job"]["state"]["resultFile"]))
            self.assertFalse(run.learning_readiness(native, None, case)["freezeAllowed"])
            readiness = run.learning_readiness(native, None, case, retain_learning_input_limit=True)
            self.assertTrue(readiness["freezeAllowed"])
            limit = readiness["baselineLearningFailure"]
            self.assertEqual(limit["kind"], "source_input_limit")
            self.assertEqual(limit["resultSha256"], before)
            self.assertGreater(limit["sourceChars"], limit["maxSourceChars"])
            self.assertFalse(run.learning_readiness(native, None, {}, retain_learning_input_limit=True)["freezeAllowed"])
        with self.assertRaisesRegex(ValueError, "explicit same-task experiment resume"):
            run.campaign(
                prepare_same_task.configurations(IMAGE)["http"], Path("unused"),
                "offline-never-sent", retain_learning_input_limit=True,
            )

    def test_input_refusal_amendment_does_not_hide_transport_or_identity_failures(self):
        case = {"learningInput": "same-task-public"}
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            native = input_limit_result(project)
            for error in ("HTTP 503 provider unavailable", "Campaign cost reservation rejected"):
                native["errors"] = [error]
                self.assertFalse(run.learning_readiness(native, None, case, retain_learning_input_limit=True)["freezeAllowed"])
            for field, value in (
                ("response", {"stopReason": "error"}),
                ("sourceDigest", "1" * 64),
                ("scope", {"projectRoot": "different-scope"}),
                ("context", {"messages": []}),
            ):
                native = input_limit_result(project)
                path = Path(native["queue"]["jobs"][0]["job"]["state"]["resultFile"])
                changed = json.loads(path.read_text(encoding="utf-8"))
                changed[field] = value
                run.save(path, changed)
                self.assertFalse(run.learning_readiness(native, None, case, retain_learning_input_limit=True)["freezeAllowed"])

    def test_amended_resume_only_runs_unstarted_arms_and_archives_prior_status(self):
        config = prepare_same_task.configurations(IMAGE)["sandbox"]
        modes = []

        class OfflineBackend(run.HttpBackend):
            def metadata(self):
                return {"name": "offline-protocol-test"}

            def execute(self, task, config, mode, project, run_dir, ledger, history=None):
                modes.append((task.task_id, mode))
                run_dir.mkdir(parents=True)
                native = (
                    input_limit_result(project)
                    if mode == "learn" and task.task_id == "T103_schema_migration"
                    else learned_result()
                )
                native["scope"] = {"projectRoot": str(project.resolve()), "projectId": "offline-scope"}
                run.save(run_dir / "pi-result.json", native)
                run.save(run_dir / "execution-status.json", {"failure": None})
                return native, None

        grading = {"task_score": 0.2, "passed": False, "scores": {}, "judge_calls": []}
        with tempfile.TemporaryDirectory() as temp, patch.object(run, "verify_versions", return_value={"adapter": run.manifest(run.HERE)}), patch.object(run, "grade_trace", return_value=grading):
            directory = Path(temp) / "campaign"
            with self.assertRaisesRegex(RuntimeError, "Learning cannot be frozen"):
                run.campaign(config, directory, "offline-never-sent", backend=OfflineBackend())
            original_config = (directory / "preregistered.json").read_bytes()
            original_records = json.loads((directory / "results.json").read_text(encoding="utf-8"))
            project = directory / "projects/T103_schema_migration"
            original_status = (project / "learning-status.json").read_bytes()
            source = next(project.glob("learn-*"))
            original_source = run.manifest(source)
            modes.clear()
            run.campaign(
                config, directory, "offline-never-sent", resume=True,
                backend=OfflineBackend(), retain_learning_input_limit=True,
            )
            self.assertEqual(modes, [("T103_schema_migration", group) for group in ("A", "B", "C")])
            self.assertEqual(original_config, (directory / "preregistered.json").read_bytes())
            self.assertEqual(original_source, run.manifest(source))
            rows = json.loads((directory / "results.json").read_text(encoding="utf-8"))
            self.assertEqual(rows[:3], original_records)
            self.assertEqual(len(rows), 6)
            archived_status = list(project.glob("learning-status-before-resume-*.json"))
            self.assertEqual(len(archived_status), 1)
            self.assertEqual(original_status, archived_status[0].read_bytes())
            resume_files = list(directory.glob("resume-*.json"))
            self.assertEqual(len(resume_files), 1)
            amendment = json.loads(resume_files[0].read_text(encoding="utf-8"))
            self.assertEqual(amendment["protocolAmendment"]["kind"], "retain-local-learning-input-limit")
            self.assertTrue(Path(amendment["adapterArchive"]).is_file())
            self.assertTrue((project / "learning-failure.json").is_file())
            config_path = directory / "preregistered.json"
            plan = Path(temp) / "plan.json"
            run.save(plan, {
                "protocol": "same-task-10-v1", "taskCount": 2,
                "batches": {"sandbox": {
                    "configuration": str(config_path),
                    "configurationSha256": run.digest(config_path),
                    "runDir": str(directory), "evaluationRuns": 6,
                }},
            })
            report = report_same_task.collect(plan)
            self.assertTrue(report["resumes"][0]["adapterVerification"]["passed"])
            self.assertEqual(report["learning"][1]["status"]["baselineLearningFailure"]["kind"], "source_input_limit")
            self.assertIn("中途协议补充", report_same_task.markdown(report))

    def test_partial_report_keeps_all_planned_rows_and_learning_costs(self):
        configs = prepare_same_task.configurations(IMAGE)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            batches = {}
            for name, config in configs.items():
                path = root / f"{name}.json"
                run.save(path, config)
                batches[name] = {
                    "configuration": str(path), "configurationSha256": run.digest(path),
                    "runDir": str(root / name), "evaluationRuns": len(config["cases"]) * 3,
                }
            run.save(root / "plan.json", {"protocol": "same-task-10-v1", "taskCount": 10, "batches": batches})
            run.save(root / "http/cost-ledger.json", {"requests": {
                "source/main-1": {"phase": "learning_source_execution", "estimatedUsd": 0.01, "usage": {"input": 100}},
                "source/learning-1": {"phase": "learning_and_comparison", "estimatedUsd": 0.02, "usage": {"output": 200}},
            }})
            data = report_same_task.collect(root / "plan.json")
            self.assertEqual(len(data["rows"]), 30)
            self.assertEqual(len(data["learning"]), 10)
            self.assertAlmostEqual(data["totalUsage"]["estimatedUsd"], 0.03)
            self.assertAlmostEqual(data["groups"]["B"]["deploymentEstimateUsd"], 0.01)
            self.assertAlmostEqual(data["groups"]["C"]["deploymentEstimateUsd"], 0.03)
            self.assertTrue(all(group["meanScore"] is None and group["passRate"] is None for group in data["groups"].values()))
            self.assertIsNone(data["passAll3"])
            self.assertIsNone(data["audits"]["http"]["passed"])


if __name__ == "__main__":
    unittest.main()
