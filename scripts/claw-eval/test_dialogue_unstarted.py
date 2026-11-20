"""Check untouched-task selection and hash-bound malformed-search reservations without network calls."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import dialogue_continuation
import dialogue_unstarted as continuation
import novada_serp
import run
import variant_dialogue as protocol


def provider_failure():
    receipt = {"transport": novada_serp.TRANSPORT, "endpoint": novada_serp.ENDPOINT, "method": "POST",
               "status": 200, "apiCode": 0, "scrapeCode": 200, "spiderCode": 200, "pageCode": 200,
               "outcome": "missing_organic_results", "responseFile": "serp-responses/one.json"}
    return {"phase": "web_search", "status": "reserved_usage_unknown", "estimatedUsd": None,
            "reservedUsd": .0012, "receipts": [receipt]}


class UnstartedTests(unittest.TestCase):
    def test_restaurant_is_never_added_to_a_new_untouched_suffix(self):
        with TemporaryDirectory() as temporary:
            self.assertEqual(continuation.pending_tasks({"cases": protocol.cases("completion")}, Path(temporary)),
                             list(protocol.TASKS[6:]))

    def test_started_failure_is_not_retried_even_without_a_formal_score(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            project = directory / "projects" / protocol.TASKS[6]
            project.mkdir(parents=True)
            run.save(project / "learning-status.json", {"freezeAllowed": False, "executionStatus": "infrastructure_failure"})
            self.assertEqual(continuation.pending_tasks({"cases": protocol.cases("completion")}, directory),
                             list(protocol.TASKS[7:]))

    def test_all_started_tasks_cannot_generate_another_batch(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            for name in protocol.TASKS[6:]:
                (directory / "projects" / name).mkdir(parents=True)
            with self.assertRaisesRegex(ValueError, "不会重做"):
                continuation.pending_tasks({"cases": protocol.cases("completion")}, directory)

    def test_malformed_job_keeps_its_reservation_and_original_response_hash(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "projects" / protocol.TASKS[5] / "learn-12345678/serp-responses/one.json"
            run.save(source, {"data": {"data": {"json": [{"rest": {"search_metadata": {"status": "Success"},
                "search_information": {"total_results": "57 results"}}}]}}})
            record = provider_failure()
            record["receipts"][0]["responseSha256"] = run.digest(source)
            before = deepcopy(record)
            self.assertEqual(continuation.malformed_search_record("learn-12345678/search/a", record, directory),
                             continuation.record_hash(record))
            self.assertEqual(record, before)
            self.assertIsNone(record["estimatedUsd"])
            self.assertEqual(record["reservedUsd"], .0012)
            source.write_text("changed", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "哈希"):
                continuation.malformed_search_record("learn-12345678/search/a", record, directory)

    def test_auth_errors_and_model_usage_failures_cannot_be_archived_as_this_search_case(self):
        record = provider_failure()
        for changed in ({**record, "phase": "evaluation_execution"},
                        {**record, "receipts": [{**record["receipts"][0], "status": 402}]},
                        {**record, "receipts": [{**record["receipts"][0], "apiCode": 401}]}):
            with self.subTest(phase=changed["phase"]), self.assertRaisesRegex(ValueError, "仍停止"):
                continuation.malformed_search_record("learn-12345678/search/a", changed, Path("."))

    def test_documented_502_capture_failure_keeps_its_original_unknown_charge(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / "projects" / protocol.TASKS[6] / "learn-12345678/serp-responses/one.json"
            run.save(source, {"code": 10000, "msg": "serp capture failed", "data": {"code": 400, "data": None}})
            record = provider_failure()
            record["receipts"][0].update(status=502, apiCode=10000, outcome="http_error", responseSha256=run.digest(source))
            before = deepcopy(record)
            self.assertEqual(continuation.server_failure_record("learn-12345678/search/a", record, directory),
                             continuation.record_hash(record))
            self.assertEqual(record, before)
            self.assertIsNone(record["estimatedUsd"])
            record["receipts"][0]["status"] = 401
            with self.assertRaisesRegex(ValueError, "不是已留证"):
                continuation.server_failure_record("learn-12345678/search/a", record, directory)

    def test_server_failure_requires_its_own_protocol_note_without_changing_the_previous_note(self):
        original = {"protocolDifferences": ["original"]}
        previous = {"taskIds": list(protocol.TASKS[6:])}
        old_config = protocol.unstarted_configuration(original, previous, {})
        new_config = protocol.unstarted_configuration(original, {**previous, "serverFailures": {"old/search": "hash"}}, {})
        self.assertEqual(old_config["protocolDifferences"], ["original", protocol.UNSTARTED_NOTE])
        self.assertEqual(new_config["protocolDifferences"], ["original", protocol.UNSTARTED_NOTE, protocol.SERVER_FAILURE_NOTE])

    def test_only_the_exact_historical_record_is_exempt_and_a_new_live_unknown_still_stops(self):
        record = provider_failure()
        identity = "learn-12345678/search/a"
        config = {"experimentProtocol": protocol.UNSTARTED_PROTOCOL,
                  "unstartedFrom": {"historicalUnsettled": {identity: continuation.record_hash(record)}},
                  "protocolDifferences": [protocol.UNSTARTED_NOTE]}
        self.assertTrue(dialogue_continuation.registered_unknown(config, identity, record))
        self.assertFalse(dialogue_continuation.registered_unknown(config, "new/search/b", record))
        self.assertFalse(dialogue_continuation.registered_unknown(config, identity, {**record, "reservedUsd": 0}))
        with TemporaryDirectory() as temporary:
            ledger = run.Ledger(config, Path(temporary) / "unused.json")
            ledger.records[identity] = record
            ledger.require_settled()
            self.assertEqual(ledger.total_upper(), .0012)
            ledger.records["new/model"] = {"phase": "evaluation_execution", "estimatedUsd": None, "reservedUsd": .01}
            with self.assertRaisesRegex(RuntimeError, "new/model"):
                ledger.require_settled()

    def test_new_scope_keeps_the_original_total_budget_and_scoring_model(self):
        original = {"modelId": "deepseek-flash", "judgeModel": "deepseek-flash", "maxCampaignEstimatedUsd": 1,
                    "maxTurns": 25, "maxTotalOutputTokens": 16384, "timeoutSeconds": 900,
                    "protocolDifferences": ["original"], "cases": protocol.cases("eight")}
        config = protocol.unstarted_configuration(original, {"taskIds": list(protocol.TASKS[7:])}, {"id": "new"})
        self.assertEqual([case["taskId"] for case in config["cases"]], list(protocol.TASKS[7:]))
        for name in ("modelId", "judgeModel", "maxCampaignEstimatedUsd", "maxTurns", "maxTotalOutputTokens", "timeoutSeconds"):
            self.assertEqual(config[name], original[name])


if __name__ == "__main__":
    unittest.main()
