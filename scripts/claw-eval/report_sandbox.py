"""Offline final-artifact scoring and provenance audit for the two-task sandbox pilot."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
import tarfile
import zipfile

import run
from audit import audit
from report import cost_text, report
from claw_eval.graders.registry import get_grader
from claw_eval.models.scoring import compute_task_score, is_pass
from claw_eval.models.task import TaskDefinition
from claw_eval.trace.reader import load_trace


def artifact_scores(campaign: Path, data: dict) -> list[dict]:
    """Score every retained final artifact, including Agent-limit failures, without rerunning it."""
    scores = []
    for row in data["rows"]:
        if row["taskId"] not in ("T100_reverse_decoder", "T103_schema_migration"):
            raise ValueError("Only the two audited deterministic graders may run here.")
        directory = Path(row["runDir"])
        snapshot = json.loads((directory / "env-snapshot.json").read_text(encoding="utf-8"))
        task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / row["taskId"] / "task.yaml")
        _, messages, dispatches, media, _, service_audit = load_trace(directory / "claw-trace.jsonl")
        grader = get_grader(task.task_id, tasks_dir=run.DEFAULT_UPSTREAM / "tasks")
        dimensions = grader.grade(
            messages, dispatches, task, audit_data=service_audit,
            judge=None, media_events=media, env_snapshot=snapshot,
        )
        score = compute_task_score(dimensions)
        if row["score"] is not None:
            assert abs(score - row["score"]) < 1e-10, "Offline replay differs from original grading."
        result = {
            "taskId": task.task_id, "group": row["group"], "trial": row["trial"],
            "executionStatus": row["status"], "originalScore": row["score"],
            "artifactScore": score, "artifactPassed": is_pass(score),
            "dimensions": dimensions.model_dump(), "runDir": str(directory),
            "snapshotSha256": run.digest(directory / "env-snapshot.json"),
            "note": "Uniform offline official final-artifact grading; no Agent retry, no result replacement.",
        }
        scores.append(result)
    return scores


def sandbox_audit(campaign: Path, data: dict) -> dict:
    """Verify container separation, original artifacts and exact archived adapter bytes."""
    seen = set()
    runs = [Path(source["runDir"]) for source in data["learning"].values()]
    runs.extend(Path(row["runDir"]) for row in data["rows"])
    checks = []
    for directory in runs:
        runtime = json.loads((directory / "sandbox-runtime.json").read_text(encoding="utf-8"))
        assert runtime["actorContainerId"] not in seen
        seen.add(runtime["actorContainerId"])
        assert runtime["imageId"] == data["config"]["sandbox"]["imageId"]
        assert runtime["privateBeforeAgent"]["allAbsent"] and runtime["privateAfterAgent"]["allAbsent"]
        for name, expected in runtime["artifacts"].items():
            assert run.digest(directory / name) == expected
        if "graderContainerId" in runtime:
            assert runtime["graderContainerId"] not in seen
            seen.add(runtime["graderContainerId"])
            assert runtime["agentEndedAt"] <= runtime["actorStoppedAt"] <= runtime["graderStartedAt"] <= runtime["privateInjectedAt"]
            task_id = json.loads((directory / "run-config.json").read_text(encoding="utf-8"))["taskId"]
            task = TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / task_id / "task.yaml")
            with tarfile.open(directory / "workspace-agent.tar") as before, tarfile.open(directory / "workspace-graded.tar") as after:
                for relative in task.sandbox_grader_files:
                    assert f"workspace/{relative}" not in before.getnames()
                    assert f"workspace/{relative}" in after.getnames()
        checks.append({"runDir": str(directory), "verified": True})
    version = json.loads((campaign / "versions.json").read_text(encoding="utf-8"))
    with zipfile.ZipFile(campaign / "adapter-used.zip") as archive:
        for name in ("sandbox_eval.py", "run.py", "pi-bridge.ts", "protocol.ts", "sandbox-smoke.json"):
            assert hashlib.sha256(archive.read(name)).hexdigest() == version["adapter"][name]
    frozen = []
    for case in data["config"]["cases"]:
        project = campaign / "projects" / case["taskId"]
        snapshot = json.loads((project / "snapshot/manifest.json").read_text(encoding="utf-8"))
        assert run.manifest(project / ".pi/evolution") == snapshot["memory"]
        assert run.manifest(Path(snapshot["sourceRoot"])) == snapshot["sources"]
        frozen.append(case["taskId"])
    # Retain execution failures while applying all request, tool, memory and accounting checks.
    base = audit(campaign, require_scored=False)
    return {"passed": True, "runs": checks, "frozenTasks": frozen, "requestAndProvenanceAudit": base}


def markdown(data: dict, scores: list[dict], verification: dict, campaign: Path) -> str:
    lines = [
        "# Pi × Claw-Eval：文本文件沙箱试跑", "",
        "两项任务、A/B/C 各一次。官方程序评分，无评分模型请求；不报告 Pass@3 或 Pass^3，不与原六任务基线混算。", "",
        f"结果目录：`{campaign}`。配置和实际适配源码在首次付费请求前归档。", "",
        "执行状态与最终产物分开记录。原控制器在 Agent 耗尽预算时跳过评分；下表对所有保留产物统一离线调用原版 grader，保留原状态和原空分数，不重跑 Agent、不覆盖原结果。", "",
        "| 任务 | 组 | 执行状态 | 官方产物得分 | 产物通过 | 工具执行/Pi拒绝 | 回注条目 | 主运行秒 | 本次估算美元 |",
        "| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |",
    ]
    for row, score in zip(data["rows"], scores):
        rejected = sum(call["runDir"] == row["runDir"] for call in verification["requestAndProvenanceAudit"]["piRejectedToolCalls"])
        lines.append(
            f"| {row['taskId']} | {row['group']} | {row['status']} | {score['artifactScore']:.4f} | {score['artifactPassed']} | {row['toolDispatches']}/{rejected} | {row['memoryHits']} | {(row['durationMs'] or 0)/1000:.3f} | {cost_text(row['estimatedUsd'])} |"
        )
    rejected_count = len(verification["requestAndProvenanceAudit"]["piRejectedToolCalls"])
    lines += ["", f"Pi 因输出截断而拒绝工具共 {rejected_count} 次，逐次原因见 sandbox-audit.json。原生错误与后续修正均保留，未伪造工具执行。官方 robustness 基于分发事件，不把这些拒绝算作 HTTP 错误；本报告单列。预算拦截可能产生不收费的助手错误消息，真实 API 次数以请求原件及账本为准。"]
    lines += ["", "## 全阶段成本", "", "| 阶段 | 请求 | 非缓存输入 | 缓存读 | 缓存写 | 输出 | 估算美元 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"]
    for phase, usage in data["stages"].items():
        lines.append(f"| {phase} | {usage['requests']} | {usage['input']} | {usage['cacheRead']} | {usage['cacheWrite']} | {usage['output']} | {cost_text(usage['estimatedUsd'])} |")
    lines += ["", f"本批实际模型请求目录价估算 **${cost_text(data['actualCampaignUsage']['estimatedUsd'])}**，未知用量请求 {data['actualCampaignUsage']['unknownUsageRequests']}。包括来源执行与提取/比较；不是供应商账单。Docker 构建、容器 CPU/内存和磁盘未折算货币成本，运行时间及版本保留。模拟用户、重新观测和外部业务服务调用均为零。", "", "| 方案 | 主执行 | 来源执行分摊 | 提取/比较 | 含学习方案估算美元 |", "| --- | ---: | ---: | ---: | ---: |"]
    for group, cost in data["armCostEstimates"].items():
        lines.append(f"| {group} | {cost_text(cost['executionUsd'])} | {cost_text(cost['sourceExecutionAllocatedUsd'])} | {cost_text(cost['extractionAndComparisonAllocatedUsd'])} | {cost_text(cost['deploymentEstimateUsd'])} |")
    lines += ["", "共享来源在真实总账只计一次，B/C 的部署估算各自分摊，不能再相加作为总支出。", "", "## 学习与检索", ""]
    for task_id, source in data["learning"].items():
        lines.append(f"- `{task_id}`：候选 {source['observations']}；提取状态 `{','.join(item['status'] for item in source['extractionOutcomes'])}`；原件 `{source['runDir']}`。")
    for row in data["rows"]:
        if row["group"] == "C":
            lines += ["", f"`{row['taskId']}` C：实际命中 {row['memoryHits']}，作用域一致 {row['scopeMatchesLearning']}，记忆未变 {row['memoryUnchanged']}，来源未变 {row['sourcesUnchanged']}。", "", "```json", json.dumps(row["memories"], ensure_ascii=False, indent=2), "```"]
    lines += ["", "以上列出本批实际引用。是否影响工具参数或产物须结合 A/B 的原件核对；参数与引用相符不能单独证明因果收益。"]
    lines += ["", "## 隔离及限制", "", f"容器与原件审计通过：{verification['passed']}。见 `sandbox-audit.json`。官方 grader、维度、合成公式、阈值不改；六个文本工具、固定预算和另启评分容器是协议差异，不能称为官方榜单结果。", "", "逐次原生工具参数、结果、模型请求、最终产物、官方校验 stdout 和全部失败保留。没有回注的 C 运行不能解释为经验效果；有回注也需核对工具参数/产物，并增加独立重复后才可讨论因果收益。此轮只有一次重复且为合成接口学习，只验收接线，不评价整个 300 题基准。", ""]
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("campaign", type=Path)
    args = parser.parse_args()
    campaign = args.campaign.resolve()
    data = report(campaign)
    scores = artifact_scores(campaign, data)
    verification = sandbox_audit(campaign, data)
    run.save(campaign / "comparison.json", data)
    run.save(campaign / "official-final-artifact-scores.json", scores)
    run.save(campaign / "sandbox-audit.json", verification)
    (campaign / "REPORT.md").write_text(markdown(data, scores, verification, campaign), encoding="utf-8")
    with (campaign / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        fields = ["taskId", "group", "trial", "executionStatus", "originalScore", "artifactScore", "artifactPassed", "toolDispatches", "piRejectedTools", "memoryHits", "durationMs", "input", "cacheRead", "cacheWrite", "output", "estimatedUsd", "failure", "runDir", "snapshotSha256"]
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        for row, score in zip(data["rows"], scores):
            writer.writerow({
                **score, **{name: row[name] for name in ("toolDispatches", "memoryHits", "durationMs", "failure")},
                **row["usageIncludingJudge"],
                "piRejectedTools": sum(call["runDir"] == row["runDir"] for call in verification["requestAndProvenanceAudit"]["piRejectedToolCalls"]),
            })
    print(json.dumps({"report": str(campaign / "REPORT.md"), "costUsd": data["actualCampaignUsage"]["estimatedUsd"], "audit": verification["passed"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
