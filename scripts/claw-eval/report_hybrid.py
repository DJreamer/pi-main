"""Report immutable hybrid evidence and mixed-currency costs without running Agents or rescoring."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
import subprocess
import zipfile

import run
from report import cost_text, payload_texts, usage_total as chat_usage_total
from report_v2 import audit_trial, injected, read
from variant_hybrid import PROTOCOLS, VARIANT

PHASES = ("learning_source_execution", "background_review", "embedding_index", "embedding_query",
    "evaluation_execution", "grading")


def usage_total(records: list[dict]) -> dict:
    normalized = [{**record, "usage": {"input": record["usage"]["inputTokens"]} if
        record["phase"] in ("embedding_index", "embedding_query") and record["usage"] is not None else record["usage"]}
        for record in records]
    summary = chat_usage_total(normalized)
    embeddings = [record for record in records if record["phase"] in ("embedding_index", "embedding_query")]
    known_cny = sum(record["estimatedCny"] or 0 for record in embeddings)
    unknown_cny = sum(record["estimatedCny"] is None for record in embeddings)
    not_sent = sum(record["status"] == "not_sent" for record in records)
    return {**summary, "requests": len(records) - not_sent, "attempts": len(records), "notSentRequests": not_sent,
        "estimatedCny": known_cny if not unknown_cny else None,
        "reportedEstimatedCny": known_cny, "unknownCnyRequests": unknown_cny,
        "upperAccountingCny": sum(record["estimatedCny"] if record["estimatedCny"] is not None else record["reservedCny"]
            for record in embeddings),
        "conversions": list({json.dumps(record["pricing"], sort_keys=True): record["pricing"] for record in embeddings}.values())}


def trial_audit(directory: Path, source: dict, frozen: dict, config: dict) -> dict:
    verified = audit_trial(directory, source, frozen, config)
    native = read(directory / "pi-result.json")
    assert native["retrieval"] == config["retrieval"] == frozen["retrieval"]
    rankings = [entry["data"] for entry in native["entries"] if entry["type"] == "custom"
        and entry.get("customType") == "evolution-v2-hybrid-ranking"]
    if native["mode"] in ("A", "B"):
        assert not rankings and not native["embeddingUsage"] and native["vectorIndex"] is None
    else:
        assert native["vectorIndex"]["id"] == frozen["vectorIndexId"]
        assert all(event["indexId"] == frozen["vectorIndexId"] for event in rankings)
        assert all(attempt["phase"] == "embedding_query" and attempt["state"] == "reported"
            for attempt in native["embeddingUsage"]), "Formal runs cannot build indexes or hide unknown costs."
        assert all(attempt["reason"] is None for attempt in native["embeddingUsage"])
    return {**verified, "rankings": rankings, "embeddingAttempts": native["embeddingUsage"],
        "indexId": (native["vectorIndex"] or {}).get("id")}


def collect(plan_path: Path) -> dict:
    return collect_registered(plan_path, PROTOCOLS, VARIANT)


def collect_registered(plan_path: Path, protocols: set[str], variant: str) -> dict:
    """Read common hybrid evidence while each report entry point keeps its own exact accepted protocol set."""
    plan = read(plan_path)
    if plan["protocol"] not in protocols or plan["coreVariant"]["id"] != variant:
        raise ValueError("Only independently registered hybrid V2 plans are accepted.")
    rows, learning, costs, audits = [], [], [], {}
    for name, batch in plan["batches"].items():
        assert run.digest(Path(batch["configuration"])) == batch["configurationSha256"]
        config, directory = read(Path(batch["configuration"])), Path(batch["runDir"])
        assert config["coreVariant"] == plan["coreVariant"] and config["retrieval"] == plan["retrieval"]
        run.validate_hybrid_config(config)
        records = read(directory / "results.json") if (directory / "results.json").exists() else []
        ledger = read(directory / "cost-ledger.json")["requests"] if (directory / "cost-ledger.json").exists() else {}
        costs.extend({**value, "identity": identity, "batch": name} for identity, value in ledger.items())
        probe = config["embeddingProbe"]
        probe_path = Path(probe["directory"]) / "cost-ledger.json"
        if probe["chargeToBatch"] and probe_path.exists() and not any(identity.startswith("wiring-probe/") for identity in ledger):
            costs.extend({**value, "identity": f"wiring-probe/{identity}", "batch": name, "purpose": "wiring_probe"}
                for identity, value in read(probe_path)["requests"].items())
        errors, declarations = [], []
        versions = read(directory / "versions.json") if (directory / "versions.json").exists() else None
        if versions:
            assert read(directory / "preregistered.json") == config
            assert versions["coreVariant"] == plan["coreVariant"]
            assert run.digest(directory / "core-variant.patch") == plan["coreVariant"]["patchSha256"]
            with zipfile.ZipFile(directory / "core-variant-source.zip") as archive:
                for relative, proof in plan["coreVariant"]["files"].items():
                    assert hashlib.sha256(archive.read(relative)).hexdigest() == proof["sha256"]
            with zipfile.ZipFile(directory / "adapter-used.zip") as archive:
                for relative, proof in versions["adapter"].items():
                    assert hashlib.sha256(archive.read(relative)).hexdigest() == proof
        for case in config["cases"]:
            project = directory / "projects" / case["taskId"]
            sources = list(project.glob("learn-*"))
            assert len(sources) <= 1, "Multiple source attempts require explicit lineage review; never choose a favorable one."
            source_dir = sources[0] if sources else None
            source = read(source_dir / "pi-result.json") if source_dir and (source_dir / "pi-result.json").exists() else None
            frozen = read(project / "snapshot/manifest.json") if (project / "snapshot/manifest.json").exists() else None
            provenance = {"passed": None, "reason": "No complete frozen manifest yet."}
            if frozen:
                try:
                    assert run.manifest(project / ".pi/evolution-v2") == frozen["memory"]
                    assert run.manifest(Path(frozen["sourceRoot"])) == frozen["sources"]
                    assert frozen["retrieval"] == config["retrieval"]
                    assert versions and all(run.digest(run.ROOT / relative) == proof["sha256"]
                        for relative, proof in plan["coreVariant"]["files"].items())
                    inspector = run.HERE / "inspect_v2.ts"
                    assert run.digest(inspector) == versions["adapter"]["inspect_v2.ts"]
                    provenance = json.loads(subprocess.check_output(["node", str(inspector), str(project / "snapshot/manifest.json")],
                        cwd=run.ROOT, text=True, encoding="utf-8", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)))
                    assert provenance["passed"] and provenance["vectorIndex"]["id"] == frozen["vectorIndexId"]
                except Exception as exc:
                    provenance = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
                    errors.append({"taskId": case["taskId"], "provenance": provenance})
            review_paths = sorted(run.freeze_files.native_path(project / ".pi/evolution-v2").glob("*/reviews/*.json"))
            reviews = [read(path) for path in review_paths]
            source_costs = [value for identity, value in ledger.items() if source_dir and identity.startswith(source_dir.name + "/")]
            learning.append({"taskId": case["taskId"], "batch": name, "runDir": str(source_dir) if source_dir else None,
                "status": read(project / "learning-status.json") if (project / "learning-status.json").exists() else None,
                "provenance": provenance, "index": source.get("vectorIndex") if source else None,
                "observations": len(source["library"]["items"]) if source and source.get("library") else None,
                "usage": usage_total(source_costs),
                "reviews": [{"file": str(path), "status": review["status"], "reason": review["reason"],
                    "requests": review["requests"], "savedIds": review["savedIds"], "reads": review["reads"],
                    "rankings": review.get("retrievals", []),
                    "rejections": [op for op in review["operations"] if not op["ok"]],
                    "decisions": [op["arguments"]["draft"]["decision"] for op in review["operations"]
                        if op["ok"] and op["name"] == "evolution_skill_manage"]} for path, review in zip(review_paths, reviews)]})
            if source:
                review_requests = source_dir / "review-provider-requests.jsonl"
                actual = [json.loads(line) for line in review_requests.read_text(encoding="utf-8").splitlines()] if review_requests.exists() else []
                try:
                    assert len(actual) == len(source["learningUsage"])
                    for request in actual:
                        payload = request["payload"]
                        assert payload["model"] == config["backgroundReview"]["modelId"]
                        assert payload["max_tokens"] == 4096 and payload["thinking"] == {"type": "disabled"}
                        expected_tools = {
                            "evolution_memory_search", "evolution_memory_view", "evolution_skills_list", "evolution_skill_view",
                            "evolution_memory_manage", "evolution_skill_manage"}
                        if plan["protocol"] == run.variant_reviewed.PROTOCOL and request.get("role") == "critique":
                            expected_tools = {"review_evidence"}
                        assert {tool["function"]["name"] for tool in payload["tools"]} == expected_tools
                except Exception as exc:
                    errors.append({"taskId": case["taskId"], "review": f"{type(exc).__name__}: {exc}"})
            for group in config["groups"]:
                matches = [record for record in records if record["taskId"] == case["taskId"] and record["group"] == group and record["trial"] == 1]
                assert len(matches) <= 1, "Never select among favorable reruns."
                record = matches[0] if matches else {"taskId": case["taskId"], "group": group, "trial": 1,
                    "status": "not_started", "score": None, "passed": None, "failure": None, "runDir": None}
                trial = Path(record["runDir"]) if record["runDir"] else None
                native = read(trial / "pi-result.json") if trial and (trial / "pi-result.json").exists() else None
                verification = {"passed": None, "reason": "Incomplete run evidence."}
                if native and source and frozen and (trial / "provider-requests.jsonl").exists():
                    try:
                        verification = trial_audit(trial, source, frozen, config)
                        declarations.append(verification["auxiliaryTools"])
                    except Exception as exc:
                        verification = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
                        errors.append({"taskId": case["taskId"], "group": group, **verification})
                selected = injected(native, payload_texts(trial / "provider-requests.jsonl")) if native else []
                reads = verification.get("reads", [])
                rankings = [entry["data"] for entry in native["entries"] if entry["type"] == "custom"
                    and entry.get("customType") == "evolution-v2-hybrid-ranking"] if native else []
                trial_costs = [value for identity, value in ledger.items() if trial and identity.startswith(trial.name + "/")]
                rows.append({**record, "batch": name, "executionStatus": record.get("executionStatus", record["status"]),
                    "automaticMemories": sum(x["kind"] == "memory" for x in selected),
                    "catalogSkills": sum(x["kind"] == "skill_catalog" for x in selected), "memories": selected,
                    "reads": reads, "rankings": rankings, "indexId": (native.get("vectorIndex") or {}).get("id") if native else None,
                    "fullSkillReads": sum(x["status"] == "ok" and x["tool"] == "evolution_skill_view"
                        and x["request"].get("path", "SKILL.md") == "SKILL.md" for x in reads),
                    "actualReadDeliveries": sum(bool(x.get("inActualRequest")) for x in reads),
                    "modelRequests": native["requests"] if native else None, "toolCalls": record.get("toolCalls", []),
                    "taskDispatches": verification.get("taskDispatches"), "taskErrors": verification.get("taskErrors"),
                    "audit": verification, "usage": usage_total(trial_costs),
                    "embeddingAttempts": native.get("embeddingUsage", []) if native else [],
                    "finalText": "\n".join(b["text"] for b in native["responses"][-1]["content"] if b["type"] == "text") if native and native["responses"] else ""})
        assert not declarations or all(item == declarations[0] for item in declarations)
        audits[name] = {"passed": False if errors else True if len(declarations) == batch["evaluationRuns"] else None,
            "auditedTrials": len(declarations), "errors": errors}
    stages = {phase: usage_total([cost for cost in costs if cost["phase"] == phase]) for phase in PHASES}
    total = usage_total(costs)
    if total["unknownUsageRequests"]:
        for audit in audits.values():
            audit["passed"] = False
            audit["errors"].append({"error": "Unknown model usage; retain reservations and stop."})
    groups = {}
    for group in ("A", "B", "C"):
        selected = [row for row in rows if row["group"] == group]
        scored = [row for row in selected if row["status"] == "scored"]
        complete = len(scored) == plan["taskCount"]
        direct = [row["usage"]["estimatedUsd"] for row in selected]
        allocated = [item["usage"]["estimatedUsd"] for item in learning] + [cost["estimatedUsd"] for cost in costs if cost.get("purpose") == "wiring_probe"] if group == "C" else [stages["learning_source_execution"]["estimatedUsd"]] if group == "B" else []
        groups[group] = {"planned": plan["taskCount"], "scored": len(scored), "passed": sum(bool(r["passed"]) for r in scored),
            "meanScore": sum(r["score"] for r in scored) / len(scored) if complete else None,
            "passRate": sum(bool(r["passed"]) for r in scored) / len(scored) if complete else None,
            "deploymentEstimateUsd": sum(direct + allocated) if all(v is not None for v in direct + allocated) else None}
    return {"plan": plan, "rows": rows, "learning": learning, "groups": groups, "stages": stages,
        "totalUsage": total, "costRecords": costs, "audits": audits, "passAt3": None, "passAll3": None,
        "evidenceComplete": all(a["passed"] is True for a in audits.values()) and all(r["status"] == "scored" for r in rows)
            and not total["unknownUsageRequests"]}


def markdown(data: dict) -> str:
    lines = ["# Pi V2 混合检索对照报告", "",
        "官方 grader、score 和 passed 规则不变；真实 Pi、只读经验工具、同题学习、向量检索及评分模型是协议差异，不是官方榜单成绩。",
        "每题学习一次，A/B/C 各一次。试跑、关键词 V2、混合 V2 分开；不计算 Pass@3、Pass^3，不声称新任务泛化收益。", "",
        "| 组 | 已评分/计划 | 通过 | 完整批次均分 | 含学习方案估算 USD |", "| --- | ---: | ---: | ---: | ---: |"]
    for group, row in data["groups"].items():
        lines.append(f"| {group} | {row['scored']}/{row['planned']} | {row['passed']} | {cost_text(row['meanScore'])} | {cost_text(row['deploymentEstimateUsd'])} |")
    lines += ["", "缺分不填零、不缩小分母。方案包含正式运行和评分；B 分摊来源执行，C 分摊来源执行、复盘及学习期间向量成本。共享来源在总账只算一次，各方案估算不能相加。", "",
        "| 任务 | 组 | 执行/评分状态 | 官方得分 | 通过 | 自动 memory / skill 目录 / 全文 | 向量请求 | USD |", "| --- | --- | --- | ---: | --- | --- | ---: | ---: |"]
    for row in data["rows"]:
        lines.append(f"| {row['taskId']} | {row['group']} | {row['executionStatus']}/{row['status']} | {cost_text(row['score'])} | {row['passed']} | {row['automaticMemories']}/{row['catalogSkills']}/{row['fullSkillReads']} | {len(row['embeddingAttempts'])} | {cost_text(row['usage']['estimatedUsd'])} |")
    lines += ["", "## 全阶段成本", "", "| 阶段 | 请求 | 输入/缓存读/缓存写/输出 token | 向量原币 CNY | 折算后总 USD |", "| --- | ---: | --- | ---: | ---: |"]
    for phase, row in data["stages"].items():
        lines.append(f"| {phase} | {row['requests']} | {row['input']}/{row['cacheRead']}/{row['cacheWrite']}/{row['output']} | {cost_text(row['estimatedCny'])} | {cost_text(row['estimatedUsd'])} |")
    total = data["totalUsage"]
    lines += ["", f"总估算 USD {cost_text(total['estimatedUsd'])}；向量原币 CNY {cost_text(total['estimatedCny'])}；未知用量 {total['unknownUsageRequests']} 次，保留后总预算占用 USD {cost_text(total['upperAccountingUsd'])}。这是目录价估算，实际账单另行核对。",
        f"向量价格、汇率和换算依据：{json.dumps(total['conversions'], ensure_ascii=False)}。",
        "单次云端接线子上限 0.001 USD，记入 HTTP 原批次总上限，仅在总账算一次；purpose=wiring_probe 可单独筛选。评分费用独立列示；模拟用户、重新观测未启用；Docker 和本地运算未折算货币。", "",
        "## 补充指标与证据", "", "comparison.json 保留关键词分数/名次、向量余弦/名次、RRF/最终名次、命中片段、索引 ID、读取版本、目录展示、自动加载和进入实际模型请求的核验。",
        "相似度、引用和读取不是正确率或收益证明。工具参数与最终回答保留供三组对照，不自动推断因果。技能归类理由、可能重复版本及被拒修改保留在 learning.reviews。",
        f"全部预定运行与审计完整：{data['evidenceComplete']}。", ""]
    for name, audit in data["audits"].items():
        lines.append(f"- {name}：审计 {audit['auditedTrials']}，状态 {audit['passed']}，问题 {audit['errors']}。")
    for item in data["learning"]:
        lines.append(f"- 学习 {item['taskId']}：候选 {item['observations']}，状态 {item['status']}，原件 {item['runDir']}。")
    for row in data["rows"]:
        if row["status"] != "scored" or row["failure"] or not row["passed"]:
            lines.append(f"- {row['taskId']}/{row['group']}：{row['status']}；原因 {row['failure']}；原件 {row['runDir']}。")
    return "\n".join([*lines, ""])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.plan.resolve())
    output = args.plan.resolve().parent / "hybrid-report"
    run.save(output / "comparison.json", data)
    (output / "REPORT.md").write_text(markdown(data), encoding="utf-8")
    fields = ["taskId", "group", "trial", "batch", "status", "executionStatus", "score", "passed", "durationMs",
        "modelRequests", "taskDispatches", "taskErrors", "automaticMemories", "catalogSkills", "fullSkillReads",
        "actualReadDeliveries", "indexId", "input", "output", "cacheRead", "cacheWrite", "estimatedCny", "estimatedUsd", "failure", "runDir"]
    with (output / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows({**row, **row["usage"]} for row in data["rows"])
    print(json.dumps({"report": str(output / "REPORT.md"), "estimatedUsd": data["totalUsage"]["estimatedUsd"],
        "estimatedCny": data["totalUsage"]["estimatedCny"], "audits": data["audits"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
