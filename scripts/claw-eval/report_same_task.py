"""Combine the two seen-task batches without model calls, rescoring or dropping failures."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
import zipfile

import run
from audit import audit
from report import cost_text, payload_texts, report, selected_memories, usage_total
from report_sandbox import sandbox_audit


def read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def collect(plan_path: Path) -> dict:
    """Keep every planned row, original execution status, official score and all-stage costs."""
    plan = read(plan_path)
    if plan["protocol"] not in ("same-task-10-v1", "same-task-10-no-extraction-character-limit-v1"):
        raise ValueError("This report only accepts the ten-task seen-task protocol.")
    rows, sources, requests, audits = [], [], [], {}
    resumes = []
    group_requests = {group: [] for group in ("A", "B", "C")}
    for name, batch in plan["batches"].items():
        directory = Path(batch["runDir"])
        config_path = Path(batch["configuration"])
        if run.digest(config_path) != batch["configurationSha256"]:
            raise ValueError("Prepared configuration changed; preserve the original plan.")
        config = read(config_path)
        variant = plan.get("coreVariant")
        if config.get("coreVariant") != variant:
            raise ValueError("Baseline and tuning configurations cannot be pooled in one plan.")
        if (directory / "preregistered.json").exists() and read(directory / "preregistered.json") != config:
            raise ValueError("Executed configuration differs from the prepared configuration.")
        if variant and (directory / "versions.json").exists():
            if read(directory / "versions.json").get("coreVariant") != variant:
                raise ValueError("Executed tuning variant differs from its registered source hashes.")
            if run.digest(directory / "core-variant.patch") != variant["patchSha256"]:
                raise ValueError("Archived tuning patch changed.")
            with zipfile.ZipFile(directory / "core-variant-source.zip") as archive:
                for relative, proof in variant["files"].items():
                    if hashlib.sha256(archive.read(relative)).hexdigest() != proof["sha256"]:
                        raise ValueError("Archived tuning source changed.")
        records = read(directory / "results.json") if (directory / "results.json").exists() else []
        ledger = read(directory / "cost-ledger.json")["requests"] if (directory / "cost-ledger.json").exists() else {}
        requests.extend(ledger.values())
        for path in sorted(directory.glob("resume-*.json")):
            record = read(path)
            verified = {"passed": False, "error": None}
            try:
                archive_path = Path(record["adapterArchive"])
                assert archive_path.resolve().parent == directory.resolve(), "Resume archive is outside this campaign."
                assert run.digest(archive_path) == record["adapterArchiveSha256"], "Resume archive changed."
                with zipfile.ZipFile(archive_path) as archive:
                    for filename in ("run.py", "sandbox_eval.py", "pi-bridge.ts"):
                        assert hashlib.sha256(archive.read(filename)).hexdigest() == record["versions"]["adapter"][filename], "Resumed adapter differs from its archived version."
                verified["passed"] = True
            except Exception as exc:
                verified["error"] = f"{type(exc).__name__}: {exc}"
            resumes.append({
                "batch": name, "recordFile": str(path), "recordSha256": run.digest(path),
                "adapterVerification": verified, **record,
            })
        for case in config["cases"]:
            project = directory / "projects" / case["taskId"]
            learning = list(project.glob("learn-*"))
            if len(learning) > 1:
                raise ValueError("Multiple learning attempts; never select a favorable source.")
            source_dir = learning[0] if learning else None
            source = read(source_dir / "pi-result.json") if source_dir and (source_dir / "pi-result.json").exists() else None
            status_path = project / "learning-status.json"
            sources.append({
                "taskId": case["taskId"], "batch": name,
                "runDir": str(source_dir) if source_dir else None,
                "status": read(status_path) if status_path.exists() else {"executionStatus": "not_finished"},
                "observations": len(source["library"]["items"]) if source else None,
                "queue": source["queue"] if source else None,
                "usage": usage_total([value for key, value in ledger.items() if source_dir and key.startswith(source_dir.name + "/")]),
            })
            for group in config["groups"]:
                matches = [record for record in records if record["taskId"] == case["taskId"] and record["group"] == group and record["trial"] == 1]
                if len(matches) > 1:
                    raise ValueError("Multiple evaluation attempts; explicit lineage review is required.")
                record = matches[0] if matches else {
                    "taskId": case["taskId"], "group": group, "trial": 1,
                    "status": "not_started", "score": None, "passed": None,
                    "runDir": None, "failure": None,
                }
                trial_dir = Path(record["runDir"]) if record["runDir"] else None
                native = read(trial_dir / "pi-result.json") if trial_dir and (trial_dir / "pi-result.json").exists() else None
                trace = [json.loads(line) for line in (trial_dir / "claw-trace.jsonl").read_text(encoding="utf-8").splitlines()] if trial_dir and (trial_dir / "claw-trace.jsonl").exists() else []
                dispatches = [event for event in trace if event["type"] == "tool_dispatch"]
                costs = [value for key, value in ledger.items() if trial_dir and key.startswith(trial_dir.name + "/")]
                group_requests[group].extend(costs)
                memories = selected_memories(native, payload_texts(trial_dir / "provider-requests.jsonl")) if native else []
                rows.append({
                    **record, "batch": name,
                    "executionStatus": record.get("executionStatus", record["status"]),
                    "memories": memories, "memoryHits": len(memories),
                    "modelRequests": native["requests"] if native else None,
                    "scopeMatchesLearning": native["scope"] == source["scope"] if native and source else None,
                    "toolDispatches": len(dispatches),
                    "toolErrors": sum(event["response_status"] >= 400 for event in dispatches),
                    "usage": usage_total(costs),
                    "executionUsage": usage_total([value for value in costs if value["phase"] == "evaluation_execution"]),
                    "gradingUsage": usage_total([value for value in costs if value["phase"] == "grading"]),
                })
        if len(records) == batch["evaluationRuns"] and all((Path(row["runDir"]) / "provider-requests.jsonl").exists() for row in records):
            try:
                if name == "sandbox":
                    # This audit reads existing evidence; it does not run Docker or any grader.
                    audits[name] = sandbox_audit(directory, report(directory))
                else:
                    audits[name] = audit(directory, require_scored=False)
            except Exception as exc:
                audits[name] = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
        else:
            audits[name] = {"passed": None, "reason": "Run or model-request evidence is incomplete; no clean-audit claim."}
    stages = {
        phase: usage_total([value for value in requests if value["phase"] == phase])
        for phase in ("learning_source_execution", "learning_and_comparison", "evaluation_execution", "grading")
    }
    summaries = {}
    source_usd = stages["learning_source_execution"]["estimatedUsd"]
    extraction_usd = stages["learning_and_comparison"]["estimatedUsd"]
    for group in ("A", "B", "C"):
        group_rows = [row for row in rows if row["group"] == group]
        scored = [row for row in group_rows if row["status"] == "scored"]
        direct = usage_total(group_requests[group])
        allocated_source = source_usd if group in ("B", "C") else 0
        allocated_extraction = extraction_usd if group == "C" else 0
        amounts = (direct["estimatedUsd"], allocated_source, allocated_extraction)
        complete = len(scored) == plan["taskCount"]
        summaries[group] = {
            "planned": plan["taskCount"], "started": sum(row["status"] != "not_started" for row in group_rows),
            "scored": len(scored), "passed": sum(bool(row["passed"]) for row in scored),
            "meanScore": sum(row["score"] for row in scored) / len(scored) if complete else None,
            "passRate": sum(bool(row["passed"]) for row in scored) / len(scored) if complete else None,
            "agentLimitFailures": sum(row["executionStatus"] == "agent_limit_failure" for row in group_rows),
            "memoryHits": sum(row["memoryHits"] for row in group_rows),
            "directUsage": direct, "allocatedSourceUsd": allocated_source,
            "allocatedExtractionUsd": allocated_extraction,
            "deploymentEstimateUsd": sum(amounts) if all(value is not None for value in amounts) else None,
        }
    return {
        "plan": plan, "rows": rows, "learning": sources, "audits": audits,
        "resumes": resumes,
        "stages": stages, "totalUsage": usage_total(requests), "groups": summaries,
        "passAt3": None, "passAll3": None,
        "interpretation": "Seen-task single-trial diagnostic only. Missing scores remain null; no favorable replay, silent zero, generalization or significance claim.",
    }


def markdown(data: dict) -> str:
    lines = [
        "# Pi 自进化 V1：十题同题学习对照" + ("（取消提取字符上限的调优版）" if data["plan"].get("coreVariant") else ""), "",
        "每题真实学习一次，冻结后重置环境，A/B/C 各一次。学习可包含 Agent 自己生成的解法；本轮测已见任务的复用，不能证明新任务泛化或作为官方榜单成绩。", "",
        "官方任务 grader、维度、公式和 0.75 通过阈值不改。主执行及学习为 deepseek-flash，需要 LLM 的评分也用 Flash，存在同模型评分偏差。单次不报告 Pass@3、Pass^3、置信区间或显著性。", "",
        "| 组 | 已评分/计划 | 通过 | 均分 | 单次通过率 | Agent 超限 | 回注条目 | 含学习方案估算美元 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    if data["plan"].get("coreVariant"):
        variant = data["plan"]["coreVariant"]
        lines[2:2] = [
            f"本批为独立调优版本 `{variant['id']}`，基于 `{variant['baseCommit']}`，源码补丁 SHA-256 `{variant['patchSha256']}`。重新学习并独立评测，未覆盖或混入原 V1 基线成绩。", "",
        ]
    for group, item in data["groups"].items():
        lines.append(f"| {group} | {item['scored']}/{item['planned']} | {item['passed']} | {cost_text(item['meanScore'])} | {cost_text(item['passRate'])} | {item['agentLimitFailures']} | {item['memoryHits']} | {cost_text(item['deploymentEstimateUsd'])} |")
    lines += ["", "缺分时均分与通过率留空，不缩小分母。Agent 超限后的已有产物仍按官方 grader 评分，原执行失败状态同时保留；评分和基础设施故障不伪造零分。", "", "| 任务 | 组 | 执行/评分状态 | 官方分数 | 通过 | 工具/错误 | 回注 | 估算美元 |", "| --- | --- | --- | ---: | --- | ---: | ---: | ---: |"]
    for row in data["rows"]:
        lines.append(f"| {row['taskId']} | {row['group']} | {row['executionStatus']}/{row['status']} | {cost_text(row['score'])} | {row['passed']} | {row['toolDispatches']}/{row['toolErrors']} | {row['memoryHits']} | {cost_text(row['usage']['estimatedUsd'])} |")
    lines += ["", "## 全阶段成本", "", "| 阶段 | 请求 | 输入/缓存读/缓存写/输出 token | 估算美元 |", "| --- | ---: | --- | ---: |"]
    for phase, usage in data["stages"].items():
        lines.append(f"| {phase} | {usage['requests']} | {usage['input']}/{usage['cacheRead']}/{usage['cacheWrite']}/{usage['output']} | {cost_text(usage['estimatedUsd'])} |")
    total = data["totalUsage"]
    lines += ["", f"本轮总估算 ${cost_text(total['estimatedUsd'])}，未知用量 {total['unknownUsageRequests']} 次，含未知预留额 ${total['upperAccountingUsd']:.6f}。按预注册峰值目录价估算，不是供应商账单。学习来源总账计一次；B 分摊来源执行，C 再加提取/比较，方案费用不能相加当作总支出。", "", "模拟用户、重新观测和外部业务 API 未启用。Docker 构建、CPU 与存储未折算货币；时间戳和文件原件保留。", "", "## 学习、审计与失败", ""]
    for source in data["learning"]:
        lines.append(f"- {source['taskId']}：学习状态 `{source['status']['executionStatus']}`，队列任务 {source['status'].get('jobs')}，候选 {source['observations']}；原件 `{source['runDir']}`。")
        limit = source["status"].get("baselineLearningFailure")
        if limit:
            lines.append(f"  - 学习提取失败：输入 {limit['sourceChars']:,} 字符，超过 V1 的 {limit['maxSourceChars']:,} 字符上限；提取模型请求为 0。按显式协议补充保留空经验继续，不能称为学习成功。原始错误和结果文件 `{limit['resultFile']}` 均保留。")
    for name, verification in data["audits"].items():
        lines.append(f"- {name} 审计：`{verification.get('passed')}`；详情见 comparison.json。")
    for row in data["rows"]:
        if row["failure"] or row["status"] != "scored" or not row["passed"]:
            lines.append(f"- {row['taskId']}/{row['group']}：`{row['executionStatus']}/{row['status']}`，原因 `{row['failure']}`；原件 `{row['runDir']}`。")
    amendments = [item for item in data["resumes"] if item.get("protocolAmendment")]
    if amendments:
        lines += ["", "## 中途协议补充", "", "本批发生中途续跑，必须与最初预注册区别标注。原始预注册、失败记录及已完成成绩保留；续跑代码另行归档，未调高 V1 输入限制、裁切学习来源或重试已开始的运行。", ""]
        for item in amendments:
            lines.append(f"- `{item['batch']}`：`{item['protocolAmendment']['kind']}`，续跑代码归档核验 `{item['adapterVerification']['passed']}`；记录 `{item['recordFile']}`。规则：{item['protocolAmendment']['rule']}")
    lines += ["", "comparison.json 保留逐次记忆观察、知识版本、原生来源、实际请求包含情况、工具参数和失败。回注为零不能解释为记忆收益；参数与引用相符也不等于已证明因果，需对照 A/B 工具及最终产物。", ""]
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.plan.resolve())
    output = args.plan.resolve().parent / "report"
    run.save(output / "comparison.json", data)
    (output / "REPORT.md").write_text(markdown(data), encoding="utf-8")
    with (output / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        fields = ["taskId", "group", "trial", "batch", "status", "executionStatus", "score", "passed", "durationMs", "modelRequests", "toolDispatches", "toolErrors", "memoryHits", "input", "cacheRead", "cacheWrite", "output", "estimatedUsd", "failure", "runDir"]
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows({**row, **row["usage"]} for row in data["rows"])
    print(json.dumps({"report": str(output / "REPORT.md"), "scored": sum(row["status"] == "scored" for row in data["rows"]), "estimatedUsd": data["totalUsage"]["estimatedUsd"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
