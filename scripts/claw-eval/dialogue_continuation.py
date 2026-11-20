"""Bind a search-only protocol amendment to the original pilot, rejected search and budget."""

import hashlib
import json
import math
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import freeze_files
import novada_serp
import variant_dialogue as protocol

PRIOR_SEARCH_ID = "prior/web-preflight/search/probe"
PRIOR_POST_ID = "prior/post/web-preflight/search/probe"
UNVERIFIED_402 = "archived_http_402_unverified"
UNVERIFIED_POST = "archived_post_decode_failure_unverified"
ACCOUNTING_NOTE = ("The original failed GET remains in the ledger with its reservation. "
                   "An unverified charge for that historical HTTP 402 does not require operator input or stop this batch.")
DECODER_NOTE = ("Read Novada's documented inline Google page from data.data.json[0]. "
                "Retain the preceding HTTP 200 decode failure as a separate historical request.")
URL_NOTE = ("Resolve Google root-relative result links against https://www.google.com and keep the original provider response hash. "
            "Do not discard results because Google returned /goto links.")


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def tree_hash(directory):
    manifest = {name: freeze_files.file_hash(path) for name, path in freeze_files.files(directory)}
    return hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def response_evidence(path):
    path = Path(path).resolve()
    raw = path.read_bytes()
    payload = json.loads(raw.decode("utf-8-sig"))
    if not isinstance(payload, list) or len(payload) != 1 or not isinstance(payload[0], dict):
        raise ValueError("Downloaded Novada result must contain one Google search page.")
    page = payload[0].get("rest")
    metadata = page.get("search_metadata") if isinstance(page, dict) else None
    if not isinstance(metadata, dict) or not isinstance(metadata.get("id"), str):
        raise ValueError("Downloaded Novada result is missing its request ID.")
    spider_url = metadata.get("spider_url")
    try:
        parsed = urlsplit(spider_url)
    except (TypeError, ValueError):
        raise ValueError("Downloaded Novada result has an invalid search URL.") from None
    query = parse_qs(parsed.query).get("q", [None])[0]
    if (parsed.scheme != "https" or parsed.hostname not in ("google.com", "www.google.com")
            or query != "International Chess Federation" or not isinstance(metadata.get("created_at"), str)):
        raise ValueError("Downloaded Novada result does not match the failed wiring query.")
    return {"path": str(path), "sha256": hashlib.sha256(raw).hexdigest(),
            "requestId": metadata["id"], "query": query, "createdAt": metadata["created_at"]}


def old_attempt(directory):
    root = directory / "web-preflight"
    receipts = [json.loads(line) for line in (root / "serp-receipts.jsonl").read_text(encoding="utf-8").splitlines()]
    rows = read(root / "cost-ledger.json")["requests"]
    if (len(receipts) != 1 or receipts[0]["status"] != 402 or len(rows) != 1
            or not (root / "failure.json").is_file() or (root / "result.json").exists()):
        raise ValueError("此修订仅适用于已经留证的单次 GET 402。")
    identity, record = next(iter(rows.items()))
    if (identity != "web-preflight/search/probe" or record["phase"] != "web_search"
            or record["tariff"]["endpoint"] != novada_serp.LEGACY_ENDPOINT
            or record["status"] != "reserved_usage_unknown" or record["estimatedUsd"] is not None):
        raise ValueError("The original failed search ledger does not match the receipt.")
    return identity, record


def failed_post(directory, inherited):
    root = directory / "web-preflight"
    receipts = [json.loads(line) for line in (root / "serp-receipts.jsonl").read_text(encoding="utf-8").splitlines()]
    records = read(root / "cost-ledger.json")["requests"]
    if (set(records) != {*inherited, "web-preflight/search/probe"}
            or any(records[key] != value for key, value in inherited.items()) or len(receipts) != 1
            or not (root / "failure.json").is_file() or (root / "result.json").exists() or (root / "manifest.json").exists()):
        raise ValueError("上一次 POST 的历史请求、失败回执或结果目录不符。")
    record = records["web-preflight/search/probe"]
    receipt = receipts[0]
    if (record.get("receipts") != receipts or record["phase"] != "web_search"
            or record["status"] != "reserved_usage_unknown" or record["estimatedUsd"] is not None
            or any(receipt.get(k) != v for k, v in {"transport": novada_serp.TRANSPORT,
                   "endpoint": novada_serp.ENDPOINT, "method": "POST", "status": 200}.items())
            or receipt.get("outcome") in (None, "success") or not receipt.get("bodySha256")):
        raise ValueError("上一次 POST 的回执与已登记的搜索解析故障不一致。")
    if "responseFile" in receipt:
        response_path = Path(receipt["responseFile"])
        if (response_path.is_absolute() or ".." in response_path.parts
                or hashlib.sha256((root / response_path).read_bytes()).hexdigest() != receipt.get("responseSha256")):
            raise ValueError("上一次 POST 的保存响应与回执哈希不符。")
    return record


def capture(parent, previous_post=None, response=None, seen=None):
    if seen is None:
        seen = set()
    parent = parent.resolve()
    directory = parent.parent
    plan = read(parent)
    if (plan["protocol"] != protocol.PROTOCOL or plan["taskIds"] != list(protocol.TASKS)
            or "continuedFrom" in plan or parent.name != "plan.json"):
        raise ValueError("请选择原始的八题多轮计划。")
    runs = Path(__file__).resolve().parents[2] / ".artifacts/claw-eval/runs"
    for stage, spec in plan["batches"].items():
        if (spec["config"] != stage + ".json" or freeze_files.file_hash(directory / spec["config"]) != spec["sha256"]
                or Path(spec["runDir"]).resolve() != (runs / f"{directory.name}-{stage}").resolve()):
            raise ValueError("Parent batch location or configuration changed.")
    if Path(plan["batches"]["eight"]["runDir"]).exists():
        raise ValueError("原八题已有正式记录，不能用搜索接线修订重开题目。")
    old_attempt(directory)
    proof = {"plan": str(parent), "planSha256": freeze_files.file_hash(parent),
             "pilotSha256": tree_hash(Path(plan["batches"]["pilot"]["runDir"])),
             "webSha256": tree_hash(directory / "web-preflight"),
             "modelPreflightSha256": freeze_files.file_hash(directory / "models-preflight.json"),
             "embeddingSha256": tree_hash(directory / "embedding-probe")}
    if (directory / "diagnostics").is_dir():
        proof["diagnosticsSha256"] = tree_hash(directory / "diagnostics")
    if previous_post is not None:
        previous_post = previous_post.resolve()
        if previous_post in seen:
            raise ValueError("搜索失败证据链出现循环引用。")
        seen.add(previous_post)
        previous_dir = previous_post.parent
        previous = read(previous_post)
        eight = previous["batches"]["eight"]
        formal = runs / f"{previous_dir.name}-eight"
        previous_proof = previous.get("continuedFrom")
        if not isinstance(previous_proof, dict):
            raise ValueError("上一次搜索计划缺少来源证明。")
        older = previous_proof.get("previousPost")
        expected_previous = capture(parent, Path(older["plan"]) if older else None,
                                    previous_proof.get("responseEvidence"), seen)
        if (previous_proof != expected_previous
                or previous["taskInputHashes"] != plan["taskInputHashes"] or previous["taskIds"] != plan["taskIds"]
                or eight["config"] != "eight.json" or eight["sha256"] != freeze_files.file_hash(previous_dir / "eight.json")
                or formal.resolve() != Path(eight["runDir"]).resolve() or formal.exists()):
            raise ValueError("上一次 POST 的计划、正式运行目录或原始证据不符。")
        previous_config = read(previous_dir / "eight.json")
        if (previous_config.get("searchContinuation") != previous_proof
                or previous_config.get("webSearchTransport") != novada_serp.TRANSPORT):
            raise ValueError("上一次 POST 接线没有关联相同的房贷试跑。")
        failed_post(previous_dir, prior_charge(previous_dir, previous_proof))
        proof["previousPost"] = {"plan": str(previous_post), "planSha256": freeze_files.file_hash(previous_post),
                                 "webSha256": tree_hash(previous_dir / "web-preflight")}
        seen.remove(previous_post)
    if response is not None:
        if not isinstance(response, dict) or set(response) != {"path", "sha256", "requestId", "query", "createdAt"}:
            raise ValueError("Novada response evidence record has an unexpected shape.")
        saved_response = response_evidence(response["path"])
        if saved_response != response:
            raise ValueError("下载的 Novada 响应与登记哈希或请求信息不符。")
        proof["responseEvidence"] = saved_response
    return proof


def original_config(config):
    """Reuse the original embedding verification only for a provably search-only, formal continuation."""
    proof = config["searchContinuation"]
    parent = Path(proof["plan"])
    post = proof.get("previousPost")
    if capture(parent, Path(post["plan"]) if post else None, proof.get("responseEvidence")) != proof:
        raise ValueError("原计划、房贷试跑、向量检查或搜索失败证据发生变化。")
    old = read(parent.parent / "eight.json")
    variant = config["coreVariant"]
    prior = old["coreVariant"]
    if (old["experimentProtocol"] != protocol.PROTOCOL or old["dialogueStage"] != "eight"
            or old["embeddingProbe"]["chargeToBatch"] or "webSearchTransport" in old
            or Path(old["embeddingProbe"]["directory"]).resolve() != (parent.parent / "embedding-probe").resolve()
            or variant["id"] != prior["id"] or variant["baseCommit"] != prior["baseCommit"]):
        raise ValueError("Unexpected original dialogue or embedding configuration.")
    expected = {**old, "coreVariant": variant, "webSearchTransport": novada_serp.TRANSPORT, "searchContinuation": proof,
                "protocolDifferences": [*old["protocolDifferences"], novada_serp.PROTOCOL_NOTE]}
    if ACCOUNTING_NOTE in config["protocolDifferences"]:
        expected["protocolDifferences"].append(ACCOUNTING_NOTE)
    if post:
        expected["protocolDifferences"].append(DECODER_NOTE)
    if proof.get("responseEvidence"):
        expected["protocolDifferences"].append(URL_NOTE)
    if config != expected:
        raise ValueError("搜索接线修订改变了其他正式评测条件。")
    a, b = prior["files"], variant["files"]
    changed = {file for file in a.keys() | b.keys() if a.get(file) != b.get(file)}
    allowed = {"scripts/claw-eval/" + file for file in (
        "dialogue_backend.py", "dialogue_web.py", "dialogue_continuation.py", "novada_serp.py", "test_novada_serp.py",
        "dialogue_eval.py", "prepare_dialogue.py", "report_dialogue.py", "variant_dialogue.py", "run.py", "MULTITURN.md")}
    if not changed <= allowed:
        raise ValueError("Pi、向量接线或其他原始源码已改变，无法沿用旧试跑。")
    return old


def prior_charge(directory, proof):
    """Link each past external request once, with its original receipt and reservation."""
    origin = Path(proof["plan"]).parent
    _, old = old_attempt(origin)
    path = directory / "prior-search-charge.json"
    linked = {**old, "phase": "prior_web_search", "originalStatus": old["status"],
              "externalRequests": 1, "evidenceDirectory": str(origin / "web-preflight")}
    post = proof.get("previousPost")
    posts = []
    seen = set()
    while post:
        post_path = Path(post["plan"]).resolve()
        if post_path in seen or freeze_files.file_hash(post_path) != post["planSha256"]:
            raise ValueError("历史 POST 计划哈希不符或出现循环引用。")
        seen.add(post_path)
        post_plan = read(post_path)
        previous_proof = post_plan.get("continuedFrom")
        if not isinstance(previous_proof, dict) or tree_hash(post_path.parent / "web-preflight") != post["webSha256"]:
            raise ValueError("历史 POST 目录或来源证明哈希不符。")
        posts.append((post, post_path.parent, previous_proof))
        post = previous_proof.get("previousPost")
    posts.reverse()
    if posts and not path.exists():
        path = posts[0][1] / path.name
    if path.exists():
        saved = read(path)
        amount = saved["chargedUsd"]
        if (saved["oldWebSha256"] != proof["webSha256"] or type(amount) not in (int, float)
                or not math.isfinite(amount) or amount < 0 or not saved["basis"].strip()):
            raise ValueError("Prior search settlement is invalid.")
        linked.update(status="operator_reconciled", estimatedUsd=amount, settlement=saved)
    else:
        linked.update(status=UNVERIFIED_402, evidenceSha256=proof["webSha256"])
    records = {PRIOR_SEARCH_ID: linked}
    for index, (post, previous_dir, previous_proof) in enumerate(posts, start=1):
        inherited = {key: records[key] for key in records}
        record = failed_post(previous_dir, inherited)
        identity = PRIOR_POST_ID if index == 1 else f"prior/post-{index}/web-preflight/search/probe"
        records[identity] = {**record, "phase": "prior_web_search", "originalStatus": record["status"],
                            "status": UNVERIFIED_POST, "evidenceSha256": post["webSha256"],
                            "externalRequests": 1, "evidenceDirectory": str(previous_dir / "web-preflight")}
    return records


def registered_unknown(config, identity, record):
    unstarted = config.get("unstartedFrom")
    if (unstarted and config.get("experimentProtocol") == protocol.UNSTARTED_PROTOCOL
            and protocol.UNSTARTED_NOTE in config["protocolDifferences"]
            and identity in unstarted["historicalUnsettled"]):
        saved = unstarted["historicalUnsettled"][identity]
        return hashlib.sha256(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()).hexdigest() == saved
    proof = config.get("searchContinuation")
    if not proof:
        return False
    if identity == PRIOR_SEARCH_ID:
        return (record["status"] == UNVERIFIED_402 and record.get("evidenceSha256") == proof["webSha256"]
                and ACCOUNTING_NOTE in config["protocolDifferences"])
    post = proof.get("previousPost")
    if not post or DECODER_NOTE not in config["protocolDifferences"]:
        return False
    links = []
    current = post
    seen = set()
    while current:
        plan_path = Path(current["plan"]).resolve()
        if plan_path in seen:
            return False
        seen.add(plan_path)
        links.append(current)
        plan = read(plan_path)
        current = plan.get("continuedFrom", {}).get("previousPost")
    links.reverse()
    for index, link in enumerate(links, start=1):
        expected = PRIOR_POST_ID if index == 1 else f"prior/post-{index}/web-preflight/search/probe"
        if identity == expected:
            return (record["status"] == UNVERIFIED_POST
                    and record.get("evidenceSha256") == link["webSha256"])
    return False
