"""Run only untouched original task suffixes while preserving failed campaigns and unresolved reservations."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import time
import traceback
from uuid import uuid4

import dialogue_completion as completion
import dialogue_continuation
import dialogue_eval
import freeze_files
import novada_serp
import run
import variant_dialogue as protocol
from dialogue_backend import DialogueBackend
from report_dialogue import inspect_batch, markdown


def record_hash(record):
    return hashlib.sha256(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def pending_tasks(config, directory):
    """Never repeat a task once any project has been created, independent of its score or failure."""
    names = {case["taskId"] for case in config["cases"]}
    pending = [name for name in protocol.TASKS[6:] if name in names and not (directory / "projects" / name).exists()]
    if pending not in (list(protocol.TASKS[6:]), list(protocol.TASKS[7:])):
        raise ValueError("没有可继续的未启动任务；不会重做餐饮题或任何已有项目。")
    return pending


def retained_response(identity, receipt, directory):
    prefix = identity.split("/", 1)[0]
    if not re.fullmatch(r"(?:learn|[ABC]-1)-[0-9a-f]{8}", prefix):
        raise ValueError("历史搜索请求编号与原生运行目录不符。")
    roots = list(directory.glob(f"projects/*/{prefix}"))
    if len(roots) != 1:
        raise ValueError("历史搜索来源不唯一。")
    path = Path(receipt["responseFile"])
    if path.is_absolute() or ".." in path.parts or run.digest(roots[0] / path) != receipt["responseSha256"]:
        raise ValueError("历史搜索原始回包哈希不符。")
    return completion.read(roots[0] / path)


def malformed_search_record(identity, record, directory):
    """Bind only an evidenced successful provider job with omitted results to its retained reservation."""
    receipts = record.get("receipts", [])
    if (record.get("phase") != "web_search" or record.get("status") != "reserved_usage_unknown"
            or record.get("estimatedUsd") is not None or len(receipts) != 1
            or any(receipts[0].get(key) != value for key, value in {
                "transport": novada_serp.TRANSPORT, "endpoint": novada_serp.ENDPOINT, "method": "POST",
                "status": 200, "apiCode": 0, "scrapeCode": 200, "spiderCode": 200, "pageCode": 200,
                "outcome": "missing_organic_results"}.items())):
        raise ValueError("新未决请求不是已留证的缺失搜索结果故障；仍停止而不重跑。")
    payload = retained_response(identity, receipts[0], directory)
    page = payload["data"]["data"]["json"][0]["rest"]
    if (page.get("organic") is not None or page.get("organic_results") is not None
            or page["search_metadata"]["status"] != "Success"):
        raise ValueError("历史回包不再是已登记的缺失搜索结果。")
    return record_hash(record)


def server_failure_record(identity, record, directory):
    receipts = record.get("receipts", [])
    if (record.get("phase") != "web_search" or record.get("status") != "reserved_usage_unknown"
            or record.get("estimatedUsd") is not None or len(receipts) != 1
            or any(receipts[0].get(key) != value for key, value in {
                "transport": novada_serp.TRANSPORT, "endpoint": novada_serp.ENDPOINT, "method": "POST",
                "status": 502, "apiCode": 10000, "outcome": "http_error"}.items())):
        raise ValueError("未决请求不是已留证的 Novada 502 抓取失败。")
    payload = retained_response(identity, receipts[0], directory)
    if payload.get("code") != 10000 or payload.get("msg") != "serp capture failed" or payload.get("data", {}).get("code") != 400:
        raise ValueError("Novada 502 响应不是登记的抓取失败。")
    return record_hash(record)


def historical_unknowns(config, directory, records):
    history = dict(config.get("unstartedFrom", {}).get("historicalUnsettled", {}))
    for identity, record in records.items():
        if record["estimatedUsd"] is None:
            if identity in history:
                if history[identity] != record_hash(record):
                    raise ValueError("已登记的历史预留发生变化。")
            elif not dialogue_continuation.registered_unknown(config, identity, record):
                receipts = record.get("receipts", [])
                if len(receipts) == 1 and receipts[0].get("status") == 502:
                    history[identity] = server_failure_record(identity, record, directory)
                else:
                    history[identity] = malformed_search_record(identity, record, directory)
    return history


def parent_state(plan_path):
    plan = completion.read(plan_path)
    if plan["protocol"] == protocol.COMPLETION_PROTOCOL:
        config, directory, original, original_directory, _, _ = completion.read_prepared(plan_path)
        original_plan = Path(config["completionFrom"]["plan"])
        original_evidence = Path(config["completionFrom"]["evidenceManifest"])
        previous = []
    elif plan["protocol"] == protocol.UNSTARTED_PROTOCOL:
        config, directory, original, original_directory, original_plan, original_evidence, previous, _ = read_prepared(plan_path)
    else:
        raise ValueError("仅允许从已经登记的末三题或未启动任务计划继续。")
    if not directory.exists() or completion.read(directory / "preregistered.json") != config:
        raise ValueError("上一批次与原配置不符。")
    if not list(directory.glob("campaign-failure-*.json")):
        raise ValueError("上一批次没有已留证的中断；不创建额外尝试。")
    inspect_batch("preceding", config, directory)
    freeze_files.verify_archive(directory / "core-variant-source.zip",
                                {name: item["sha256"] for name, item in config["coreVariant"]["files"].items()})
    pending = pending_tasks(config, directory)
    records = completion.read(directory / "cost-ledger.json")["requests"]
    history = historical_unknowns(config, directory, records)
    return config, directory, original, original_directory, original_plan, original_evidence, [*previous, (config, directory)], pending, records, history


def read_prepared(plan_path):
    plan_path = plan_path.resolve()
    plan = completion.read(plan_path)
    path = plan_path.parent / "unstarted.json"
    if plan["protocol"] != protocol.UNSTARTED_PROTOCOL or run.digest(path) != plan["configurationSha256"]:
        raise ValueError("未启动任务计划的协议或配置发生变化。")
    config = completion.read(path)
    proof = config["unstartedFrom"]
    parent_plan = Path(proof["parentPlan"])
    if parent_plan == plan_path or run.digest(parent_plan) != proof["parentPlanSha256"]:
        raise ValueError("上一继续计划哈希不符。")
    parent, directory, original, original_directory, original_plan, original_evidence, previous, pending, records, history = parent_state(parent_plan)
    server_failures = {identity: saved for identity, saved in history.items()
                       if records[identity]["receipts"][0].get("status") == 502}
    evidence_path = Path(proof["parentEvidence"])
    if (run.digest(evidence_path) != proof["parentEvidenceSha256"]
            or completion.read(evidence_path) != {"directory": str(directory), "files": run.manifest(directory)}
            or proof["parentRunDir"] != str(directory) or proof["originalRunDir"] != str(original_directory)
            or proof["originalPlan"] != str(original_plan) or proof["originalEvidence"] != str(original_evidence)
            or proof["originalEvidenceSha256"] != run.digest(original_evidence)
            or proof["taskIds"] != pending or proof["historicalUnsettled"] != history or plan["taskIds"] != pending
            or proof.get("serverFailures", {}) != server_failures):
        raise ValueError("原始来源、上一中断、预留记录或未启动题目发生变化。")
    if config != protocol.unstarted_configuration(original, proof, config["coreVariant"]):
        raise ValueError("未启动任务改变了原模型、任务预算或评分条件。")
    files = config["coreVariant"]["files"]
    changed = {name for name in original["coreVariant"]["files"].keys() | files.keys()
               if original["coreVariant"]["files"].get(name) != files.get(name)}
    allowed = {"scripts/claw-eval/" + name for name in (
        "dialogue_backend.py", "test_dialogue.py", "MULTITURN.md", "run.py", "variant_dialogue.py",
        "dialogue_completion.py", "test_dialogue_completion.py", "dialogue_continuation.py",
        "dialogue_unstarted.py", "test_dialogue_unstarted.py")}
    if not changed <= allowed:
        raise ValueError("未启动任务包含未经登记的核心策略变化。")
    output = run.ROOT / ".artifacts/claw-eval/runs" / f"{plan_path.parent.name}-unstarted"
    if plan["runDir"] != str(output):
        raise ValueError("未启动任务必须使用独立结果目录。")
    ledger = run.Ledger(config, plan_path.parent / "unwritten-validation-ledger.json")
    ledger.records.update(records)
    ledger.require_settled()
    if ledger.total_upper() >= config["maxCampaignEstimatedUsd"]:
        raise ValueError("原来的总预算已用完，不会自动增加。")
    return config, output, original, original_directory, original_plan, original_evidence, previous, records


def verify(plan_path):
    config, *_ = read_prepared(plan_path)
    run.verify_versions(config)
    original = completion.read(Path(config["unstartedFrom"]["originalRunDir"]) / "preregistered.json")
    run.verified_embedding_probe(dialogue_continuation.original_config(original))
    print("未启动任务登记核验通过；已有成绩和失败均保留，不重做餐饮题，不增加总预算。")


def prepare(directory, parent_plan):
    directory, parent_plan = directory.resolve(), parent_plan.resolve()
    output = run.ROOT / ".artifacts/claw-eval/runs" / f"{directory.name}-unstarted"
    if directory.exists() or output.exists():
        raise FileExistsError("计划及结果目录必须全新。")
    _, parent_directory, original, original_directory, original_plan, original_evidence, _, pending, records, history = parent_state(parent_plan)
    directory.mkdir(parents=True)
    evidence = directory / "parent-evidence.json"
    run.save(evidence, {"directory": str(parent_directory), "files": run.manifest(parent_directory)})
    proof = {"parentPlan": str(parent_plan), "parentPlanSha256": run.digest(parent_plan),
             "parentRunDir": str(parent_directory), "parentEvidence": str(evidence), "parentEvidenceSha256": run.digest(evidence),
             "originalPlan": str(original_plan), "originalRunDir": str(original_directory),
             "originalEvidence": str(original_evidence), "originalEvidenceSha256": run.digest(original_evidence),
             "taskIds": pending, "historicalUnsettled": history}
    servers = {identity: saved for identity, saved in history.items()
               if records[identity]["receipts"][0].get("status") == 502}
    if servers:
        proof["serverFailures"] = servers
    config = protocol.unstarted_configuration(original, proof, protocol.create_unstarted_variant(run.ROOT))
    path = directory / "unstarted.json"
    run.save(path, config)
    run.save(directory / "plan.json", {"protocol": protocol.UNSTARTED_PROTOCOL, "taskIds": pending,
        "configurationSha256": run.digest(path), "runDir": str(output), "executionStarted": False})
    verify(directory / "plan.json")
    report(directory / "plan.json")
    return directory


def execute(plan_path):
    verify(plan_path)
    config, output, original, _, original_plan, _, _, records = read_prepared(plan_path)
    if output.exists():
        raise FileExistsError("已有记录，不会自动重跑。")
    tariff, _ = dialogue_eval.probe_records(original_plan, original)
    key = run.credentials()
    backend = DialogueBackend(config, key, tariff)
    backend.web_probe_records = records
    try:
        run.campaign(config, output, key, backend=backend)
    except BaseException:
        if output.exists():
            run.save(output / f"campaign-failure-{uuid4().hex[:8]}.json", {"at": time.time(), "traceback": traceback.format_exc()})
        raise
    finally:
        report(plan_path)


def report(plan_path):
    config, output, original, original_directory, _, _, previous, records = read_prepared(plan_path)
    batches = []
    old = inspect_batch("original-five", original, original_directory)
    old["rows"] = [row for row in old["rows"] if row["task"] in protocol.TASKS[:5]]
    old["costs"] = {}
    batches.append(("原版已完成五题", old))
    for index, (prior, directory) in enumerate(previous, start=1):
        batch = inspect_batch(f"retained-{index}", prior, directory)
        batch["rows"] = [row for row in batch["rows"] if (directory / "projects" / row["task"]).exists()]
        batch["costs"] = {}
        batches.append((f"保留的中断批次 {index}", batch))
    current = inspect_batch("never-started", config, output)
    batches.append(("独立继续的未启动任务", current))
    if (output / "cost-ledger.json").exists():
        saved = completion.read(output / "cost-ledger.json")["requests"]
        if any(saved.get(identity) != record for identity, record in records.items()):
            raise ValueError("继续账本遗漏或改写了过去的请求。")
    folder = plan_path.parent / "report"
    folder.mkdir(exist_ok=True)
    run.save(folder / "comparison.json", {"batches": {batch["stage"]: batch for _, batch in batches},
        "protocolAmendment": protocol.UNSTARTED_NOTE, "historicalUnsettled": config["unstartedFrom"]["historicalUnsettled"],
        "previousCampaigns": [str(directory) for _, directory in previous]})
    lines = ["# 原记录、基础设施中断与未启动任务", "",
        "餐饮题两次学习均发生基础设施故障，没有完整可冻结来源，正式成绩留空；不按零分或成功处理。"
        "此后只启动此前没有项目目录的无障碍设计、库存管理任务，不重做已经开始的任何题目。", ""]
    for title, batch in batches:
        lines.extend([*markdown(title, batch), ""])
    lines.extend(["不同接线版本分开列出。官方 grader、模型、评分公式和主任务规则均沿用原登记。"
        "费用表只列最新批次的累计账本，包含全部旧记录和失败预留，不额外重复相加。"
        "没有进行 Pass@3、Pass^3 估算，不能称为原八题无基础设施失败的完整实验。", ""])
    path = folder / "REPORT.md"
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "verify", "run", "report"))
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--from-plan", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        if args.output is None or args.from_plan is None:
            parser.error("prepare requires --output and --from-plan")
        print(prepare(args.output, args.from_plan))
    elif args.plan is None:
        parser.error("--plan is required")
    elif args.command == "verify":
        verify(args.plan.resolve())
    elif args.command == "run":
        execute(args.plan.resolve())
    else:
        print(report(args.plan.resolve()))
