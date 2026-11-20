"""Audit and report saved V2 attempts without model requests, Docker operations or rescoring."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
import subprocess
import zipfile

import run
from audit import verify_tool_execution
from report import cost_text, payload_texts, request_texts, usage_total
from variant_v2 import PROTOCOLS, VARIANT

READ_TOOLS = {"evolution_memory_search", "evolution_memory_view", "evolution_skills_list", "evolution_skill_view"}


def read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def injected(native: dict, texts: list[str]) -> list[dict]:
    found = []
    for entry in native["entries"]:
        if entry["type"] != "custom" or entry.get("customType") != "evolution-v2-retrieval":
            continue
        data = entry["data"]
        for kind, field, content in (("memory", "selectedMemoryIds", "memoryContent"),
                                     ("skill_catalog", "catalogIds", "catalogContent")):
            found.extend({"kind": kind, "id": identity, "snapshotHead": data["snapshotHead"],
                          "inActualRequest": bool(data[content]) and any(data[content] in text for text in texts)}
                         for identity in data.get(field, []))
    return found


def audit_trial(directory: Path, source: dict, frozen: dict, config: dict) -> dict:
    native, envelope = read(directory / "pi-result.json"), read(directory / "agent-input.json")
    assert envelope["engine"] == native["engine"] == "hermes-v2"
    assert native["scope"] == source["scope"] == frozen["scope"]
    assert not native["errors"] and native["queue"] is None
    requests = [json.loads(line)["payload"] for line in
                (directory / "provider-requests.jsonl").read_text(encoding="utf-8").splitlines()]
    assert len(requests) == native["requests"]
    auxiliary = {tool["name"]: tool for tool in native["auxiliaryTools"]}
    assert set(auxiliary) == READ_TOOLS
    declared = {tool["name"]: tool for tool in envelope["tools"]}
    assert not set(declared) & READ_TOOLS
    declared.update(auxiliary)
    for request in requests:
        assert request["model"] == config["modelId"] and request["thinking"] == {"type": "disabled"}
        assert request["max_tokens"] <= config["maxOutputTokens"]
        actual = {tool["function"]["name"]: tool["function"] for tool in request["tools"]}
        assert set(actual) == set(declared)
        for name, tool in actual.items():
            assert tool["parameters"] == declared[name]["input_schema"]
            assert tool["description"] == declared[name]["description"]
    texts = payload_texts(directory / "provider-requests.jsonl")
    snapshots = [entry["data"] for entry in native["entries"]
                 if entry["type"] == "custom" and entry.get("customType") == "evolution-v2-snapshot"]
    if envelope["mode"] in ("A", "B"):
        assert not injected(native, texts)
        assert all(not item["items"] and item["head"] is None for item in snapshots)
    if envelope["mode"] == "A":
        assert not any("<evolution-v2-" in text or "<learning-trajectories>" in text for text in texts)
    if envelope["mode"] == "B":
        assert all(envelope["history"] in request_texts(request) for request in requests)
    if envelope["mode"] == "C":
        for entry in native["entries"]:
            if entry["type"] == "custom" and entry.get("customType") == "evolution-v2-retrieval":
                for field in ("memoryContent", "catalogContent"):
                    assert all(not entry["data"][field] or any(entry["data"][field] in text for text in request_texts(request))
                               for request in requests), "V2 reference changed during the tool loop."
    trace = [json.loads(line) for line in (directory / "claw-trace.jsonl").read_text(encoding="utf-8").splitlines()]
    dispatches = [entry for entry in trace if entry["type"] == "tool_dispatch"]
    task_native = {
        "responses": [{**response, "content": [block for block in response["content"]
                        if block["type"] != "toolCall" or block["name"] not in READ_TOOLS]}
                      for response in native["responses"]],
        "entries": [entry for entry in native["entries"] if not (
            entry["type"] == "message" and entry["message"]["role"] == "toolResult"
            and entry["message"]["toolName"] in READ_TOOLS)],
    }
    protected = [entry["data"] for entry in native["entries"] if entry["type"] == "custom"
                 and entry.get("customType") == "evolution-v2-task-blocked"] if config.get("experimentProtocol") == run.variant_reviewed.PROTOCOL else []
    assert len({item["id"] for item in protected}) == len(protected)
    blocked = {item["id"]: item for item in protected}
    rejected = verify_tool_execution(task_native, dispatches, blocked=blocked)
    reads = [dict(entry["data"]) for entry in native["entries"]
             if entry["type"] == "custom" and entry.get("customType") == "evolution-v2-read"]
    calls = [block for response in native["responses"] for block in response["content"]
             if block["type"] == "toolCall" and block["name"] in READ_TOOLS]
    results = {entry["message"]["toolCallId"]: entry["message"] for entry in native["entries"]
               if entry["type"] == "message" and entry["message"]["role"] == "toolResult"}
    assert len({event["toolCallId"] for event in reads}) == len(reads)
    for call in calls:
        matches = [event for event in reads if event["toolCallId"] == call["id"]]
        result = results[call["id"]]
        if not matches:
            if call["id"] in blocked:
                item = blocked[call["id"]]
                assert item["tool"] == call["name"] and item["arguments"] == call["arguments"]
                assert result["isError"] and result["content"] == [{"type": "text", "text": item["reason"]}]
                continue
            assert result["isError"] and any("output token limit" in block.get("text", "")
                                            for block in result["content"]), "Unexplained helper non-execution."
            continue
        event = matches[0]
        assert event["tool"] == call["name"] and event["request"] == call["arguments"]
        returned = "\n".join(block["text"] for block in result["content"] if block["type"] == "text")
        assert json.loads(returned)["status"] == event["status"]
        assert result["isError"] == (event["status"] == "error")
        if envelope["mode"] in ("A", "B") and event["status"] == "ok":
            assert not event["ids"]
        event["inActualRequest"] = any(returned in text for text in texts)
    return {"passed": True, "taskDispatches": len(dispatches), "piRejectedTaskCalls": rejected,
            "taskErrors": sum(message["isError"] for message in results.values()
                              if message["toolName"] not in READ_TOOLS),
            "helperErrors": sum(message["isError"] for message in results.values()
                                if message["toolName"] in READ_TOOLS),
            "reads": reads, "auxiliaryTools": auxiliary}


def collect(plan_path: Path) -> dict:
    plan = read(plan_path)
    if plan["protocol"] not in PROTOCOLS or plan["coreVariant"]["id"] != VARIANT:
        raise ValueError("Only separately registered V2 plans are accepted.")
    rows, learning, costs, audits = [], [], [], {}
    for name, batch in plan["batches"].items():
        assert run.digest(Path(batch["configuration"])) == batch["configurationSha256"]
        config, directory = read(Path(batch["configuration"])), Path(batch["runDir"])
        assert config["coreVariant"] == plan["coreVariant"]
        records = read(directory / "results.json") if (directory / "results.json").exists() else []
        ledger = read(directory / "cost-ledger.json")["requests"] if (directory / "cost-ledger.json").exists() else {}
        costs.extend(ledger.values())
        if (directory / "preregistered.json").exists():
            assert read(directory / "preregistered.json") == config
            versions = read(directory / "versions.json")
            assert versions["coreVariant"] == plan["coreVariant"]
            assert run.digest(directory / "core-variant.patch") == plan["coreVariant"]["patchSha256"]
            with zipfile.ZipFile(directory / "core-variant-source.zip") as archive:
                for relative, proof in plan["coreVariant"]["files"].items():
                    assert hashlib.sha256(archive.read(relative)).hexdigest() == proof["sha256"]
            with zipfile.ZipFile(directory / "adapter-used.zip") as archive:
                for filename in ("run.py", "pi-bridge.ts", "protocol.ts", "variant_v2.py"):
                    assert hashlib.sha256(archive.read(filename)).hexdigest() == versions["adapter"][filename]
        declarations, errors = [], []
        for case in config["cases"]:
            project = directory / "projects" / case["taskId"]
            sources = list(project.glob("learn-*"))
            assert len(sources) <= 1, "Multiple learning attempts need explicit lineage review."
            source_dir = sources[0] if sources else None
            source = read(source_dir / "pi-result.json") if source_dir and (source_dir / "pi-result.json").exists() else None
            frozen = read(project / "snapshot/manifest.json") if (project / "snapshot/manifest.json").exists() else None
            if frozen:
                assert run.manifest(project / ".pi/evolution-v2") == frozen["memory"]
                assert run.manifest(Path(frozen["sourceRoot"])) == frozen["sources"]
                try:
                    assert all(run.digest(run.ROOT / relative) == proof["sha256"]
                               for relative, proof in plan["coreVariant"]["files"].items()), \
                        "Current verifier sources differ from the executed V2 archive."
                    inspector = run.HERE / "inspect_v2.ts"
                    assert run.digest(inspector) == versions["adapter"]["inspect_v2.ts"]
                    checked = subprocess.check_output(
                        ["node", str(inspector), str(project / "snapshot/manifest.json")],
                        cwd=run.ROOT, text=True, encoding="utf-8",
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    provenance = json.loads(checked)
                    assert provenance["passed"]
                except Exception as exc:
                    provenance = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
                    errors.append({"taskId": case["taskId"], "provenance": provenance})
            else:
                provenance = {"passed": None, "reason": "No frozen source manifest yet."}
            review_files = sorted((project / ".pi/evolution-v2").glob("*/reviews/*.json"))
            reviews = [read(path) for path in review_files]
            learning.append({
                "taskId": case["taskId"], "batch": name, "runDir": str(source_dir) if source_dir else None,
                "status": read(project / "learning-status.json") if (project / "learning-status.json").exists() else None,
                "observations": len(source["library"]["items"]) if source else None,
                "provenance": provenance,
                "reviews": [{"file": str(path), "status": review["status"], "reason": review["reason"],
                    "requests": review["requests"], "savedIds": review["savedIds"],
                    "rejections": [op for op in review["operations"] if not op["ok"]],
                    "decisions": [op["arguments"]["draft"]["decision"] for op in review["operations"]
                                  if op["ok"] and op["name"] == "evolution_skill_manage"]}
                    for path, review in zip(review_files, reviews)],
                "usage": usage_total([v for k, v in ledger.items() if source_dir and k.startswith(source_dir.name + "/")]),
            })
            if source:
                review_path = source_dir / "review-provider-requests.jsonl"
                actual_reviews = [json.loads(line)["payload"] for line in review_path.read_text(encoding="utf-8").splitlines()] \
                    if review_path.exists() else []
                try:
                    assert len(actual_reviews) == len(source["learningUsage"])
                    for payload in actual_reviews:
                        assert payload["model"] == config["backgroundReview"]["modelId"]
                        assert payload["max_tokens"] == 4096 and payload["temperature"] == 0
                        assert payload["thinking"] == {"type": "disabled"}
                        assert {tool["function"]["name"] for tool in payload["tools"]} == READ_TOOLS | {
                            "evolution_memory_manage", "evolution_skill_manage",
                        }, "Review exposed a task tool."
                except Exception as exc:
                    errors.append({"taskId": case["taskId"], "reviewAudit": f"{type(exc).__name__}: {exc}"})
            for group in config["groups"]:
                matches = [r for r in records if r["taskId"] == case["taskId"] and r["group"] == group and r["trial"] == 1]
                assert len(matches) <= 1, "Never choose favorable retries."
                record = matches[0] if matches else {"taskId": case["taskId"], "group": group, "trial": 1,
                    "status": "not_started", "score": None, "passed": None, "failure": None, "runDir": None}
                trial = Path(record["runDir"]) if record["runDir"] else None
                native = read(trial / "pi-result.json") if trial and (trial / "pi-result.json").exists() else None
                verification = {"passed": None, "reason": "Incomplete run evidence."}
                if native and source and frozen and (trial / "provider-requests.jsonl").exists():
                    try:
                        verification = audit_trial(trial, source, frozen, config)
                        declarations.append(verification["auxiliaryTools"])
                    except Exception as exc:
                        verification = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
                        errors.append({"taskId": case["taskId"], "group": group, **verification})
                selected = injected(native, payload_texts(trial / "provider-requests.jsonl")) if native else []
                reads = verification.get("reads", [])
                rows.append({**record, "batch": name, "executionStatus": record.get("executionStatus", record["status"]),
                    "memories": selected, "automaticMemories": sum(x["kind"] == "memory" for x in selected),
                    "catalogSkills": sum(x["kind"] == "skill_catalog" for x in selected), "reads": reads,
                    "fullSkillReads": sum(x["status"] == "ok" and x["tool"] == "evolution_skill_view"
                                         and x["request"].get("path", "SKILL.md") == "SKILL.md" for x in reads),
                    "actualReadDeliveries": sum(bool(x.get("inActualRequest")) for x in reads),
                    "modelRequests": native["requests"] if native else None, "toolCalls": record.get("toolCalls", []),
                    "taskDispatches": verification.get("taskDispatches"), "taskErrors": verification.get("taskErrors"),
                    "helperErrors": verification.get("helperErrors"), "audit": verification,
                    "usage": usage_total([v for k, v in ledger.items() if trial and k.startswith(trial.name + "/")]),
                    "finalText": "\n".join(b["text"] for b in native["responses"][-1]["content"] if b["type"] == "text")
                        if native and native["responses"] else ""})
        assert not declarations or all(d == declarations[0] for d in declarations), "Helper definitions differ between groups."
        audits[name] = {"passed": False if errors else True if len(declarations) == batch["evaluationRuns"] else None,
                        "errors": errors, "auditedTrials": len(declarations)}
    total_usage = usage_total(costs)
    if total_usage["unknownUsageRequests"]:
        for verification in audits.values():
            verification["passed"] = False
            verification["errors"].append({"error": "Model usage is incomplete; retain the cost reservation."})
    stages = {phase: usage_total([v for v in costs if v["phase"] == phase])
              for phase in ("learning_source_execution", "background_review", "evaluation_execution", "grading")}
    groups = {}
    for group in ("A", "B", "C"):
        selected = [row for row in rows if row["group"] == group]
        scored = [row for row in selected if row["status"] == "scored"]
        allocated = [stages["learning_source_execution"]["estimatedUsd"] if group in ("B", "C") else 0,
                     stages["background_review"]["estimatedUsd"] if group == "C" else 0]
        direct = [row["usage"]["estimatedUsd"] for row in selected]
        groups[group] = {"planned": plan["taskCount"], "scored": len(scored), "passed": sum(bool(r["passed"]) for r in scored),
            "meanScore": sum(r["score"] for r in scored) / len(scored) if len(scored) == plan["taskCount"] else None,
            "passRate": sum(bool(r["passed"]) for r in scored) / len(scored) if len(scored) == plan["taskCount"] else None,
            "automaticMemories": sum(r["automaticMemories"] for r in selected),
            "catalogSkills": sum(r["catalogSkills"] for r in selected), "fullSkillReads": sum(r["fullSkillReads"] for r in selected),
            "deploymentEstimateUsd": sum(direct + allocated) if all(v is not None for v in direct + allocated) else None}
    return {"plan": plan, "rows": rows, "learning": learning, "groups": groups, "audits": audits,
            "stages": stages, "totalUsage": total_usage, "passAt3": None, "passAll3": None,
            "evidenceComplete": all(item["passed"] is True for item in audits.values())
                and all(row["status"] == "scored" for row in rows) and not total_usage["unknownUsageRequests"]}


def markdown(data: dict) -> str:
    lines = ["# Pi 自进化 V2：skill＋memory 对照报告", "",
        "官方任务 grader、评分维度、公式和通过规则保持原样。Pi、辅助经验工具、同模型 Flash 评分属于协议差异，结果不是官方榜单成绩。",
        "每题同题学习一次，冻结后 A/B/C 各一次，从空库开始。试跑、V1 和正式十题分别报告，不计算 Pass@3、Pass^3 或泛化收益。", "",
        "| 组 | 已评分/计划 | 通过 | 均分 | 自动 memory | skill 目录 | skill 全文读取 | 含学习方案估算美元 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    for group, row in data["groups"].items():
        lines.append(f"| {group} | {row['scored']}/{row['planned']} | {row['passed']} | {cost_text(row['meanScore'])} | {row['automaticMemories']} | {row['catalogSkills']} | {row['fullSkillReads']} | {cost_text(row['deploymentEstimateUsd'])} |")
    lines += ["", "目录展示、全文读取和进入后续模型请求分别计数，均不等于收益或因果证明。缺分不填零、不缩小分母。", "",
        "| 任务 | 组 | 执行/评分状态 | 官方得分 | 通过 | 模型请求 | skill 全文读取 | 估算美元 |",
        "| --- | --- | --- | ---: | --- | ---: | ---: | ---: |"]
    for row in data["rows"]:
        lines.append(f"| {row['taskId']} | {row['group']} | {row['executionStatus']}/{row['status']} | {cost_text(row['score'])} | {row['passed']} | {row['modelRequests']} | {row['fullSkillReads']} | {cost_text(row['usage']['estimatedUsd'])} |")
    lines += ["", "## 全阶段成本", "", "| 阶段 | 请求 | 输入/缓存读/缓存写/输出 token | 估算美元 |", "| --- | ---: | --- | ---: |"]
    for phase, row in data["stages"].items():
        lines.append(f"| {phase} | {row['requests']} | {row['input']}/{row['cacheRead']}/{row['cacheWrite']}/{row['output']} | {cost_text(row['estimatedUsd'])} |")
    lines += ["", f"本轮总估算美元 {cost_text(data['totalUsage']['estimatedUsd'])}，未知用量 {data['totalUsage']['unknownUsageRequests']} 次。未知用量保留预留额，不计为零；这是目录价估算，不是账单。",
        "总账的共享来源只计一次；B 分摊来源执行，C 再分摊复盘，方案费用不能相加。向量模型、模拟用户和重新观测未启用；Docker/本地计算未折算货币。", "",
        "## 审计", "", f"全部预定运行、来源与计费证据完整：{data['evidenceComplete']}。这不等于证明效果或因果。", ""]
    for name, verification in data["audits"].items():
        lines.append(f"- {name}：通过状态 {verification['passed']}，核验运行 {verification['auditedTrials']}，问题 {verification['errors']}。")
    lines += ["",
        "## 学习、审计与失败", ""]
    for source in data["learning"]:
        lines.append(f"- {source['taskId']}：候选 {source['observations']}；状态 {source['status']}；原件 {source['runDir']}。")
        for review in source["reviews"]:
            lines.append(f"  - 复盘 {review['status']}，请求 {review['requests']}，被拒操作 {len(review['rejections'])}；原因 {review['reason']}。分类理由见 comparison.json。")
    for row in data["rows"]:
        if row["failure"] or row["status"] != "scored" or not row["passed"]:
            lines.append(f"- {row['taskId']}/{row['group']}：{row['executionStatus']}/{row['status']}，原因 {row['failure']}；原件 {row['runDir']}。")
    lines += ["", "comparison.json 保留实际工具参数、最终回答、经验版本、分类理由、被拒操作和审计结果。需要同时比较三组行为、产物、官方分数与全部成本。", ""]
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.plan.resolve())
    output = args.plan.resolve().parent / "report"
    run.save(output / "comparison.json", data)
    (output / "REPORT.md").write_text(markdown(data), encoding="utf-8")
    fields = ["taskId", "group", "trial", "batch", "status", "executionStatus", "score", "passed", "durationMs",
              "modelRequests", "taskDispatches", "taskErrors", "helperErrors", "automaticMemories", "catalogSkills", "fullSkillReads", "actualReadDeliveries",
              "input", "cacheRead", "cacheWrite", "output", "estimatedUsd", "failure", "runDir"]
    with (output / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows({**row, **row["usage"]} for row in data["rows"])
    print(json.dumps({"report": str(output / "REPORT.md"), "estimatedUsd": data["totalUsage"]["estimatedUsd"],
                      "audits": data["audits"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
