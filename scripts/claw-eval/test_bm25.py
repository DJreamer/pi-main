"""Offline BM25 protocol/hash/report tests; no Agent, service, Docker or provider execution."""

from functools import partial
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import prepare_bm25
import report_bm25
import report_hybrid
import run
from variant_bm25 import create_variant, FILES


def configurations(stage="pilot"):
    return prepare_bm25.configurations(prepare_bm25.DEFAULT_IMAGE, stage=stage,
        usd_per_cny=.15, conversion_basis="Offline fixture only; not a market FX quote.")


class Bm25Protocol(unittest.TestCase):
    def test_new_plans_pin_bm25_and_keep_task_model_and_cost_limits(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_bm25.run.verify_versions", return_value={}):
            for stage, learning, formal, cap in (("pilot", 1, 3, .2), ("ten", 10, 30, 1.5)):
                output = Path(temp) / f"bm25-{stage}"
                plan = prepare_bm25.prepare(output, stage=stage, usd_per_cny=.15, conversion_basis="Offline fixture only.")
                self.assertEqual((plan["learningRuns"], plan["evaluationRuns"], plan["estimatedUsdCap"]), (learning, formal, cap))
                self.assertFalse(plan["executionStarted"])
                self.assertEqual(plan["coreVariant"]["id"], "hermes-skill-memory-v2-bm25")
                self.assertEqual(plan["retrieval"]["lexical"], {"algorithm": "bm25", "version": 1, "analyzer": "pi-terms-v2",
                    "fields": "summary-v1", "idf": "log1p", "k1": 1.2, "b": .75})
                self.assertEqual(plan["recallBudget"], {"memoryItems": 20, "catalogItems": 10,
                    "memoryChars": 6000, "catalogChars": 4000, "readChars": 24000})
                for batch in plan["batches"].values():
                    config = json.loads(Path(batch["configuration"]).read_text(encoding="utf-8"))
                    self.assertEqual(config["trials"], 1)
                    self.assertEqual(config["modelId"], "deepseek-flash")
                    self.assertEqual(config["retrieval"]["profile"]["model"], "qwen3-vl-embedding")
                    self.assertEqual(config["retrieval"]["rankConstant"], 60)
                    self.assertEqual(config["retrieval"]["rankWindow"], 50)
                    self.assertEqual(config["recallBudget"], plan["recallBudget"])
                    self.assertEqual(config["embeddingProbe"]["maxEstimatedUsd"], .001)
                with self.assertRaises(FileExistsError):
                    prepare_bm25.prepare(output, stage=stage, usd_per_cny=.15, conversion_basis="Offline fixture only.")

    def test_profile_boundary_rejects_unregistered_analyzers_and_invalid_parameters(self):
        for key, value in (("algorithm", "overlap"), ("analyzer", "pi-terms-v1"), ("fields", "full-skill"), ("idf", "negative"), ("version", 2),
            ("k1", -1), ("k1", float("inf")), ("k1", True), ("b", -0.1), ("b", 1.1)):
            config = configurations()["http"]
            config["retrieval"]["lexical"][key] = value
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                run.validate_hybrid_config(config)
        config = configurations()["http"]
        del config["retrieval"]["lexical"]
        with self.assertRaisesRegex(ValueError, "BM25"):
            run.validate_hybrid_config(config)

    def test_variant_pins_new_scoring_and_unchanged_v1_analyzer(self):
        config = configurations()["http"]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            # Project only the registered files onto the pinned Git base. Later V2 additions belong to other protocols.
            subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", str(run.ROOT), str(root)], check=True)
            patterns = [".gitignore", ".gitattributes", "/.pi/lib/evolution-v2/", *(f"/{path}" for path in FILES)]
            subprocess.run(["git", "sparse-checkout", "set", "--no-cone", "--stdin"], cwd=root,
                           input=("\n".join(patterns) + "\n").encode("utf-8"), check=True)
            subprocess.run(["git", "checkout", "--quiet", "--detach", config["piCommit"]], cwd=root, check=True)
            for relative in FILES:
                destination = root / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(run.ROOT / relative, destination)

            variant = config["coreVariant"] = create_variant(root)
            self.assertEqual(set(variant["files"]), set(FILES))
            analyzer = variant["files"][".pi/lib/evolution/fact-retriever.ts"]
            self.assertIsNotNone(analyzer["baseSha256"])
            self.assertEqual(analyzer["baseSha256"], analyzer["sha256"])
            scoring = ".pi/lib/evolution-v2/bm25.ts"
            # Both the source scan and Git's default cwd must use the fixture. The explicit upstream cwd stays intact.
            with patch.object(run, "ROOT", root), patch.object(run, "git", partial(run.git, cwd=root)):
                self.assertEqual(run.verify_versions(config)["coreVariant"], variant)
                with patch.dict(variant["files"][scoring], sha256="0" * 64):
                    with self.assertRaisesRegex(RuntimeError, "hashes changed"):
                        run.verify_versions(config)

                extra = ".pi/lib/evolution-v2/task-workflow.ts"
                self.assertNotIn(extra, variant["files"])
                (root / extra).write_bytes(b"// Unregistered module\n")
                with self.assertRaisesRegex(RuntimeError, "hashes changed"):
                    run.verify_versions(config)
                (root / extra).unlink()

                with (root / scoring).open("ab") as source:
                    source.write(b"\n// Changed after registration\n")
                with self.assertRaisesRegex(RuntimeError, "hashes changed"):
                    run.verify_versions(config)

    def test_recall_policy_rejects_changed_or_missing_item_and_character_limits(self):
        for field, value in (("memoryItems", 21), ("catalogItems", 11), ("memoryChars", 6001), ("catalogChars", 4001), ("readChars", 24001)):
            config = configurations()["http"]
            config["recallBudget"][field] = value
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "recall"):
                run.validate_hybrid_config(config)
        config = configurations()["http"]
        del config["recallBudget"]["memoryItems"]
        with self.assertRaisesRegex(ValueError, "recall"):
            run.validate_hybrid_config(config)

    def test_report_checks_actual_policy_item_limits_and_utf16_character_budget(self):
        config = configurations()["http"]
        budget = config["recallBudget"]
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            recall = {"budget": budget, "selectedMemoryIds": ["memory"], "catalogIds": ["skill"],
                "memoryContent": "memory text", "catalogContent": "skill description", "skipped": []}
            native = {"recallBudget": budget, "entries": [{"type": "custom", "customType": "evolution-v2-retrieval", "data": recall}]}
            data = {"plan": {"retrieval": config["retrieval"], "recallBudget": budget},
                "rows": [{"runDir": str(directory), "rankings": []}]}
            def collect():
                run.save(directory / "pi-result.json", native)
                with patch("report_bm25.collect_registered", return_value=data):
                    return report_bm25.collect(directory / "plan.json")
            self.assertEqual(collect()["rows"][0]["recalls"], [recall])
            for field, limit in (("selectedMemoryIds", 20), ("catalogIds", 10)):
                original = recall[field]
                recall[field] = ["overflow"] * (limit + 1)
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, "item limits"):
                    collect()
                recall[field] = original
            for field, limit in (("memoryContent", 6000), ("catalogContent", 4000)):
                original = recall[field]
                # Supplementary Unicode characters occupy two UTF-16 code units, as in JavaScript .length.
                recall[field] = "\U00020000" * (limit // 2 + 1)
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, "character budget"):
                    collect()
                recall[field] = original
            native["recallBudget"] = {**budget, "memoryItems": 21}
            with self.assertRaisesRegex(ValueError, "Native Pi"):
                collect()

    def test_bm25_entry_does_not_make_vector_queries_free_or_allow_unknown_usage(self):
        config = configurations()["http"]
        with tempfile.TemporaryDirectory() as temp:
            ledger = run.Ledger(config, Path(temp) / "ledger.json")
            self.assertTrue(ledger.reserve_embedding("source/query", "embedding_query", 100, config["retrieval"]["pricing"]))
            ledger.finish_embedding("source/query", None, "unknown")
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.reserve("C/main", "evaluation_execution", 100, 100)
            self.assertGreater(ledger.total_upper(), 0)

    def test_report_is_separate_and_keeps_missing_rows_and_scores(self):
        with tempfile.TemporaryDirectory() as temp, patch("prepare_bm25.run.verify_versions", return_value={}):
            output = Path(temp) / "bm25-unstarted"
            plan = prepare_bm25.prepare(output, usd_per_cny=.15, conversion_basis="Offline fixture only.")
            data = report_bm25.collect(output / "plan.json")
            self.assertEqual(len(data["rows"]), 3)
            self.assertTrue(all(row["score"] is None for row in data["rows"]))
            self.assertIsNone(data["passAt3"])
            self.assertIsNone(data["passAll3"])
            self.assertFalse(data["evidenceComplete"])
            self.assertIn("TF、DF、IDF", report_bm25.markdown(data))
            self.assertIn("pi-terms-v2", report_bm25.markdown(data))
            self.assertIn("单字、纯数字", report_bm25.markdown(data))
            self.assertIn("前 20 条 memory/前 10 个 skill", report_bm25.markdown(data))
            with self.assertRaises(ValueError):
                report_hybrid.collect(output / "plan.json")
            # Redirect only this fixture, preserving one supplied official score and the two missing groups.
            directory = output / "offline-run"
            plan["batches"]["http"]["runDir"] = str(directory)
            run.save(output / "plan.json", plan)
            run.save(directory / "results.json", [{"taskId": "T010_contact_lookup", "group": "A", "trial": 1,
                "status": "scored", "score": .73, "passed": True, "failure": None, "runDir": None}])
            partial = report_bm25.collect(output / "plan.json")
            self.assertEqual([row["score"] for row in partial["rows"]], [.73, None, None])


if __name__ == "__main__":
    unittest.main()
