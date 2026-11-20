"""Offline checks for complete Windows snapshots, the public envelope and retained single-trial scores."""

from pathlib import Path
from tempfile import TemporaryDirectory, gettempdir
import unittest
import zipfile

import freeze_files
import run
from audit import verify_tool_execution


class ReviewedFreezeTests(unittest.TestCase):
    def test_deep_revision_index_and_native_source_are_archived_byte_for_byte(self):
        parent = Path(gettempdir())
        # Give tempfile the extended path for cleanup, but exercise the freezer with an ordinary caller path.
        with TemporaryDirectory(dir=freeze_files.native_path(parent)) as temporary:
            workspace = parent / Path(temporary).name
            root = workspace / "library"
            revision = root.joinpath(*(["a" * 52] * 5))
            self.assertGreater(len(str(revision / "SKILL.md")), 260)
            expected = {}
            for name in ("SKILL.md", "references/check.md", "index/manifest.json", "sessions/native.jsonl"):
                path = freeze_files.native_path(revision / name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(name.encode())
                expected[(revision / name).relative_to(root).as_posix()] = run.digest(path)
            self.assertEqual(run.manifest(root), expected)
            archive = workspace / "memory.zip"
            run.write_snapshot(root, archive)
            freeze_files.verify_archive(archive, expected)
            with zipfile.ZipFile(archive, "a") as saved:
                saved.writestr("unexpected", b"extra")
            with self.assertRaisesRegex(ValueError, "membership"):
                freeze_files.verify_archive(archive, expected)
        self.assertFalse(Path(temporary).exists())

    def test_single_attempt_has_no_three_trial_metrics(self):
        self.assertIsNone(run.metrics([0.9], 1)["passAt3"])

    def test_invalid_choice_is_an_agent_decision_failure(self):
        self.assertEqual(run.stopped_run_status({"agentDecisionErrors": ["malformed choice"]}), "agent_decision_failure")

    def test_success_without_usage_keeps_the_reservation(self):
        with TemporaryDirectory() as temporary:
            config = {"experimentProtocol": run.variant_reviewed.PROTOCOL, "maxCampaignEstimatedUsd": 1, "priceBasis": "offline",
                      "priceUsdPerMillion": {"input": 0.3, "output": 1.2, "cacheRead": 0.006}}
            ledger = run.Ledger(config, Path(temporary) / "ledger.json")
            self.assertTrue(ledger.reserve("selection-1", "evaluation_execution", 200, 64))
            ledger.finish("selection-1", dict.fromkeys(("input", "output", "cacheRead", "cacheWrite"), 0), True)
            self.assertIsNone(ledger.records["selection-1"]["estimatedUsd"])
            with self.assertRaises(RuntimeError):
                ledger.require_settled()

    def test_blocked_repeat_has_native_error_and_no_second_dispatch(self):
        call = {"id": "dup", "name": "order", "type": "toolCall", "arguments": {"quantity": 3}}
        block = {"id": "dup", "tool": "order", "arguments": call["arguments"], "reason": "Already completed"}
        native = {"responses": [{"stopReason": "toolUse", "content": [call]}],
                  "entries": [{"type": "message", "message": {"role": "toolResult", "toolCallId": "dup",
                               "toolName": "order", "isError": True,
                               "content": [{"type": "text", "text": block["reason"]}]}}]}
        self.assertEqual(verify_tool_execution(native, [], blocked={"dup": block})[0]["id"], "dup")
        with self.assertRaises(AssertionError):
            verify_tool_execution(native, [])
