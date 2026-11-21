"""Offline hybrid protocol tests; no Agent, credential, network, service or Docker calls."""

import io
import json
from pathlib import Path
import queue
import tempfile
import unittest
from unittest.mock import patch

import prepare_hybrid
import probe_hybrid
import report_hybrid
import run
from claw_eval.models.task import TaskDefinition
from variant_hybrid import create_variant, FILES
import variant_hybrid


def configurations(stage="pilot"):
    return prepare_hybrid.configurations(prepare_hybrid.DEFAULT_IMAGE, stage=stage,
        usd_per_cny=0.15, conversion_basis="Offline fixture only; not a market FX quote.")


class FakeProcess:
    events = [{"type": "result", "mode": "learn"}]
    def __init__(self, *args, **kwargs):
        self.stdin = io.StringIO()
        self.stdout = io.StringIO("".join(json.dumps(event) + "\n" for event in self.events))
        self.returncode = 0
    def wait(self, timeout): return 0
    def poll(self): return 0


class Dispatcher:
    def close(self): pass


class HybridProtocol(unittest.TestCase):
    def test_pilot_ten_limits_and_empty_library_are_preregistered(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_hybrid.run.verify_versions", return_value={}):
            root = Path(temp)
            for stage, tasks, formal, cap in (("pilot", 1, 3, .2), ("ten", 10, 30, 1.5)):
                plan = prepare_hybrid.prepare(root / stage, stage=stage,
                    usd_per_cny=.15, conversion_basis="Offline fixture only.")
                self.assertEqual((plan["learningRuns"], plan["evaluationRuns"], plan["estimatedUsdCap"]), (tasks, formal, cap))
                self.assertFalse(plan["executionStarted"])
                self.assertIn("credentials", plan["preparedWithout"])
                for batch in plan["batches"].values():
                    config = json.loads(Path(batch["configuration"]).read_text(encoding="utf-8"))
                    self.assertEqual(config["trials"], 1)
                    self.assertEqual(config["retrieval"]["profile"]["dimension"], 1024)
                    self.assertEqual(config["retrieval"]["profile"]["chunkBytes"], 8000)
                    self.assertEqual(config["retrieval"]["lexical"], {
                        "algorithm": "bm25", "version": 1, "analyzer": "pi-terms-v2",
                        "fields": "summary-v1", "idf": "log1p", "k1": 1.2, "b": 0.75,
                    })
                    self.assertEqual(config["retrieval"]["rankConstant"], 60)
                    self.assertEqual(config["backgroundReview"]["timeoutSeconds"], 300)
                self.assertEqual(plan["taskCount"], tasks)
                self.assertIn("hybrid", plan["protocol"])
            with self.assertRaises(FileExistsError):
                prepare_hybrid.prepare(root / "pilot", usd_per_cny=.15, conversion_basis="Offline fixture only.")

    def test_positive_allowlist_keeps_hidden_inputs_out_of_hybrid_envelope(self):
        config = configurations()["http"]
        task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks/T010_contact_lookup/task.yaml")
        task.reference_solution = "HIDDEN_REFERENCE"
        task.judge_rubric = "HIDDEN_RUBRIC"
        envelope = run.public_envelope(task, config, Path("project"), Path("run"), "learn", None)
        self.assertEqual(envelope["retrieval"], config["retrieval"])
        self.assertNotIn("HIDDEN_", json.dumps(envelope))
        self.assertNotIn("rubric", envelope)
        self.assertNotIn("pricing", envelope)
        self.assertNotIn("apiKey", envelope)

    def test_one_cloud_probe_is_included_once_in_the_original_campaign_cap(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_hybrid.run.verify_versions", return_value={}):
            output = Path(temp) / "probe-plan"
            plan = prepare_hybrid.prepare(output, usd_per_cny=.15, conversion_basis="Offline fixture only.")
            config = json.loads(Path(plan["batches"]["http"]["configuration"]).read_text(encoding="utf-8"))
            def fake_probe(envelope, ledger, directory, task, **kwargs):
                self.assertEqual(kwargs["bridge"].name, "embedding-probe.ts")
                self.assertEqual(ledger.config["maxCampaignEstimatedUsd"], .001)
                self.assertTrue(ledger.reserve_embedding("probe/request", "embedding_query", 25, config["retrieval"]["pricing"]))
                ledger.finish_embedding("probe/request", {"inputTokens": 7, "imageTokens": 0, "totalTokens": 7}, "reported")
                return {"passed": True, "dimension": 1024}, [], None
            with patch.dict("os.environ", {"DASHSCOPE_API_KEY": "offline-never-sent"}), patch("probe_hybrid.run.run_bridge", side_effect=fake_probe):
                probe_hybrid.probe(config)
            records = run.verified_embedding_probe(config)
            self.assertEqual(len(records), 1)
            self.assertEqual(config["maxCampaignEstimatedUsd"], .20)
            ledger = run.Ledger(config, output / "test-ledger.json")
            ledger.records.update(records)
            first = ledger.total_upper()
            ledger.records.update(run.verified_embedding_probe(config))
            self.assertEqual(ledger.total_upper(), first)
            report = report_hybrid.collect(output / "plan.json")
            self.assertAlmostEqual(report["totalUsage"]["estimatedUsd"], first)
            self.assertEqual(report["stages"]["embedding_query"]["requests"], 1)
            self.assertEqual(report["groups"]["C"]["deploymentEstimateUsd"], first)

    def test_new_variant_registers_all_sources_without_relaxing_old_ids(self):
        config = configurations()["http"]
        config["coreVariant"] = create_variant(run.ROOT)
        self.assertEqual(set(config["coreVariant"]["files"]), set(FILES))
        # BM25 adds a separately registered module; the historical overlap protocol must reject this checkout.
        with self.assertRaisesRegex(RuntimeError, "hashes changed"):
            run.verify_versions(config)
        real_invoke = variant_hybrid.invoke
        def overlap_layout(root, *args):
            if args[:3] == ("diff", "--name-only", "HEAD"):
                return "\n".join(p for p, proof in config["coreVariant"]["files"].items()
                    if proof["baseSha256"] != proof["sha256"]).encode()
            if args[0] == "ls-files":
                return b""
            return real_invoke(root, *args)
        # Exercise historical file-set/hash checks against a controlled layout, without loosening production rules.
        with patch("variant_hybrid.invoke", side_effect=overlap_layout):
            self.assertEqual(run.verify_versions(config)["coreVariant"], config["coreVariant"])
            config["coreVariant"]["files"][".pi/lib/evolution-v2/embedding-client.ts"]["sha256"] = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "hashes changed"):
                run.verify_versions(config)

    def test_embedding_spends_the_same_usd_budget_and_preserves_original_cny(self):
        config = configurations()["http"]
        with tempfile.TemporaryDirectory() as temp:
            ledger = run.Ledger(config, Path(temp) / "ledger.json")
            price = config["retrieval"]["pricing"]
            self.assertTrue(ledger.reserve_embedding("learn/q1", "embedding_index", 1000, price))
            ledger.finish_embedding("learn/q1", {"inputTokens": 7, "imageTokens": 0, "totalTokens": 7}, "reported")
            # A bad vector does not erase its known token usage.
            self.assertGreater(ledger.records["learn/q1"]["estimatedCny"], 0)
            self.assertAlmostEqual(ledger.records["learn/q1"]["estimatedUsd"], 7 * .7 * .15 / 1e6)
            config["maxCampaignEstimatedUsd"] = ledger.total_upper()
            self.assertFalse(ledger.reserve("A/main", "evaluation_execution", 100, 100))
            with self.assertRaisesRegex(ValueError, "reused"):
                ledger.reserve_embedding("learn/q1", "embedding_index", 1000, price)
            with self.assertRaisesRegex(ValueError, "repeated"):
                ledger.finish_embedding("learn/q1", {"inputTokens": 7, "imageTokens": 0, "totalTokens": 7}, "reported")
            total = report_hybrid.usage_total(list(ledger.records.values()))
            self.assertEqual(total["input"], 7)
            self.assertAlmostEqual(total["estimatedCny"], 7 * .7 / 1e6)

    def test_unknown_billing_blocks_all_later_paid_requests_and_is_not_free(self):
        config = configurations()["http"]
        with tempfile.TemporaryDirectory() as temp:
            ledger = run.Ledger(config, Path(temp) / "ledger.json")
            ledger.reserve_embedding("learn/q1", "embedding_query", 100, config["retrieval"]["pricing"])
            ledger.finish_embedding("learn/q1", None, "unknown")
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.reserve("A/main", "evaluation_execution", 10, 10)
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.reserve_embedding("learn/q2", "embedding_query", 100, config["retrieval"]["pricing"])
            summary = report_hybrid.usage_total(list(ledger.records.values()))
            self.assertIsNone(summary["estimatedUsd"])
            self.assertIsNone(summary["estimatedCny"])
            self.assertGreater(summary["upperAccountingUsd"], 0)

    def test_missing_conversion_or_credentials_stops_before_backend_execution(self):
        config = configurations()["http"]
        with patch.dict("os.environ", {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "credential"):
                run.validate_hybrid_config(config, require_credentials=True)
        config["retrieval"]["pricing"]["usdPerCny"] = None
        with self.assertRaises(ValueError):
            run.validate_hybrid_config(config)
        backend = run.HttpBackend()
        with patch.object(backend, "execute") as execute:
            with self.assertRaises(ValueError):
                run.campaign(config, Path("unused"), "never-sent", backend=backend)
            execute.assert_not_called()

    def test_separate_index_deadline_never_extends_formal_main_budget(self):
        observed = []
        class ObservedQueue(queue.Queue):
            def get(self, block=True, timeout=None):
                observed.append(timeout)
                return super().get(block=block, timeout=timeout)
        with tempfile.TemporaryDirectory() as temp:
            for mode, expected in (("learn", 676), ("C", 76), ("A", 76)):
                observed.clear()
                directory = Path(temp) / mode
                directory.mkdir()
                envelope = {"engine": "hermes-v2", "timeoutMs": 1000, "mode": mode,
                    "retrieval": configurations()["http"]["retrieval"]}
                with patch("run.subprocess.Popen", FakeProcess), patch("run.time.monotonic", return_value=10), patch("run.queue.Queue", ObservedQueue):
                    _, _, failure = run.run_bridge(envelope, None, directory, None, dispatcher=Dispatcher())
                self.assertIsNone(failure)
                self.assertEqual(observed[0], expected)

    def test_frozen_and_empty_modes_cannot_request_index_writes(self):
        request = {"type": "embedding_budget_request", "id": "attempt", "reservation": {
            "attemptId": "attempt", "phase": "embedding_index", "inputBytes": 1,
            "pricing": configurations()["http"]["retrieval"]["pricing"]}}
        with tempfile.TemporaryDirectory() as temp:
            for mode in ("A", "B", "C"):
                directory = Path(temp) / mode
                directory.mkdir()
                ledger = run.Ledger(configurations()["http"], directory / "ledger.json")
                with patch.object(FakeProcess, "events", [request]), patch("run.subprocess.Popen", FakeProcess):
                    _, _, failure = run.run_bridge({"engine": "hermes-v2", "timeoutMs": 1000, "mode": mode},
                        ledger, directory, None, dispatcher=Dispatcher())
                self.assertIn("cannot build indexes", failure)
                self.assertFalse(ledger.records)

    def test_report_keeps_all_planned_rows_and_unknown_costs(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_hybrid.run.verify_versions", return_value={}):
            output = Path(temp) / "unstarted"
            plan = prepare_hybrid.prepare(output, usd_per_cny=.15, conversion_basis="Offline fixture only.")
            data = report_hybrid.collect(output / "plan.json")
            self.assertEqual(len(data["rows"]), 3)
            self.assertTrue(all(row["score"] is None and row["status"] == "not_started" for row in data["rows"]))
            self.assertTrue(all(group["meanScore"] is None for group in data["groups"].values()))
            self.assertIsNone(data["passAt3"])
            self.assertFalse(data["evidenceComplete"])
            self.assertEqual(set(data["stages"]), set(report_hybrid.PHASES))
            self.assertIn("缺分不填零", report_hybrid.markdown(data))
            config = json.loads(Path(plan["batches"]["http"]["configuration"]).read_text(encoding="utf-8"))
            ledger = run.Ledger(config, Path(plan["batches"]["http"]["runDir"]) / "cost-ledger.json")
            # Redirect only this fixture's run directory; no real campaign is started.
            local = output / "offline-run"
            plan["batches"]["http"]["runDir"] = str(local)
            run.save(output / "plan.json", plan)
            ledger.path = local / "cost-ledger.json"
            ledger.reserve_embedding("learn/q1", "embedding_query", 100, config["retrieval"]["pricing"])
            ledger.finish_embedding("learn/q1", None, "unknown")
            data = report_hybrid.collect(output / "plan.json")
            self.assertIsNone(data["totalUsage"]["estimatedUsd"])
            self.assertFalse(data["audits"]["http"]["passed"])


if __name__ == "__main__":
    unittest.main()
