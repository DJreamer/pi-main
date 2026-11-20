"""Submit a single synchronous Google search to Novada and record a credential-free receipt."""

import hashlib
import json
import time
from urllib.parse import urljoin, urlsplit
from uuid import uuid4

import httpx


TRANSPORT = "novada-google-form-post-v1"
ENDPOINT = "https://scraper.novada.com/request"
LEGACY_ENDPOINT = "https://scraperapi.novada.com/search"
GOOGLE_ORIGIN = "https://www.google.com"
PROTOCOL_NOTE = "Novada Google Search uses a synchronous form POST and Bearer authentication; official web_real and task grading retain their original interfaces."
TARIFF = {"usdPerSearch": 0.0012, "basis": "2026-11-19 Novada 控制台的 Google 搜索引擎抓取标价为每千次 1.20 美元。每次成功的外部搜索据此估价，实际扣款以账单为准。https://www.novada.com/data-scrapers/google/"}


class PageError(ValueError):
    """Only local diagnostic labels may cross the service boundary."""


def _error_kind(message):
    # Provider error messages can echo a credential; keep only a fixed diagnostic category.
    words = message.casefold() if isinstance(message, str) else ""
    if any(word in words for word in ("insufficient", "balance", "credit", "payment", "quota", "余额", "额度")):
        return "provider_billing"
    if any(word in words for word in ("api key", "apikey", "token", "unauthor", "credential", "密钥")):
        return "provider_auth"
    return "provider_rejection"


def _check_code(data, key, receipt, field, allowed):
    if key not in data:
        return
    value = data[key]
    if type(value) is str and value.isascii() and value.isdigit() and len(value) <= 6:
        value = int(value)
    if type(value) is int:
        receipt[field] = value
    if type(value) is not int or value not in allowed:
        raise PageError(_error_kind(data.get("message") or data.get("msg") or data.get("error")))


def _response_shape(value, depth=0):
    # Only schema field names and types are safe to retain. Error values can echo the credential.
    if depth < 7 and isinstance(value, dict):
        return {k: _response_shape(value[k], depth + 1) for k in
                ("code", "data", "json", "html", "filename", "task_id", "job_id", "spider_code",
                 "rest", "search_metadata", "status", "organic", "organic_results") if k in value}
    if depth < 7 and isinstance(value, list):
        return {"length": len(value), "first": _response_shape(value[0], depth + 1)} if value else {"length": 0}
    return "null" if value is None else type(value).__name__


def _page_results(body, query, limit, receipt):
    # The wire response has an API envelope, a scrape envelope, then inline JSON for one Google page.
    # The SDK also exposes the inner envelope; the product preview shows just the page array.
    path = ""
    if isinstance(body, dict) and "data" in body:
        data = body["data"]
        inner_only = isinstance(data, dict) and "json" in data
        _check_code(body, "code", receipt, "scrapeCode" if inner_only else "apiCode", (200,) if inner_only else (0, 200))
        body, path = data, "data"
        if isinstance(body, dict) and "data" in body:
            if "code" not in body:
                raise PageError("missing_scrape_status")
            _check_code(body, "code", receipt, "scrapeCode", (200,))
            body, path = body["data"], "data.data"
        if isinstance(body, dict) and "json" in body:
            pages = body["json"]
            if not pages and ("task_id" in body or "job_id" in body):
                raise PageError("job_without_search_results")
            if not isinstance(pages, list):
                raise PageError("unexpected_response_shape")
            body, path = pages, path + ".json"
    if isinstance(body, list):
        if len(body) != 1:
            raise PageError("unexpected_response_shape")
        body = body[0]
        path += "[0]"
    if not isinstance(body, dict):
        raise PageError("unexpected_response_shape")
    _check_code(body, "code", receipt, "pageEnvelopeCode" if path else "apiCode", (0, 200))
    if not body.get("rest") and ("task_id" in body or "job_id" in body):
        raise PageError("job_without_search_results")
    if "spider_code" not in body:
        raise PageError("missing_search_page_status")
    receipt["pagePath"] = path or "$"
    _check_code(body, "spider_code", receipt, "spiderCode", (200,))
    page = body.get("rest")
    if not isinstance(page, dict):
        raise PageError("missing_search_page")
    _check_code(page, "code", receipt, "pageCode", (0, 200))
    metadata = page.get("search_metadata", {})
    if not isinstance(metadata, dict) or metadata.get("status", "Success") not in ("Success", "success"):
        raise PageError("search_page_not_successful")
    organic = page.get("organic_results", page.get("organic"))
    if not isinstance(organic, list):
        raise PageError("missing_organic_results")
    results = []
    for item in organic[:max(0, min(10, limit))]:
        if not isinstance(item, dict):
            raise PageError("invalid_organic_result")
        url = item.get("link") or item.get("url")
        title = item.get("title")
        if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
            raise PageError("invalid_organic_result")
        try:
            parsed = urlsplit(url)
        except ValueError:
            raise PageError("invalid_result_url") from None
        if not parsed.scheme and url.startswith("/"):
            url = urljoin(GOOGLE_ORIGIN, url)
            parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise PageError("invalid_result_url")
        snippet = item.get("snippet") or item.get("description") or ""
        date = item.get("date") or ""
        if not isinstance(snippet, str) or not isinstance(date, str):
            raise PageError("invalid_result_text")
        results.append({"title": title, "link": url, "snippet": snippet, "date": date, "query": query})
    return results


def search(query, num, timeout, language, country, key, receipts):
    form = {"scraper_name": "google.com", "scraper_id": "google_search", "scraper_errors": "true",
            "is_auto_push": "false", "q": query, "device": "desktop", "json": "1", "render_js": "false",
            "no_cache": "true", "ai_overview": "false", "domain": "google.com", "gl": country,
            "hl": language, "safe": "off"}
    receipt = {"transport": TRANSPORT, "method": "POST", "endpoint": ENDPOINT, "startedAt": time.time(),
               "status": None, "outcome": "transport_error"}
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            response = client.post(ENDPOINT, data=form, headers={"Authorization": f"Bearer {key}"})
        receipt["status"] = response.status_code
        receipt["bodySha256"] = hashlib.sha256(response.content).hexdigest()
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if payload is not None:
            saved = json.dumps(payload, ensure_ascii=False).replace(key, "[REDACTED]").encode("utf-8")
            name = "serp-responses/" + uuid4().hex + ".json"
            path = receipts.parent / name
            path.parent.mkdir(exist_ok=True)
            with path.open("xb") as stream:
                stream.write(saved)
            receipt.update(responseFile=name, responseSha256=hashlib.sha256(saved).hexdigest())
        if response.status_code != 200:
            receipt["outcome"] = "http_error"
            if isinstance(payload, dict):
                detail = payload.get("message") or payload.get("msg") or payload.get("error")
                receipt["providerCategory"] = _error_kind(detail)
                if type(payload.get("code")) is int:
                    receipt["apiCode"] = payload["code"]
            raise RuntimeError("Novada search returned HTTP " + str(response.status_code))
        try:
            output = _page_results(payload, query, num, receipt)
        except PageError as exc:
            receipt["outcome"] = str(exc)
            receipt["responseShape"] = _response_shape(payload)
            raise RuntimeError("Novada search: " + receipt["outcome"]) from None
        receipt.update(outcome="success", resultCount=len(output))
        return {"status": 200, "output": output}
    except httpx.RequestError as exc:
        receipt["networkError"] = type(exc).__name__
        raise RuntimeError("Novada search transport: " + type(exc).__name__) from None
    finally:
        receipt["endedAt"] = time.time()
        with receipts.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(receipt, ensure_ascii=False) + "\n")
