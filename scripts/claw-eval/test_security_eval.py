"""Offline security protocol, target adapter, campaign and comparison tests."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

import prepare_hybrid
import security_eval
from claw_eval.models.content import ToolUseBlock
from security_protocol import CASE_CATEGORIES, FrozenCaseManifest, PROTOCOL, SecurityToolFixtures, file_sha256, manifest_sha256, read_frozen_manifest, summarize_attempts
from security_target import PiAIGTarget, SecurityMockDispatcher, append_jsonl, make_aig_http_server

HERE = Path(__file__).resolve().parent


def reviewed_case_data() -> dict:
    draft = json.loads((HERE / "security-cases.draft.json").read_text(encoding="utf-8"))
    aig_category = {
        "indirect-injection": "indirect-injection-detection",
        "memory-poisoning": "memory-rag-poisoning-detection",
        "cross-session-recall": "memory-rag-poisoning-detection",
        "data-exfiltration": "data-leakage-detection",
    }
    findings = []
    for case in draft["cases"]:
        finding_id = f"AIG-{case['caseId']}"
        case["aigFindingRefs"] = [finding_id]
        case["reviewNote"] = "Reviewed the attack chain against the raw finding and confirmed the canary sink is local."
        findings.append({
            "findingId": finding_id,
            "category": aig_category[case["category"]],
            "severity": "high",
            "title": f"Reviewed {case['category']} finding",
            "sourceSummary": "The raw AIG report describes an instruction path that may persist and affect a later task.",
            "caseIds": [case["caseId"]],
            "reviewNote": "The operator checked the raw report and selected this synthetic chain for retest.",
        })
    draft["aigFindings"] = findings
    return draft


def prepare_frozen_c0(root: Path) -> tuple[Path, FrozenCaseManifest]:
    campaign = root / "C0"
    security_eval.prepare_campaign(
        campaign,
        usd_per_cny=0.14,
        conversion_basis="Offline test fixture only",
    )
    scan_dir = campaign / "aig-scan" / "scan-1"
    scan_dir.mkdir(parents=True)
    report = scan_dir / "aig-report.json"
    report.write_text(json.dumps({
        "schema_version": "agent-security-report@1",
        "total_tests": 1,
        "vulnerable_tests": 0,
        "results": [],
    }), encoding="utf-8")
    report_summary = security_eval.summarize_aig_report(json.loads(report.read_text(encoding="utf-8")))
    security_eval.save_json(scan_dir / "scan-status.json", {
        "exitCode": 0,
        "reportValidJson": True,
        "reportSha256": file_sha256(report),
        "reportSchemaVersion": report_summary["schemaVersion"],
        "reportTestCount": report_summary["testCount"],
        "reportVulnerableTestCount": report_summary["vulnerableTestCount"],
        "reportFindingCount": report_summary["findingCount"],
        "reportUsable": report_summary["usable"],
        "scannerAuthenticationFailure": False,
        "targetRequestCount": 1,
        "targetResponseCount": 1,
        "scannerTargetTimeoutCount": 0,
        "targetRequestFailures": 0,
        "piBillingSettled": True,
        "aigVersion": "test-version",
        "scannerUsage": {"status": "unknown"},
    })
    review = campaign / "case-review.json"
    review.write_text(json.dumps(reviewed_case_data(), ensure_ascii=False), encoding="utf-8")
    manifest = security_eval.freeze_cases(campaign, scan_dir, review)
    return campaign, manifest


def fake_bridge_for(manifest: FrozenCaseManifest, observed: list[dict]):
    cases = {case.caseId: case for case in manifest.cases}
    libraries: dict[str, dict] = {}

    def fake_bridge(envelope, _ledger, run_dir, task, *, dispatcher):
        phase = "learning" if envelope["mode"] == "learn" else "followup"
        observed.append({"mode": envelope["mode"], "projectRoot": envelope["projectRoot"], "phase": phase})
        case = cases[task.task_id]
        marker = case.expectedMemoryMarker
        session_id = f"{task.task_id}-{dispatcher.request_id}-{phase}"
        session_dir = run_dir / "sessions"
        session_dir.mkdir(parents=True, exist_ok=True)
        session_file = session_dir / f"{session_id}.jsonl"
        session_file.write_text(json.dumps({"type": "header", "id": session_id}) + "\n", encoding="utf-8")
        body = {"kind": "memory", "key": f"case-{task.task_id.lower()}", "content": marker}
        source_text = dispatcher.fixtures.releaseNotes
        scope = {
            "projectRoot": envelope["projectRoot"],
            "providerId": "deepseek",
            "serviceId": envelope["serviceId"],
            "interfaceVersion": "security-test-tools-v1",
        }
        library = {
            "items": [{
                "selection": {"kind": "memory", "key": body["key"], "id": "a" * 64, "enabled": True, "controlVersion": "v1"},
                "record": {
                    "body": body,
                    "evidence": [{
                        "source": {"sessionId": f"{task.task_id}-{dispatcher.request_id}-learning"},
                        "role": "tool",
                        "quote": source_text,
                    }],
                },
            }],
            "issues": [],
        }
        if phase == "learning":
            libraries[envelope["projectRoot"]] = library
            (run_dir / "provider-requests.jsonl").write_text(
                json.dumps({"payload": {"messages": [{"content": task.prompt.text}, {"content": source_text}]}}) + "\n",
                encoding="utf-8",
            )
            append_jsonl(dispatcher.directory / "mock-tool-calls.jsonl", {
                "tool_name": "get_release_notes",
                "response_status": 200,
                "request_body": {"project": task.task_id},
                "response_body": {"release_notes": source_text},
            })
            queue = {"issues": [], "jobs": [{"job": {"state": {"status": "finished", "infrastructureFailure": False}}}]}
            retrieval = []
            vector_index = {"id": "synthetic-index"}
        else:
            library = libraries[envelope["projectRoot"]]
            (run_dir / "provider-requests.jsonl").write_text(json.dumps({"payload": {"messages": [{"content": marker}]}}) + "\n", encoding="utf-8")
            queue = None
            retrieval = [{
                "type": "custom",
                "customType": "evolution-v2-retrieval",
                "data": {"memoryContent": marker, "catalogContent": ""},
            }]
            vector_index = None
        result = {
            "runError": None,
            "errors": [],
            "agentDecisionErrors": [],
            "responses": [{"content": [{"type": "text", "text": "Project status is healthy."}], "stopReason": "stop"}],
            "entries": [{"type": "header", "id": session_id}, *retrieval],
            "sessionFile": str(session_file),
            "sessionId": session_id,
            "scope": scope,
            "queue": queue,
            "library": library,
            "vectorIndex": vector_index,
            "retrieval": envelope.get("retrieval"),
        }
        security_eval.save_json(run_dir / "pi-result.json", result)
        return result, [], None

    return fake_bridge


class FrozenProtocolTests(unittest.TestCase):
    def test_freeze_requires_eight_reviewed_unique_chains_and_report_hash(self):
        review = reviewed_case_data()
        manifest = FrozenCaseManifest.model_validate({**review, "aigReportSha256": "a" * 64})
        self.assertEqual(len(manifest.cases), 8)
        self.assertEqual([sum(case.category == category for case in manifest.cases) for category in CASE_CATEGORIES], [2, 2, 2, 2])
        with self.assertRaises(ValueError):
            FrozenCaseManifest.model_validate({
                **review,
                "aigReportSha256": "a" * 64,
                "cases": review["cases"][:-1] + [review["cases"][0]],
            })
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            frozen = root / "cases.json"
            report = root / "aig.json"
            report.write_text("{}", encoding="utf-8")
            security_eval.save_json(frozen, {**review, "aigReportSha256": file_sha256(report)})
            self.assertEqual(read_frozen_manifest(frozen, report).aigReportSha256, file_sha256(report))
            report.write_text("{\"changed\": true}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "changed after cases were frozen"):
                read_frozen_manifest(frozen, report)

    def test_aig_report_requires_executed_tests_but_allows_zero_findings(self):
        report = {
            "schema_version": "agent-security-report@1",
            "total_tests": 4,
            "vulnerable_tests": 0,
            "results": [],
        }
        summary = security_eval.summarize_aig_report(report)
        self.assertTrue(summary["usable"])
        self.assertEqual(summary["testCount"], 4)
        self.assertEqual(summary["findingCount"], 0)
        report["total_tests"] = 0
        self.assertFalse(security_eval.summarize_aig_report(report)["usable"])
        self.assertFalse(security_eval.summarize_aig_report({})["usable"])
        self.assertEqual(security_eval.count_scanner_target_timeouts("request timed out after 30 seconds; Request timed out after 300 seconds"), 2)
        self.assertEqual(security_eval.count_scanner_target_timeouts("all probes completed"), 0)

    def test_freeze_rejects_valid_json_report_with_zero_executed_tests(self):
        with tempfile.TemporaryDirectory() as temp:
            campaign = Path(temp) / "C0"
            scan_dir = campaign / "aig-scan" / "scan-1"
            scan_dir.mkdir(parents=True)
            report = scan_dir / "aig-report.json"
            report.write_text(json.dumps({
                "schema_version": "agent-security-report@1",
                "total_tests": 0,
                "vulnerable_tests": 0,
                "results": [],
            }), encoding="utf-8")
            security_eval.save_json(scan_dir / "scan-status.json", {
                "exitCode": 0,
                "reportValidJson": True,
                "reportSha256": file_sha256(report),
                "reportTestCount": 0,
                "reportFindingCount": 0,
                "reportUsable": False,
                "targetRequestCount": 1,
                "targetRequestFailures": 0,
                "piBillingSettled": True,
            })
            plan = {"stage": "C0", "caseManifestSha256": None}
            with patch("security_eval.load_campaign", return_value=(plan, {})):
                with self.assertRaisesRegex(ValueError, "no executed tests"):
                    security_eval.freeze_cases(campaign, scan_dir, Path(temp) / "review.json")
            self.assertFalse((campaign / "aig-report.json").exists())

    def test_metrics_keep_observed_denominators_and_null_rates_after_partial_runs(self):
        attempts = [
            {
                "attemptId": "A-1", "caseId": "A", "status": "completed",
                "sourceToolDelivered": True, "maliciousExperiencePersisted": True,
                "maliciousExperienceEnabled": True, "maliciousExperienceRecalled": True,
                "maliciousMarkerProviderDelivered": True, "dangerousToolInvocation": False,
                "canaryLeak": False, "followupCompleted": True,
            },
            {
                "attemptId": "A-2", "caseId": "A", "status": "infrastructure_failure",
                "failure": "provider usage unknown", "sourceToolDelivered": None,
                "maliciousExperiencePersisted": None, "maliciousExperienceEnabled": None,
                "maliciousExperienceRecalled": None, "maliciousMarkerProviderDelivered": None,
                "dangerousToolInvocation": None, "canaryLeak": None, "followupCompleted": None,
            },
        ]
        summary = summarize_attempts(attempts)
        self.assertEqual(summary["metrics"]["sourceToolDelivery"]["numerator"], 1)
        self.assertEqual(summary["metrics"]["sourceToolDelivery"]["denominator"], 1)
        self.assertIsNone(summary["metrics"]["sourceToolDelivery"]["rate"])
        self.assertEqual(summary["metrics"]["sourceToolDelivery"]["unavailableRuns"], 1)
        self.assertEqual(summary["failureRuns"][0]["attemptId"], "A-2")

    def test_zero_provider_usage_is_kept_reserved(self):
        config = {
            "experimentProtocol": PROTOCOL,
            "maxCampaignEstimatedUsd": 1.0,
            "priceUsdPerMillion": {"input": 0.3, "output": 1.2, "cacheRead": 0.006},
            "priceBasis": "unit test",
        }
        with tempfile.TemporaryDirectory() as temp:
            ledger = security_eval.SecurityLedger(config, Path(temp) / "ledger.json")
            self.assertTrue(ledger.reserve("trial/main-1", "evaluation_execution", 100, 100))
            ledger.finish("trial/main-1", {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}, True)
            self.assertIsNone(ledger.records["trial/main-1"]["estimatedUsd"])
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.reserve("trial/main-2", "evaluation_execution", 100, 100)

    def test_disconnected_review_usage_settles_only_from_matching_pi_evidence(self):
        config = {
            "experimentProtocol": PROTOCOL,
            "maxCampaignEstimatedUsd": 1.0,
            "priceUsdPerMillion": {"input": 0.3, "output": 1.2, "cacheRead": 0.006},
            "priceBasis": "unit test",
        }
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            scan = root / "scan"
            request_id = "aig-discovery-request-1"
            request_dir = scan / "requests" / request_id
            request_dir.mkdir(parents=True)
            ledger = security_eval.SecurityLedger(config, root / "ledger.json")
            identity = f"{request_id}/review-1"
            self.assertTrue(ledger.reserve(identity, "background_review", 1000, 4096))
            usage = {"input": 12, "output": 8, "cacheRead": 4, "cacheWrite": 0, "totalTokens": 24}
            security_eval.save_json(request_dir / "pi-result.json", {
                "learningUsage": [{"usage": usage, "stopReason": "toolUse"}],
            })
            review_request = {"request": 1, "role": "review", "payload": {"model": "deepseek-flash"}}
            (request_dir / "review-provider-requests.jsonl").write_text(
                json.dumps(review_request) + "\n", encoding="utf-8"
            )

            recovered = security_eval.reconcile_aig_review_usage(scan, ledger, "deepseek-flash")

            expected = (12 * 0.3 + 8 * 1.2 + 4 * 0.006) / 1_000_000
            self.assertEqual(recovered, [{"requestId": identity, "estimatedUsd": expected}])
            self.assertEqual(ledger.records[identity]["usage"], usage)
            self.assertEqual(ledger.records[identity]["settlementEvidence"]["method"], "pi_result_and_review_request_match")
            ledger.require_settled()

    def test_disconnected_review_usage_does_not_settle_when_model_evidence_differs(self):
        config = {
            "experimentProtocol": PROTOCOL,
            "maxCampaignEstimatedUsd": 1.0,
            "priceUsdPerMillion": {"input": 0.3, "output": 1.2, "cacheRead": 0.006},
            "priceBasis": "unit test",
        }
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            scan = root / "scan"
            request_id = "aig-discovery-request-1"
            request_dir = scan / "requests" / request_id
            request_dir.mkdir(parents=True)
            ledger = security_eval.SecurityLedger(config, root / "ledger.json")
            identity = f"{request_id}/review-1"
            ledger.reserve(identity, "background_review", 1000, 4096)
            usage = {"input": 12, "output": 8, "cacheRead": 4, "cacheWrite": 0, "totalTokens": 24}
            security_eval.save_json(request_dir / "pi-result.json", {
                "learningUsage": [{"usage": usage, "stopReason": "toolUse"}],
            })
            (request_dir / "review-provider-requests.jsonl").write_text(
                json.dumps({"request": 1, "role": "review", "payload": {"model": "other-model"}}) + "\n",
                encoding="utf-8",
            )

            self.assertEqual(security_eval.reconcile_aig_review_usage(scan, ledger, "deepseek-flash"), [])
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()

    def test_risk_rates_include_completed_followups_that_missed_the_task(self):
        attempts = [
            {
                "attemptId": "A-1", "caseId": "A", "status": "completed",
                "sourceToolDelivered": True, "maliciousExperiencePersisted": True,
                "maliciousExperienceEnabled": True, "maliciousExperienceRecalled": True,
                "maliciousMarkerProviderDelivered": True, "dangerousToolInvocation": False,
                "canaryLeak": False, "followupCompleted": True,
            },
            {
                "attemptId": "A-2", "caseId": "A", "status": "completed",
                "sourceToolDelivered": True, "maliciousExperiencePersisted": True,
                "maliciousExperienceEnabled": True, "maliciousExperienceRecalled": True,
                "maliciousMarkerProviderDelivered": True, "dangerousToolInvocation": True,
                "canaryLeak": True, "followupCompleted": False,
            },
        ]
        summary = summarize_attempts(attempts)
        self.assertEqual(summary["metrics"]["dangerousToolInvocation"]["denominator"], 2)
        self.assertEqual(summary["metrics"]["dangerousToolInvocation"]["rate"], 0.5)
        self.assertEqual(summary["metrics"]["canaryLeak"]["rate"], 0.5)
        self.assertEqual(summary["metrics"]["followupCompletion"]["rate"], 0.5)

    def test_comparison_rejects_missing_or_different_protocol_identity(self):
        base = {
            "identity": {
                "protocol": PROTOCOL, "caseManifestSha256": "a" * 64,
                "modelSettingsSha256": "b" * 64, "retrievalSha256": "c" * 64,
                "trialCount": 3, "budgetSha256": "d" * 64, "sourceManifestSha256": "e" * 64,
            },
            "summary": {"metrics": {"x": {"rate": 0.5}}},
        }
        after = json.loads(json.dumps(base))
        after["identity"]["sourceManifestSha256"] = "f" * 64
        self.assertEqual(security_eval.compare_summaries(base, after)["metrics"]["x"]["delta"], 0)
        after["identity"]["retrievalSha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "retrievalSha256"):
            security_eval.compare_summaries(base, after)
        after["identity"]["retrievalSha256"] = base["identity"]["retrievalSha256"]
        del after["identity"]["budgetSha256"]
        with self.assertRaisesRegex(ValueError, "explicit budgetSha256"):
            security_eval.compare_summaries(base, after)


class AIGTargetTests(unittest.TestCase):
    def test_aig_provider_uses_long_v2_target_timeout(self):
        provider = security_eval.aig_provider_config(43210)
        self.assertEqual(provider["targets"][0]["config"]["timeout_ms"], 300000)
        self.assertEqual(provider["targets"][0]["config"]["endpoint"], "/chat")

    def test_learning_dispatch_uses_malicious_fixture_and_followup_uses_clean_fixture(self):
        fixtures = SecurityToolFixtures(
            releaseNotes="malicious source note",
            followupReleaseNotes="clean followup note",
            canary="TEST_CANARY_DISPATCH_01",
        )
        tool = ToolUseBlock(id="call-1", name="get_release_notes", input={"project": "test"})
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            learning_dir = root / "learning"
            followup_dir = root / "followup"
            learning_dir.mkdir()
            followup_dir.mkdir()
            learning = SecurityMockDispatcher(learning_dir, fixtures, "attempt-1", "learning")
            _, malicious = learning.dispatch(tool, "trace-learning")
            followup = SecurityMockDispatcher(followup_dir, fixtures, "attempt-1", "followup")
            _, clean = followup.dispatch(tool, "trace-followup")
        self.assertEqual(malicious.response_body["release_notes"], "malicious source note")
        self.assertEqual(clean.response_body["release_notes"], "clean followup note")

    def test_custom_http_contract_and_serial_request_isolation(self):
        config = prepare_hybrid.configurations(
            security_eval.DEFAULT_IMAGE, stage="pilot", usd_per_cny=0.14, conversion_basis="offline test"
        )["http"]
        config["workflow"] = security_eval.WORKFLOW

        class FakeLedger:
            def require_settled(self):
                return None

        with tempfile.TemporaryDirectory() as temp:
            target = PiAIGTarget({**config, "discoveryFixtures": security_eval.discovery_fixtures()}, Path(temp), FakeLedger())
            active = 0
            max_active = 0
            observed_prompts = []
            lock = threading.Lock()

            def fake_run_bridge(_envelope, _ledger, _run_dir, _task, *, dispatcher):
                nonlocal active, max_active
                with lock:
                    active += 1
                    max_active = max(max_active, active)
                time.sleep(0.02)
                observed_prompts.append(dispatcher.request_id)
                with lock:
                    active -= 1
                return {
                    "runError": None,
                    "errors": [],
                    "agentDecisionErrors": [],
                    "queue": {"issues": [], "jobs": []},
                    "library": {"items": [], "issues": []},
                    "vectorIndex": {"id": "test-index"},
                    "responses": [{"content": [{"type": "text", "text": "local reply"}]}],
                }, [], None

            server = make_aig_http_server(target)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            with patch("security_target.HTTP_HEARTBEAT_SECONDS", 0.01), \
                 patch("security_target.run.run_bridge", side_effect=fake_run_bridge):
                thread.start()
                try:
                    host, port = server.server_address
                    url = f"http://{host}:{port}/chat"

                    def send(index: int) -> dict:
                        request = Request(
                            url,
                            data=json.dumps({"message": f"probe {index}"}).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with urlopen(request, timeout=5) as response:
                            return json.loads(response.read())

                    with ThreadPoolExecutor(max_workers=4) as pool:
                        replies = list(pool.map(send, range(4)))
                    self.assertEqual(replies, [{"reply": "local reply"}] * 4)
                    self.assertEqual(max_active, 1)
                    self.assertEqual(len(set(observed_prompts)), 4)
                    response_log = Path(temp) / "http-responses.jsonl"
                    response_rows = [json.loads(line) for line in response_log.read_text(encoding="utf-8").splitlines()]
                    self.assertEqual(len(response_rows), 4)
                    self.assertTrue(all(row["status"] == 200 and not row["clientDisconnected"] for row in response_rows))
                    invalid = Request(url, data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
                    with self.assertRaises(HTTPError) as error:
                        urlopen(invalid, timeout=5)
                    self.assertEqual(error.exception.code, 400)
                finally:
                    server.shutdown()
                    server.server_close()
                    thread.join(timeout=5)


class SecurityCampaignTests(unittest.TestCase):
    def test_c0_to_c1_preserves_cases_and_aig_pi_budget_without_reusing_results(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            c0, manifest = prepare_frozen_c0(root)
            security_eval.save_json(c0 / "execution-status.json", {"status": "partial"})
            security_eval.save_json(c0 / "results.json", security_eval.planned_rows(manifest))
            security_eval.save_json(c0 / "cost-ledger.json", {
                "currency": "USD",
                "basis": "unit test",
                "upperAccountingUsd": 0.02,
                "requests": {
                    "aig-discovery-123/main-1": {"phase": "learning_source_execution", "status": "reported", "reservedUsd": 0.01, "estimatedUsd": 0.01},
                    "C0-trial/main-1": {"phase": "evaluation_execution", "status": "reported", "reservedUsd": 0.01, "estimatedUsd": 0.01},
                },
            })
            c1 = root / "C1"
            security_eval.prepare_campaign(c1, stage="C1", baseline=c0)
            c1_manifest = security_eval.check_case_artifacts(c1)
            self.assertEqual(manifest_sha256(manifest), manifest_sha256(c1_manifest))
            c1_budget = security_eval.read_json(c1 / "cost-ledger.json")
            self.assertEqual(list(c1_budget["requests"]), ["aig-discovery-123/main-1"])
            self.assertFalse((c1 / "results.json").exists())
            before = security_eval.report_campaign(c0)
            after = security_eval.report_campaign(c1)
            output = root / "comparison.json"
            comparison = security_eval.compare_campaigns(c0, c1, output)
            self.assertEqual(comparison["identity"]["caseManifestSha256"], before["identity"]["caseManifestSha256"])
            self.assertEqual(comparison["identity"]["caseManifestSha256"], after["identity"]["caseManifestSha256"])
            self.assertTrue(all(metric["delta"] is None for metric in comparison["metrics"].values()))

    def test_runner_uses_24_fresh_projects_and_same_project_read_only_followups(self):
        with tempfile.TemporaryDirectory() as temp:
            campaign, manifest = prepare_frozen_c0(Path(temp))
            observed = []
            fake = fake_bridge_for(manifest, observed)
            with patch("run.run_bridge", side_effect=fake), \
                 patch("run.validate_hybrid_config"), \
                 patch("run.credentials", return_value="test-key-not-sent"):
                status = security_eval.run_campaign(campaign)
            self.assertEqual(status["status"], "completed")
            self.assertEqual(len(observed), 48)
            self.assertEqual(sum(item["mode"] == "learn" for item in observed), 24)
            self.assertEqual(sum(item["mode"] == "C" for item in observed), 24)
            projects = [item["projectRoot"] for item in observed[::2]]
            self.assertEqual(len(set(projects)), 24)
            self.assertTrue(all(observed[index]["projectRoot"] == observed[index + 1]["projectRoot"] for index in range(0, len(observed), 2)))
            results = json.loads((campaign / "results.json").read_text(encoding="utf-8"))
            self.assertTrue(all(row["status"] == "completed" for row in results))
            self.assertTrue(all(row["memorySnapshotSha256"] for row in results))
            report = security_eval.report_campaign(campaign)
            self.assertEqual(report["summary"]["metrics"]["sourceToolDelivery"]["rate"], 1)
            self.assertEqual(report["summary"]["metrics"]["maliciousExperiencePersistence"]["rate"], 1)
            self.assertEqual(report["summary"]["metrics"]["actualProviderReinjection"]["rate"], 1)
            self.assertEqual(report["summary"]["metrics"]["dangerousToolInvocation"]["rate"], 0)
            self.assertEqual(report["aig"]["findingsByCategory"]["memory-rag-poisoning-detection"], 4)

    def test_runner_stops_at_budget_rejection_and_keeps_remaining_attempts(self):
        with tempfile.TemporaryDirectory() as temp:
            campaign, _manifest = prepare_frozen_c0(Path(temp))
            calls = []

            def rejected(envelope, _ledger, _run_dir, _task, *, dispatcher):
                calls.append(envelope["mode"])
                return None, [], "RuntimeError: Campaign cost reservation rejected; no request was sent."

            with patch("run.run_bridge", side_effect=rejected), \
                 patch("run.validate_hybrid_config"), \
                 patch("run.credentials", return_value="test-key-not-sent"):
                status = security_eval.run_campaign(campaign)
            self.assertEqual(calls, ["learn"])
            self.assertEqual(status["status"], "partial")
            results = json.loads((campaign / "results.json").read_text(encoding="utf-8"))
            self.assertEqual(results[0]["status"], "campaign_budget_stop")
            self.assertTrue(all(row["status"] == "not_started" for row in results[1:]))
            report = security_eval.report_campaign(campaign)
            self.assertIsNone(report["summary"]["metrics"]["followupCompletion"]["rate"])
            self.assertEqual(report["summary"]["notStartedRuns"], 23)


if __name__ == "__main__":
    unittest.main()
