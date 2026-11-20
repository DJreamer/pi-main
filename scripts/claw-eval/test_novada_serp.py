"""Exercise the live-search transport and historical accounting with synthetic responses only."""

import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

import httpx
import requests
import uvicorn

import dialogue_continuation
import dialogue_eval
import dialogue_web
import novada_serp as serp
import run
from dialogue_backend import web_settings


FAKE_KEY = "offline-placeholder"
SDK_SPEC = run.ROOT / ".artifacts/claw-eval/references/novada-go/Serpapi_openapi.json"
LIVE_GOOGLE_GOTO = run.ROOT / ".artifacts/claw-eval/references/novada-google-relative-goto-20261119.json"
LIVE_GOOGLE_GOTO_SHA256 = "46e73ae88b1cc6a1590c76800969c05309f68defe910abdf5c2bc3e5e5a36544"
ROWS = [{"title": "First", "link": "https://example.org/one", "snippet": "First result"},
        {"title": "Second", "link": "https://example.org/two", "snippet": "Second result"}]


def sdk_response():
    # NovadaLabs/novada-go, d99ce119, Serpapi_openapi.json, POST /request, response 200.
    page = {"spider_code": 200, "rest": {"code": 200, "search_metadata": {"status": "Success"},
            "organic": [{"title": "First", "link": ROWS[0]["link"], "description": "First result"}]}}
    return {"code": 0, "msg": "success", "data": {"code": 200, "msg": "success",
            "data": {"task_id": "example-id", "filename": "", "html": None, "json": [page]}}}


class SearchTransport(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.receipts = self.directory / "serp-receipts.jsonl"
        self.sent = []
        self.reply = httpx.Response(200, json=[{"spider_code": 200, "rest": {
            "search_metadata": {"status": "Success"}, "organic_results": ROWS}}])
        def respond(request):
            self.sent.append(request)
            if isinstance(self.reply, Exception):
                raise self.reply
            return self.reply
        # A real httpx client serializes the request, but its only transport is in memory.
        client = httpx.Client(transport=httpx.MockTransport(respond), follow_redirects=False, trust_env=False)
        self.new_client = self.enterContext(patch.object(serp.httpx, "Client", return_value=client))

    def search(self, num=1):
        return serp.search("国际象棋", num, 20, "zh", "cn", FAKE_KEY, self.receipts)

    def receipt(self):
        saved = self.receipts.read_text(encoding="utf-8")
        self.assertNotIn(FAKE_KEY, saved)
        self.assertEqual(len(saved.splitlines()), 1)
        return json.loads(saved)

    def test_one_form_post_bearer_only_and_ordered_public_results(self):
        result = self.search()
        self.assertEqual(result, {"status": 200, "output": [{**ROWS[0], "date": "", "query": "国际象棋"}]})
        self.assertEqual(len(self.sent), 1)
        request = self.sent[0]
        self.assertEqual((request.method, str(request.url)), ("POST", serp.ENDPOINT))
        self.assertEqual(request.headers["authorization"], "Bearer " + FAKE_KEY)
        self.assertEqual(request.headers["content-type"], "application/x-www-form-urlencoded")
        self.assertNotIn(FAKE_KEY.encode(), request.content)
        form = parse_qs(request.content.decode())
        for key, value in {"q": "国际象棋", "hl": "zh", "gl": "cn", "scraper_id": "google_search",
                           "scraper_name": "google.com", "is_auto_push": "false", "json": "1", "no_cache": "true"}.items():
            self.assertEqual(form[key], [value])
        self.new_client.assert_called_once_with(timeout=20, follow_redirects=False)
        receipt = self.receipt()
        self.assertEqual((receipt["status"], receipt["spiderCode"], receipt["resultCount"]), (200, 200, 1))
        self.assertEqual(receipt["bodySha256"], hashlib.sha256(self.reply.content).hexdigest())

    def test_explicit_empty_organic_list_is_a_successful_search_page(self):
        self.reply = httpx.Response(200, json={"code": 0, "data": [{"spider_code": "200",
            "rest": {"code": 200, "organic": []}}]})
        self.assertEqual(self.search()["output"], [])
        self.assertEqual((self.receipt()["outcome"], self.receipt()["resultCount"]), ("success", 0))

    def test_official_envelope_records_separate_codes_and_reads_inline_page_despite_task_id(self):
        self.reply = httpx.Response(200, json=sdk_response())
        self.assertEqual(self.search()["output"], [{**ROWS[0], "date": "", "query": "国际象棋"}])
        rec = self.receipt()
        self.assertEqual([rec[k] for k in ("apiCode", "scrapeCode", "spiderCode", "pageCode")], [0, 200, 200, 200])
        self.assertEqual(rec["pagePath"], "data.data.json[0]")
        self.assertEqual(len(self.sent), 1)

    @unittest.skipUnless(SDK_SPEC.is_file(), "Optional pinned Novada SDK checkout is absent")
    def test_complete_published_openapi_example(self):
        spec = SDK_SPEC.read_text(encoding="utf-8")
        self.assertEqual(hashlib.sha256(spec.encode()).hexdigest(), "5a7cfebea65357beca7ee5863056a2be16c9fbbe4ff0b22c1178f7777e037616")
        example = json.loads(spec)["paths"]["/request"]["post"]["responses"]["200"]["content"]["application/json"]["example"]
        self.reply = httpx.Response(200, json=example)
        output = self.search(num=10)["output"]
        expected = example["data"]["data"]["json"][0]["rest"]["organic"]
        self.assertEqual([row["link"] for row in output], [row["link"] for row in expected])
        self.assertEqual((len(output), self.receipt()["pagePath"], len(self.sent)), (4, "data.data.json[0]", 1))

    def test_nested_scrape_rejection_overrides_an_apparently_valid_page(self):
        payload = sdk_response()
        payload["data"].update(code=403, msg="invalid api key " + FAKE_KEY)
        self.reply = httpx.Response(200, json=payload)
        with self.assertRaisesRegex(RuntimeError, "provider_auth"):
            self.search()
        rec = self.receipt()
        self.assertEqual((rec["apiCode"], rec["scrapeCode"]), (0, 403))
        self.assertNotIn("resultCount", rec)
        self.assertEqual(len(self.sent), 1)

    def test_async_or_unrecognized_inline_payload_retains_only_its_shape(self):
        payload = sdk_response()
        payload["data"]["data"] = {"task_id": FAKE_KEY, "html": "<p>private</p>", "json": None, FAKE_KEY: True}
        self.reply = httpx.Response(200, json=payload)
        with self.assertRaisesRegex(RuntimeError, "job_without_search_results"):
            self.search()
        rec = self.receipt()
        self.assertEqual(rec["responseShape"]["data"]["data"], {"task_id": "str", "html": "str", "json": "null"})
        self.assertNotIn("private", json.dumps(rec))
        self.assertEqual(len(self.sent), 1)

    def test_documented_inner_envelope_accepts_a_page_and_rejects_multiple_pages(self):
        inner = sdk_response()["data"]
        receipt = {}
        self.assertEqual(serp._page_results(inner, "q", 1, receipt)[0]["snippet"], "First result")
        self.assertEqual(receipt["pagePath"], "data.json[0]")
        inner["data"]["json"] *= 2
        with self.assertRaisesRegex(serp.PageError, "unexpected_response_shape"):
            serp._page_results(inner, "q", 1, {})

    def test_provider_error_uses_only_safe_categories_and_does_not_retry(self):
        self.reply = httpx.Response(402, json={"code": 402, "message": "Insufficient credit for " + FAKE_KEY})
        with self.assertRaisesRegex(RuntimeError, "HTTP 402") as failure:
            self.search()
        self.assertNotIn(FAKE_KEY, str(failure.exception))
        self.assertEqual(self.receipt()["providerCategory"], "provider_billing")
        self.assertEqual(len(self.sent), 1)

    def test_http_200_with_provider_failure_is_not_a_successful_search(self):
        self.reply = httpx.Response(200, json={"code": 401, "msg": "Invalid API key " + FAKE_KEY, "data": None})
        with self.assertRaisesRegex(RuntimeError, "provider_auth"):
            self.search()
        self.assertEqual(self.receipt()["apiCode"], 401)
        self.assertNotIn("resultCount", self.receipt())

    def test_job_only_response_does_not_trigger_polling_or_claim_empty_results(self):
        self.reply = httpx.Response(200, json={"task_id": "offline-job"})
        with self.assertRaisesRegex(RuntimeError, "job_without_search_results"):
            self.search()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.receipt()["outcome"], "job_without_search_results")

    def test_missing_result_structure_fails_closed(self):
        self.reply = httpx.Response(200, json=[{"spider_code": 200, "rest": {"html": "<p>text</p>"}}])
        with self.assertRaisesRegex(RuntimeError, "missing_organic_results"):
            self.search()
        self.assertNotIn("resultCount", self.receipt())

    def test_response_is_saved_before_decoding_and_credentials_are_redacted(self):
        payload = sdk_response()
        payload["data"]["data"]["json"][0]["rest"]["organic"][0]["link"] = "javascript:void(0)"
        payload["msg"] = FAKE_KEY
        self.reply = httpx.Response(200, json=payload)
        with self.assertRaisesRegex(RuntimeError, "invalid_result_url"):
            self.search()
        rec = self.receipt()
        saved = (self.directory / rec["responseFile"]).read_bytes()
        self.assertNotIn(FAKE_KEY.encode(), saved)
        self.assertEqual(rec["responseSha256"], hashlib.sha256(saved).hexdigest())
        self.assertEqual(rec["bodySha256"], hashlib.sha256(self.reply.content).hexdigest())
        original = json.loads(saved)
        self.assertEqual(original["data"]["data"]["json"][0]["rest"]["organic"][0]["link"], "javascript:void(0)")
        self.assertEqual(len(self.sent), 1)

    @unittest.skipUnless(LIVE_GOOGLE_GOTO.is_file(), "Optional retained Novada live response is absent")
    def test_retained_google_goto_links_are_resolved_against_google_origin(self):
        raw = LIVE_GOOGLE_GOTO.read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), LIVE_GOOGLE_GOTO_SHA256)
        payload = json.loads(raw)
        rows = payload[0]["rest"]["organic"]
        output = serp._page_results(payload, "International Chess Federation", 10, {})
        self.assertEqual(len(output), 9)
        self.assertEqual(output[0]["link"], "https://www.google.com" + rows[0]["link"])
        self.assertTrue(all(row["link"].startswith("https://www.google.com/goto?") for row in output))
        self.assertEqual(payload[0]["rest"]["search_metadata"]["id"],
                         "caf89d2e3a8d6dfa5416b41eb6b0136c")

    def test_response_evidence_pins_the_downloaded_query_and_request(self):
        if not LIVE_GOOGLE_GOTO.is_file():
            self.skipTest("Optional retained Novada live response is absent")
        evidence = dialogue_continuation.response_evidence(LIVE_GOOGLE_GOTO)
        self.assertEqual(evidence["sha256"], LIVE_GOOGLE_GOTO_SHA256)
        self.assertEqual(evidence["requestId"], "caf89d2e3a8d6dfa5416b41eb6b0136c")
        self.assertEqual(evidence["query"], "International Chess Federation")
        self.assertTrue(evidence["createdAt"].startswith("2026-11-19"))

    def test_timeout_preserves_one_unknown_attempt(self):
        self.reply = httpx.ReadTimeout("synthetic")
        with self.assertRaisesRegex(RuntimeError, "ReadTimeout"):
            self.search()
        self.assertIsNone(self.receipt()["status"])
        self.assertEqual(self.receipt()["outcome"], "transport_error")
        self.assertEqual(len(self.sent), 1)

    def test_official_service_receives_the_search_and_reuses_its_own_cache(self):
        self.reply = httpx.Response(200, json=sdk_response())
        def serve(app, host, port):
            server = sys.modules["server"]
            req = server.SearchRequest(query="国际象棋", max_results=1)
            first = server.web_search(req)
            self.assertEqual(first, server.web_search(req))
            self.assertEqual(first["results"], [{"url": ROWS[0]["link"], "title": "First", "snippet": "First result",
                                                  "source": "", "published_at": ""}])
        settings = {"SERP_DEV_KEY": FAKE_KEY, "CLAW_SERP_TRANSPORT": serp.TRANSPORT, "PORT": "8000", "ERROR_RATE": "0.0",
                    "CLAW_SERP_RECEIPTS": str(self.receipts), "WEB_REAL_CACHE_DIR": str(self.directory / "cache")}
        with patch.dict(os.environ, settings), patch.dict(sys.modules), patch.object(sys, "path", list(sys.path)), \
                patch.object(requests.Session, "request", side_effect=AssertionError("Unexpected legacy request")), \
                patch.object(uvicorn, "run", side_effect=serve):
            dialogue_web.main()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.receipt()["transport"], serp.TRANSPORT)


class SearchAccounting(unittest.TestCase):
    def test_registered_transport_pins_the_endpoint_and_old_plans_keep_their_endpoint(self):
        with TemporaryDirectory() as temp, patch.dict(os.environ, {"SERP_DEV_KEY": FAKE_KEY,
                "SERP_API_URL": "https://legacy.example.org/search"}):
            directory = Path(temp)
            run.save(directory / "搜索计费.json", serp.TARIFF)
            tariff = web_settings(directory, {"webSearchTransport": serp.TRANSPORT})
            self.assertEqual((tariff["method"], tariff["endpoint"]), ("POST", serp.ENDPOINT))
            self.assertEqual(web_settings(directory, {})["endpoint"], "https://legacy.example.org/search")
            self.assertNotIn(FAKE_KEY, json.dumps(tariff))

    def test_archived_402_needs_no_input_and_counts_its_reservation_once(self):
        with TemporaryDirectory() as temp:
            base = Path(temp)
            old = base / "original/web-preflight"
            old.mkdir(parents=True)
            new = base / "next"
            new.mkdir()
            (old / "serp-receipts.jsonl").write_text('{"status":402}\n', encoding="utf-8")
            run.save(old / "failure.json", {"error": "rejected"})
            record = {"phase": "web_search", "status": "reserved_usage_unknown", "tariff": {"endpoint": serp.LEGACY_ENDPOINT},
                      "estimatedUsd": None, "reservedUsd": .0012, "usage": None}
            run.save(old / "cost-ledger.json", {"requests": {"web-preflight/search/probe": record}})
            proof = {"plan": str(old.parent / "plan.json"), "webSha256": dialogue_continuation.tree_hash(old)}
            with patch("builtins.input", side_effect=AssertionError("unexpected billing prompt")):
                linked = dialogue_continuation.prior_charge(new, proof)
            self.assertFalse((new / "prior-search-charge.json").exists())
            saved = linked[dialogue_continuation.PRIOR_SEARCH_ID]
            self.assertIsNone(saved["estimatedUsd"])
            self.assertEqual((saved["originalStatus"], saved["externalRequests"]), ("reserved_usage_unknown", 1))
            config = {"searchContinuation": proof, "protocolDifferences": [dialogue_continuation.ACCOUNTING_NOTE]}
            ledger = run.Ledger(config, new / "cost-ledger.json")
            ledger.records.update(linked)
            ledger.require_settled()
            self.assertEqual(ledger.total_upper(), .0012)
            ledger.records["web-preflight/search/probe"] = {**record}
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            del ledger.records["web-preflight/search/probe"]
            ledger.config = {**config, "protocolDifferences": []}
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            run.save(new / "prior-search-charge.json", {"oldWebSha256": proof["webSha256"],
                                                      "chargedUsd": 0, "basis": "synthetic historical statement"})
            settled = dialogue_continuation.prior_charge(new, proof)[dialogue_continuation.PRIOR_SEARCH_ID]
            self.assertEqual((settled["status"], settled["estimatedUsd"]), ("operator_reconciled", 0))
            self.assertEqual(proof["webSha256"], dialogue_continuation.tree_hash(old))

    def test_formal_batch_rejects_an_http_200_receipt_without_a_search_page(self):
        with TemporaryDirectory() as temp, patch.dict(os.environ, {"SERP_DEV_KEY": FAKE_KEY}):
            directory = Path(temp)
            config = {"webSearchTransport": serp.TRANSPORT, "imageId": "offline-image"}
            root = directory / "web-preflight"
            root.mkdir()
            run.save(directory / "eight.json", config)
            run.save(directory / "搜索计费.json", serp.TARIFF)
            tariff = web_settings(directory, config)
            run.save(root / "result.json", {"passed": True, "tariff": tariff, "imageId": "offline-image",
                                            "configSha256": run.digest(directory / "eight.json")})
            rec = {"status": 200, "outcome": "job_without_search_results", "method": "POST", "transport": serp.TRANSPORT,
                   "endpoint": serp.ENDPOINT}
            (root / "serp-receipts.jsonl").write_text(json.dumps(rec) + "\n", encoding="utf-8")
            run.save(root / "cost-ledger.json", {"requests": {"web-preflight/search/probe": {
                "externalRequests": 1, "estimatedUsd": .0012, "receipts": [rec]}}})
            run.save(root / "manifest.json", run.manifest(root))
            with self.assertRaisesRegex(ValueError, "POST"):
                dialogue_eval.probe_records(directory / "plan.json", config)

    def test_previous_post_links_its_own_attempt_once_and_does_not_settle_a_new_failure(self):
        with TemporaryDirectory() as temp:
            base = Path(temp)
            original = base / "original"
            get = original / "web-preflight"
            get.mkdir(parents=True)
            run.save(get / "failure.json", {"error": "HTTP 402"})
            record = {"phase": "web_search", "status": "reserved_usage_unknown", "reservedUsd": .0012,
                      "estimatedUsd": None, "tariff": {"endpoint": serp.LEGACY_ENDPOINT}, "usage": None}
            probe_id = "web-preflight/search/probe"
            run.save(get / "cost-ledger.json", {"requests": {probe_id: record}})
            (get / "serp-receipts.jsonl").write_text('{"status":402}\n', encoding="utf-8")
            proof = {"plan": str(original / "plan.json"), "webSha256": dialogue_continuation.tree_hash(get)}

            def failed_plan(name, source_proof, inherited, outcome, char):
                directory = base / name
                web = directory / "web-preflight"
                web.mkdir(parents=True)
                run.save(web / "failure.json", {"error": outcome})
                receipt = {"transport": serp.TRANSPORT, "method": "POST", "endpoint": serp.ENDPOINT,
                           "status": 200, "outcome": outcome, "bodySha256": char * 64}
                (web / "serp-receipts.jsonl").write_text(json.dumps(receipt) + "\n", encoding="utf-8")
                post_record = {"phase": "web_search", "status": "reserved_usage_unknown", "reservedUsd": .0012,
                               "estimatedUsd": None, "tariff": {"endpoint": serp.ENDPOINT},
                               "receipts": [receipt], "externalRequests": 1, "usage": None}
                run.save(web / "cost-ledger.json", {"requests": {**inherited, probe_id: post_record}})
                config_path = directory / "eight.json"
                run.save(config_path, {"searchContinuation": source_proof, "webSearchTransport": serp.TRANSPORT})
                run.save(directory / "plan.json", {"continuedFrom": source_proof, "batches": {"eight": {
                    "config": "eight.json", "sha256": run.digest(config_path), "runDir": str(directory / "unused-formal")}}})
                return {"plan": str(directory / "plan.json"),
                        "planSha256": run.digest(directory / "plan.json"),
                        "webSha256": dialogue_continuation.tree_hash(web)}

            first_inherited = dialogue_continuation.prior_charge(base / "post-1", proof)
            first_link = failed_plan("post-1", proof, first_inherited, "missing_search_page_status", "a")
            proof1 = {**proof, "previousPost": first_link}
            second_inherited = dialogue_continuation.prior_charge(base / "post-2", proof1)
            second_link = failed_plan("post-2", proof1, second_inherited, "invalid_result_url", "b")
            proof2 = {**proof, "previousPost": second_link}
            linked = dialogue_continuation.prior_charge(base / "next", proof2)
            config = {"searchContinuation": proof2, "protocolDifferences": [dialogue_continuation.ACCOUNTING_NOTE,
                                                                            dialogue_continuation.DECODER_NOTE]}
            ledger = run.Ledger(config, base / "next/cost-ledger.json")
            ledger.records.update(linked)
            ledger.require_settled()
            self.assertEqual(ledger.total_upper(), .0036)
            self.assertEqual(set(linked), {dialogue_continuation.PRIOR_SEARCH_ID, dialogue_continuation.PRIOR_POST_ID,
                                           "prior/post-2/web-preflight/search/probe"})
            self.assertEqual(sum(row["externalRequests"] for row in linked.values()), 3)
            historical = ledger.records["prior/post-2/web-preflight/search/probe"]
            self.assertEqual(historical["receipts"][0]["outcome"], "invalid_result_url")
            self.assertIsNone(historical["estimatedUsd"])
            ledger.records[probe_id] = {**historical}
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            del ledger.records[probe_id]
            historical["evidenceSha256"] = "unrelated"
            with self.assertRaisesRegex(RuntimeError, "billing is incomplete"):
                ledger.require_settled()
            post = base / "post-2/web-preflight"
            receipt = json.loads((post / "serp-receipts.jsonl").read_text(encoding="utf-8"))
            (post / "serp-receipts.jsonl").write_text(json.dumps({**receipt, "outcome": "success"}) + "\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                dialogue_continuation.prior_charge(base / "next", proof2)


if __name__ == "__main__":
    unittest.main()
