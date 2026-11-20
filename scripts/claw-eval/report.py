"""Create a Chinese comparison report from every saved attempt without invoking models."""

from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path


def read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def usage_total(records: list[dict]) -> dict:
    known_cost = sum(r["estimatedUsd"] or 0 for r in records)
    unknown_requests = sum(r["estimatedUsd"] is None for r in records)
    return {
        "requests": len(records),
        "input": sum((r["usage"] or {}).get("input", 0) for r in records),
        "output": sum((r["usage"] or {}).get("output", 0) for r in records),
        "cacheRead": sum((r["usage"] or {}).get("cacheRead", 0) for r in records),
        "cacheWrite": sum((r["usage"] or {}).get("cacheWrite", 0) for r in records),
        "estimatedUsd": known_cost if unknown_requests == 0 else None,
        "reportedEstimatedUsd": known_cost,
        "upperAccountingUsd": sum(
            r["estimatedUsd"] if r["estimatedUsd"] is not None else r["reservedUsd"]
            for r in records
        ),
        "unknownUsageRequests": unknown_requests,
    }


def cost_text(value: float | None) -> str:
    return "未知" if value is None else f"{value:.6f}"


def request_texts(payload: dict) -> list[str]:
    """Read both legal OpenAI text encodings at the saved provider-payload boundary."""
    texts = []
    for msg in payload["messages"]:
        if isinstance(msg.get("content"), str):
            texts.append(msg["content"])
        elif isinstance(msg.get("content"), list):
            texts.extend(b["text"] for b in msg["content"] if b.get("type") == "text")
    return texts


def payload_texts(path: Path) -> list[str]:
    texts = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            texts.extend(request_texts(json.loads(line)["payload"]))
    return texts


def selected_memories(result: dict, texts: list[str]) -> list[dict]:
    selected = []
    for entry in result["entries"]:
        if (
            entry["type"] != "custom"
            or entry.get("customType") != "evolution-fact-retrieval"
        ):
            continue
        data = entry["data"]
        for hit in data["selected"]:
            record = hit["record"]
            selected.append(
                {
                    "kind": "fact",
                    "id": record["id"],
                    "key": record["fact"]["key"],
                    "value": record["fact"]["value"],
                    "knowledge": hit["knowledge"],
                    "source": record["source"],
                    "matchedTerms": hit["matchedTerms"],
                    "inActualRequest": any(data["content"] in text for text in texts),
                }
            )
        for hit in data["learned"]["selected"]:
            record = hit["record"]
            selected.append(
                {
                    "kind": record["memory"]["kind"],
                    "id": record["id"],
                    "key": record["memory"]["key"],
                    "source": record["source"],
                    "inActualRequest": any(
                        data["learned"]["content"] in text for text in texts
                    ),
                }
            )
    return selected


def report(campaign: Path) -> dict:
    config = read(campaign / "preregistered.json")
    records = read(campaign / "results.json")
    ledger = read(campaign / "cost-ledger.json")
    rows, learning = [], {}
    scope_valid = True
    for case in config["cases"]:
        project = campaign / "projects" / case["taskId"]
        source_paths = list(project.glob("learn-*/pi-result.json"))
        if len(source_paths) != 1:
            raise ValueError(
                "Report requires one explicit learning source per task; never select the best source."
            )
        source = read(source_paths[0])
        extraction = [
            read(p) for p in (project / ".pi/evolution/extractions").glob("*.json")
        ]
        learning[case["taskId"]] = {
            "runDir": str(source_paths[0].parent),
            "scope": source["scope"],
            "observations": len(source["library"]["items"]),
            "extractionOutcomes": [
                {"status": e["status"], "reason": e.get("reason"), "fileId": e["id"]}
                for e in extraction
            ],
            "cost": usage_total(
                [
                    v
                    for k, v in ledger["requests"].items()
                    if k.startswith(source_paths[0].parent.name + "/")
                ]
            ),
        }
    for r in records:
        run_dir = Path(r["runDir"])
        cost_records = [
            v for k, v in ledger["requests"].items() if k.startswith(run_dir.name + "/")
        ]
        cost = usage_total(cost_records)
        native_path = run_dir / "pi-result.json"
        native = read(native_path) if native_path.exists() else None
        memories = (
            selected_memories(
                native, payload_texts(run_dir / "provider-requests.jsonl")
            )
            if native
            else []
        )
        trace_path = run_dir / "claw-trace.jsonl"
        trace = (
            [
                json.loads(line)
                for line in trace_path.read_text(encoding="utf-8").splitlines()
            ]
            if trace_path.exists()
            else []
        )
        dispatched = [e for e in trace if e["type"] == "tool_dispatch"]
        scope_matches = (
            native is not None and native["scope"] == learning[r["taskId"]]["scope"]
        )
        scope_valid = scope_valid and scope_matches
        rows.append(
            {
                "taskId": r["taskId"],
                "group": r["group"],
                "trial": r["trial"],
                "attempt": r["attempt"],
                "retryOf": r["retryOf"],
                "retryReason": r.get("retryReason"),
                "status": r["status"],
                "score": r["score"],
                "passed": r["passed"],
                "modelRequests": native["requests"] if native else None,
                "toolDispatches": len(dispatched),
                "toolHttpErrors": sum(e["response_status"] >= 400 for e in dispatched),
                "durationMs": r.get("durationMs"),
                "memoryHits": len(memories),
                "memories": memories,
                "scopeMatchesLearning": scope_matches,
                "memoryUnchanged": r.get("memoryUnchanged"),
                "sourcesUnchanged": r.get("sourcesUnchanged"),
                "usageIncludingJudge": cost,
                "nonCachedInputTokens": cost["input"],
                "cacheReadTokens": cost["cacheRead"],
                "cacheWriteTokens": cost["cacheWrite"],
                "outputTokens": cost["output"],
                "estimatedUsd": cost["estimatedUsd"],
                "executionUsage": usage_total(
                    [v for v in cost_records if v["phase"] == "evaluation_execution"]
                ),
                "gradingUsage": usage_total(
                    [v for v in cost_records if v["phase"] == "grading"]
                ),
                "runDir": str(run_dir),
                "failure": r["failure"],
                "toolCalls": r.get("toolCalls", []),
                "finalText": (
                    "\n".join(
                        b["text"]
                        for b in native["responses"][-1]["content"]
                        if b["type"] == "text"
                    )
                    if native and native["responses"]
                    else ""
                ),
            }
        )
    stages = {
        phase: usage_total(
            [v for v in ledger["requests"].values() if v["phase"] == phase]
        )
        for phase in (
            "learning_source_execution",
            "learning_and_comparison",
            "evaluation_execution",
            "grading",
        )
    }
    arm_costs = {}
    source_cost = stages["learning_source_execution"]["estimatedUsd"]
    extraction_cost = stages["learning_and_comparison"]["estimatedUsd"]
    for group in config["groups"]:
        direct_values = [
            r["usageIncludingJudge"]["estimatedUsd"]
            for r in rows
            if r["group"] == group
        ]
        direct = (
            sum(direct_values) if all(v is not None for v in direct_values) else None
        )
        allocated_source = source_cost if group in ("B", "C") else 0
        allocated_extraction = extraction_cost if group == "C" else 0
        direct_stages = {
            kind: [r[kind]["estimatedUsd"] for r in rows if r["group"] == group]
            for kind in ("executionUsage", "gradingUsage")
        }
        arm_costs[group] = {
            "directEvaluationAndGradingUsd": direct,
            "executionUsd": (
                sum(direct_stages["executionUsage"])
                if all(v is not None for v in direct_stages["executionUsage"])
                else None
            ),
            "gradingUsd": (
                sum(direct_stages["gradingUsage"])
                if all(v is not None for v in direct_stages["gradingUsage"])
                else None
            ),
            "sourceExecutionAllocatedUsd": allocated_source,
            "extractionAndComparisonAllocatedUsd": allocated_extraction,
            "deploymentEstimateUsd": (
                direct + allocated_source + allocated_extraction
                if all(
                    v is not None
                    for v in (direct, allocated_source, allocated_extraction)
                )
                else None
            ),
        }
    task_metrics = read(campaign / "metrics.json")
    summaries = {}
    for group in config["groups"]:
        group_rows = [r for r in rows if r["group"] == group]
        scored = [r for r in group_rows if r["status"] == "scored"]
        expected = len(config["cases"]) * config["trials"]
        complete = len(scored) == expected
        group_metrics = [
            task_metrics[f"{case['taskId']}/{group}"] for case in config["cases"]
        ]
        summaries[group] = {
            "expectedTrials": expected,
            "startedTrials": len(group_rows),
            "scoredTrials": len(scored),
            "passedTrials": sum(bool(r["passed"]) for r in scored),
            "meanScore": (
                sum(r["score"] for r in scored) / expected if complete else None
            ),
            "passAt3Rate": (
                sum(m["passAt3"] for m in group_metrics) / len(group_metrics)
                if complete and config["trials"] == 3
                else None
            ),
            "passAll3Rate": (
                sum(m["passAll3"] for m in group_metrics) / len(group_metrics)
                if complete and config["trials"] == 3
                else None
            ),
            "upstreamProbabilityPassHat3Mean": (
                sum(m["upstreamProbabilityPassHat3"] for m in group_metrics)
                / len(group_metrics)
                if complete and config["trials"] == 3
                else None
            ),
            "toolDispatches": sum(r["toolDispatches"] for r in group_rows),
            "durationMs": sum(r["durationMs"] or 0 for r in group_rows),
            "injectedMemories": sum(r["memoryHits"] for r in group_rows),
        }
    return {
        "config": config,
        "scopeWiringValid": scope_valid,
        "rows": rows,
        "learning": learning,
        "stages": stages,
        "armCostEstimates": arm_costs,
        "actualCampaignUsage": usage_total(list(ledger["requests"].values())),
        "upperAccountingUsd": ledger["upperAccountingUsd"],
        "metrics": task_metrics,
        "groupSummaries": summaries,
        "validityNotes": (
            read(campaign / "validity.json")
            if (campaign / "validity.json").exists()
            else None
        ),
    }


def markdown(data: dict, campaign: Path, previous: list[tuple[Path, dict]]) -> str:
    repeated = data["config"]["trials"] == 3
    case_count = len(data["config"]["cases"])
    planned = case_count * len(data["config"]["groups"]) * data["config"]["trials"]
    lines = [
        "# Claw-Eval × Pi 自进化 V1："
        + (
            f"冻结基线 {case_count} 任务子集报告"
            if repeated
            else "真实模型接线试跑报告"
        ),
        "",
        (
            f"这是预注册的同接口任务迁移子集：{case_count} 项官方业务任务，每组 3 次，共 {planned} 条；学习为独立合成接口观测任务。不是严格官方任务族留出或官方榜单结果。保留零提取、漏召回、全部失败和全阶段成本，不修改 V1 核心策略。"
            if repeated
            else "这是一份接线与测量验收报告，尚无正式独立效果结论。仅两项官方任务、每组一次；学习为同接口合成任务，评分模型也与官方推荐不同。没有运行三次重复，不能报告 Pass@3 或 Pass^3。"
        ),
        "",
        f"结果目录：`{campaign}`。Pi 与 Claw-Eval 提交分别为 `{data['config']['piCommit']}`、`{data['config']['clawCommit']}`。主执行、学习和评分均使用 `deepseek-flash`，thinking disabled。",
        "",
        "同一个 deepseek-flash 同时被测与评分，可能有同模型评分偏差；这不破坏三组条件一致，但限制独立评分可信度。",
        "",
    ]
    if data["config"].get("repairOfCampaign"):
        lines += [
            f"本批是单独预注册的输入数据校准修复，原批为 `{data['config']['repairOfCampaign']}`。所有三组和三次均重测，不覆盖原分数，不与原预注册汇总混为同一批。原因：{data['config']['repairReason']}",
            "",
        ]
    if data["validityNotes"]:
        lines += [
            "## 有效性说明",
            "",
            "此批存在已记录的实验有效性限制，不能只依据作用域审计通过来声称效果成立：",
            "",
            "```json",
            json.dumps(data["validityNotes"], ensure_ascii=False, indent=2),
            "```",
            "",
        ]
    lines += [
        "## 分组比较",
        "",
        "| 组 | 已评分/计划 | 通过次数 | 均分 | Pass@3 | 严格 Pass^3 | 上游概率估计 | 工具执行 | 主执行秒 | 经验条目回注 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for group, summary in data["groupSummaries"].items():
        values = [
            "不适用/未完成" if summary[key] is None else f"{summary[key]:.4f}"
            for key in (
                "meanScore",
                "passAt3Rate",
                "passAll3Rate",
                "upstreamProbabilityPassHat3Mean",
            )
        ]
        lines.append(
            f"| {group} | {summary['scoredTrials']}/{summary['expectedTrials']} | {summary['passedTrials']} | {' | '.join(values)} | {summary['toolDispatches']} | {summary['durationMs']/1000:.3f} | {summary['injectedMemories']} |"
        )
    lines += [
        "",
        "Pass@3 为每任务三次至少一次通过后再跨任务平均；严格 Pass^3 为每任务三次全过后再平均。上游概率估计为每任务 (c/n)^3 后平均。未完成三次时不报告这些值。耗时为 Pi 主运行墙钟时间，评分与服务启动另有时间戳，不包含在此列。",
        "",
        "## 逐任务三次指标",
        "",
        "| 任务/组 | 完成/计划 | Pass@3 | 严格三次全过 | 上游概率估计 |",
        "| --- | ---: | ---: | --- | ---: |",
    ]
    for identity, item in data["metrics"].items():
        lines.append(
            f"| {identity} | {item['completedTrials']}/{item['expectedTrials']} | {item['passAt3']} | {item['passAll3']} | {item['upstreamProbabilityPassHat3']} |"
        )
    lines += [
        "",
        "## 每次运行结果",
        "",
        "得分来自原版任务 grader 与公式，阈值 0.75；评分 LLM 替换为 DeepSeek，因此称为‘官方评分代码下的试跑得分’，不是官方榜单结果。费用列包含该次主执行和评分，学习成本在下表单列。",
        "",
        "| 任务 | 组/重复 | 状态 | 得分 | 通过 | 工具执行/HTTP错误 | 耗时秒 | 经验命中 | 输入/缓存读/输出 token（含评分） | 估算美元 |",
        "| --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: |",
    ]
    for r in data["rows"]:
        u = r["usageIncludingJudge"]
        score = f"{r['score']:.3f}" if r["score"] is not None else "未评分"
        lines.append(
            f"| {r['taskId']} | {r['group']}/{r['trial']} | {r['status']} | {score} | {r['passed']} | {r['toolDispatches']}/{r['toolHttpErrors']} | {(r['durationMs'] or 0)/1000:.3f} | {r['memoryHits']} | {u['input']}/{u['cacheRead']}/{u['output']} | {cost_text(u['estimatedUsd'])} |"
        )
    lines += [
        "",
        "## 学习与全部成本",
        "",
        "| 阶段 | 请求数 | 非缓存输入 | 缓存读 | 输出 | 估算美元 |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for phase, u in data["stages"].items():
        lines.append(
            f"| {phase} | {u['requests']} | {u['input']} | {u['cacheRead']} | {u['output']} | {cost_text(u['estimatedUsd'])} |"
        )
    total = data["actualCampaignUsage"]
    lines += [
        "",
        f"本批合计估算美元 **{cost_text(total['estimatedUsd'])}**，未知用量请求 {total['unknownUsageRequests']} 次，含未知预留的预算计量 ${total['upperAccountingUsd']:.6f}。缓存写 token 为 {total['cacheWrite']}。未配置重新观测与模拟用户，其调用数为 0；本地 HTTP 模拟服务没有外部 API 费用。按已核实的峰值目录价格估算，不是实际账单。未知用量不作为零费用。",
        "",
        "| 方案 | 主执行 | 评分 | 分摊来源执行 | 提取/比较 | 方案部署估算美元 |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for group, cost in data["armCostEstimates"].items():
        lines.append(
            f"| {group} | {cost_text(cost['executionUsd'])} | {cost_text(cost['gradingUsd'])} | {cost_text(cost['sourceExecutionAllocatedUsd'])} | {cost_text(cost['extractionAndComparisonAllocatedUsd'])} | {cost_text(cost['deploymentEstimateUsd'])} |"
        )
    lines += [
        "",
        "共享来源在本批总账只计一次；方案部署估算分别给 B/C 分摊，不能再相加作为真实总支出。该估算包括所列全部重复；小子集和一次学习来源不足以推导规模摊销收益。",
        "",
        "## 真实经验与使用证据",
        "",
    ]
    for task, source in data["learning"].items():
        lines.append(
            f"- `{task}`：学习生成 {source['observations']} 条候选；提取状态 `{','.join(e['status'] for e in source['extractionOutcomes'])}`。原生来源：`{source['runDir']}`。"
        )
    for r in data["rows"]:
        if r["group"] != "C":
            continue
        lines += [
            "",
            f"### {r['taskId']} / C / 重复 {r['trial']}",
            "",
            f"学习/接收作用域一致：{r['scopeMatchesLearning']}；记忆前后不变：{r['memoryUnchanged']}；来源前后不变：{r['sourcesUnchanged']}。",
        ]
        if not r["memories"]:
            lines.append("本次没有经验回注，不能将该次得分解释为结构化经验的效果。")
        for m in r["memories"]:
            lines.append(
                f"\n- `{m['key']}`，观察 `{m['id']}`；知识版本 `{(m.get('knowledge') or {}).get('id', '无独立版本')}`；实际请求包含完整引用：{m['inActualRequest']}。来源 `{m['source']['sessionFile']}`，摘要条目 `{m['source']['sourceSummaryEntryId']}`。"
            )
        lines += [
            "",
            "实际执行顺序（原生工具参数）：",
            "",
            "```json",
            json.dumps(
                [
                    {"tool": c["name"], "arguments": c["arguments"]}
                    for c in r["toolCalls"]
                ],
                ensure_ascii=False,
                indent=2,
            ),
            "```",
        ]
        if r["taskId"] == "T008_todo_management" and r["memories"]:
            related = {
                row["group"]: row["toolDispatches"]
                for row in data["rows"]
                if row["taskId"] == r["taskId"]
            }
            lines.append(
                f"该任务各组工具次数：{related}。核对上面的 status=completed、status=pending 与引用事实/技能是否一致。当前任务本身也要求标记完成，不能仅由顺序一致判断因果。"
            )
        if r["taskId"] == "T010_contact_lookup":
            lines.append(
                "核对 contacts_search / contacts_get 的实际顺序与引用中字段完整性的建议。需要同时查看 A/B；不能单独将省略一次查询归因于结构化经验。"
            )
        lines.append(
            f"\n工具参数、最终回答与完整请求见 `{r['runDir']}`。参数相符只作为可追溯行为证据；本报告不将它等同于因果收益。"
        )
    lines += ["", "## 全部失败与历史批次", ""]
    for row in data["rows"]:
        if row["status"] != "scored" or not row["passed"]:
            lines.append(
                f"- `{row['taskId']}/{row['group']}/{row['trial']}`：状态 `{row['status']}`，官方得分 `{row['score']}`，原因 `{row['failure'] or '正常运行但未达到官方通过阈值；核对维度与原始产物'}`；原件 `{row['runDir']}`。"
            )
        if row["retryOf"]:
            lines.append(
                f"- `{row['taskId']}/{row['group']}/{row['trial']}` 为尝试 {row['attempt']}；原尝试 `{row['retryOf']}`；原因 `{row['retryReason']}`。原分数保留，不挑选两次中的较高分。"
            )
    prior_costs = []
    for path, old in previous:
        prior_costs.append(old["actualCampaignUsage"]["estimatedUsd"])
        lines.append(
            f"旧批 `{path.name}`：{len(old['rows'])} 条轨迹全部保留，作用域接线有效={old['scopeWiringValid']}，成本美元 {cost_text(old['actualCampaignUsage']['estimatedUsd'])}；不参与当前对照指标。"
        )
        if not old["scopeWiringValid"]:
            lines.append(
                "该批学习环境误用 local-workspace，C 被原有作用域保护正确隔离；还发生 Windows 长路径快照复制失败。随后复用已完成来源，只继续未开始的运行。详见原批 infrastructure-incident-01.json、resume-*.json、validity.json。"
            )
    all_costs = [total["estimatedUsd"], *prior_costs]
    combined_cost = sum(all_costs) if all(v is not None for v in all_costs) else None
    lines += [
        "",
        f"连同全部旧批，当前实际请求估算合计美元 **{cost_text(combined_cost)}**。修复仅涉及独立适配器；Pi 自进化基线未改。",
    ]
    for row in data["rows"]:
        if (
            row["taskId"] == "T008_todo_management"
            and row["group"] == "C"
            and "2026-02-27" in row["finalText"]
        ):
            lines += [
                "",
                "## 补充产物审查（非官方指标）",
                "",
                "待办 C 最终回答自行从记录推断约 2026-02-27 为当前日期，而请求没有提供确定的当前日期；它因此遗漏部分按评测日已逾期的项目，官方 grader 仍给出通过。原文保留在 comparison.json 的 finalText 和原生会话。此处只记录问题，不改官方得分，也不将其归因于记忆。",
            ]
    lines += [
        "",
        "## 可以与不能得出的结论",
        "",
        "真实 Pi 工具执行、官方评分代码和全阶段成本都有原件可核对；是否成功回注以逐项实际请求为准。此实验条件于同接口合成学习和同模型评分，不能直接推及跨任务族或生产长期学习。优劣判断须同时查看分数、失败、工具/产物和含学习成本的方案估算；不由单个命中或一次高分推断因果。后续调优必须另起版本，保留本批基线。",
    ]
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("campaign", type=Path)
    parser.add_argument("--previous", type=Path, action="append", default=[])
    parser.add_argument("--markdown", type=Path)
    args = parser.parse_args()
    campaign = args.campaign.resolve()
    data = report(campaign)
    (campaign / "comparison.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    previous = [(p.resolve(), report(p.resolve())) for p in args.previous]
    output = args.markdown or campaign / "REPORT.md"
    output.write_text(markdown(data, campaign, previous), encoding="utf-8")
    with (campaign / "per-task.csv").open(
        "w", newline="", encoding="utf-8-sig"
    ) as stream:
        fields = [
            k
            for k in data["rows"][0]
            if k
            not in (
                "memories",
                "usageIncludingJudge",
                "executionUsage",
                "gradingUsage",
                "toolCalls",
                "finalText",
            )
        ]
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(data["rows"])
    print(
        json.dumps(
            {
                "report": str(output),
                "campaignEstimatedUsd": data["actualCampaignUsage"]["estimatedUsd"],
                "scopeWiringValid": data["scopeWiringValid"],
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
