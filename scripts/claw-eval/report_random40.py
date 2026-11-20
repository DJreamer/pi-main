"""Report all forty selected tasks, preserving missing scores and every request reservation."""

from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
from statistics import mean

import run
from report import usage_total
from report_dialogue import experience
import variant_random40 as protocol


def optional(path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else default


def jsonlines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()] if path.is_file() else []


def costs(records):
    normalized = [{**record, "usage": {**(record.get("usage") or {}),
        "input": (record.get("usage") or {}).get("input", (record.get("usage") or {}).get("inputTokens", 0))}}
        for record in records]
    return usage_total(normalized)


def phase_name(identity, record):
    if record["phase"] == "background_review":
        return "independent_critique" if "/critique-" in identity else "draft_and_revision"
    return record["phase"]


def collect_task(item, config):
    root = Path(item["runDir"])
    project = root / "projects" / item["taskId"]
    records = optional(root / "results.json", [])
    if (len({record["group"] for record in records}) != len(records)
            or any(record["taskId"] != item["taskId"] or record["trial"] != 1 or record["group"] not in ("A", "B", "C")
                   for record in records)):
        raise ValueError("Unexpected task, repeat or group in retained results.")
    registered = optional(root / "preregistered.json", None)
    if registered is not None and registered != config:
        raise ValueError("A run configuration differs from the fixed random sample.")
    failure = optional(root / "campaign-failure.json", {})
    execution = optional(root.parent.parent / "logs" / f"{item['taskId']}.execution.json", {})
    if not failure and execution.get("exitCode") not in (None, 0):
        failure = {"traceback": "Task process failed before a campaign result; see " + execution["console"]}
    learning_paths = list(project.glob("learn-*")) if project.exists() else []
    if len(learning_paths) > 1:
        raise ValueError("More than one learning source; never select the best attempt.")
    source = learning_paths[0] if learning_paths else None
    learned = optional(source / "pi-result.json", {}) if source else {}
    learning = {"runDir": str(source) if source else None, "started": source is not None,
        "status": optional(project / "learning-status.json", {}), "queue": learned.get("queue"),
        "errors": learned.get("errors"), "runError": learned.get("runError"),
        "experienceItems": (learned.get("library") or {}).get("items", [])}
    freeze = optional(project / "snapshot/manifest.json", None)
    checks = {"snapshotExists": freeze is not None, "memoryUnchanged": None, "sourcesUnchanged": None, "historyUnchanged": None}
    if freeze is not None:
        checks.update(memoryUnchanged=run.manifest(Path(freeze["projectRoot"]) / ".pi/evolution-v2") == freeze["memory"],
            sourcesUnchanged=run.manifest(Path(freeze["sourceRoot"])) == freeze["sources"],
            historyUnchanged=run.digest(project / "learning-history.txt") == freeze["historySha256"])
        run.freeze_files.verify_archive(project / "snapshot/memory.zip", freeze["memory"])
    ledger = optional(root / "cost-ledger.json", {}).get("requests", {})
    rows = []
    for group in ("A", "B", "C"):
        record = next((r for r in records if r["group"] == group), {})
        directory = Path(record["runDir"]) if record.get("runDir") else None
        native = optional(directory / "pi-result.json", {}) if directory else {}
        trace = jsonlines(directory / "claw-trace.jsonl") if directory else []
        dispatches = [event for event in trace if event["type"] == "tool_dispatch"]
        dialogue = optional(directory / "dialogue.json", {}) if directory else {}
        status = record.get("status", "not_started_after_task_failure" if failure else "unstarted")
        if status == "running" and failure:
            status = "interrupted_infrastructure_failure"
        grading = optional(directory / "grading.json", None) if directory else None
        valid = all(value is not False for value in checks.values())
        if status == "scored":
            if (not grading or grading["task_score"] != record["score"] or grading["passed"] != record["passed"]
                    or not record["memoryUnchanged"] or not record["sourcesUnchanged"]):
                raise ValueError("Official grading or frozen evidence differs from its recorded result.")
        messages = [event["message"] for event in trace if event["type"] == "message" and event["message"]["role"] == "assistant"]
        final = next((message for message in reversed(messages)
                      if not any(block["type"] == "tool_use" for block in message["content"])), None)
        row = {"taskId": item["taskId"], "position": item["position"], "kind": item["kind"], "group": group,
            "trial": 1, "status": status, "score100": round(record["score"] * 100, 6) if status == "scored" else None,
            "passed": record.get("passed"), "dimensions": grading["scores"] if grading else None,
            "validFrozenEvidence": valid, "failure": record.get("failure"), "executionStatus": record.get("executionStatus"),
            "runDir": str(directory) if directory else None, "durationMs": native.get("durationMs"),
            "modelRequests": native.get("requests"), "toolDispatches": len(dispatches),
            "toolHttpErrors": sum(event["response_status"] >= 400 for event in dispatches),
            "toolCalls": record.get("toolCalls", []), "errors": native.get("errors", []),
            "simulatedReplies": dialogue.get("simulatedReplies"), "dialogueStop": dialogue.get("stop"),
            "experience": experience(directory) if directory and native else None,
            "finalText": "\n".join(block["text"] for block in final["content"] if block["type"] == "text") if final else None,
            "usageIncludingJudgeAndSimulator": costs([value for identity, value in ledger.items()
                if directory and identity.startswith(directory.name + "/")])}
        rows.append(row)
    stages = defaultdict(list)
    for identity, record in ledger.items():
        stages[phase_name(identity, record)].append(record)
    return {"taskId": item["taskId"], "position": item["position"], "kind": item["kind"], "rows": rows,
        "runDir": str(root), "learning": learning, "freeze": checks, "campaignFailure": failure, "execution": execution,
        "phaseUsage": {name: costs(values) for name, values in stages.items()}, "requests": ledger,
        "usage": costs(list(ledger.values()))}


def summarize(rows):
    groups = {}
    for group in ("A", "B", "C"):
        complete = [row for row in rows if row["group"] == group and row["status"] == "scored" and row["validFrozenEvidence"]]
        groups[group] = {"expected": protocol.COUNT, "scored": len(complete), "passed": sum(row["passed"] for row in complete),
            "meanOfScored": mean(row["score100"] for row in complete) if complete else None,
            "meanOfAll40": mean(row["score100"] for row in complete) if len(complete) == protocol.COUNT else None}
    paired = []
    for identity in dict.fromkeys(row["taskId"] for row in rows):
        triplet = {row["group"]: row for row in rows if row["taskId"] == identity}
        if all(triplet[group]["status"] == "scored" and triplet[group]["validFrozenEvidence"] for group in ("A", "B", "C")):
            paired.append(triplet)
    comparisons = {"tasks": len(paired), "taskIds": [row["A"]["taskId"] for row in paired]}
    comparisons["groups"] = {group: {"mean": mean(row[group]["score100"] for row in paired) if paired else None,
        "passed": sum(row[group]["passed"] for row in paired)} for group in ("A", "B", "C")}
    for other in ("A", "B"):
        deltas = [row["C"]["score100"] - row[other]["score100"] for row in paired]
        comparisons[f"C-{other}"] = {"meanDifference": mean(deltas) if deltas else None,
            "higher": sum(value > 0 for value in deltas), "equal": sum(value == 0 for value in deltas),
            "lower": sum(value < 0 for value in deltas)}
    return {"groups": groups, "pairedComplete": comparisons,
        "statuses": dict(Counter(row["status"] for row in rows)),
        "passAt3": None, "passAll3": None,
        "cReceivedExperience": sum(bool(row["experience"] and (row["experience"]["deliveredSkillIds"] or
            row["experience"]["deliveredMemoryIds"])) for row in rows if row["group"] == "C")}


def report(path):
    plan = optional(path, {})
    if plan.get("protocol") != "random40-text-reviewed-v1":
        raise ValueError("Expected the independent forty-task random experiment.")
    selection = optional(Path(plan["selection"]), {})
    if run.digest(Path(plan["selection"])) != plan["selectionSha256"]:
        raise ValueError("The original sample changed.")
    tasks = []
    for item in plan["configurations"]:
        config_path = Path(item["configuration"])
        if run.digest(config_path) != item["configurationSha256"]:
            raise ValueError("A configuration changed after sampling.")
        tasks.append(collect_task(item, optional(config_path, {})))
    rows = [row for task in tasks for row in task["rows"]]
    phases = defaultdict(list)
    for task in tasks:
        for identity, record in task["requests"].items():
            phases[phase_name(identity, record)].append(record)
    probe = optional(path.parent / "embedding-probe/cost-ledger.json", {}).get("requests", {})
    phases["embedding_wiring_probe"].extend(probe.values())
    all_records = [record for values in phases.values() for record in values]
    data = {"plan": plan, "selection": selection, "summary": summarize(rows), "tasks": tasks, "rows": rows,
        "phaseUsage": {name: costs(values) for name, values in phases.items()}, "totalUsage": costs(all_records),
        "progress": optional(Path(plan["runDir"]) / "progress.json", {}),
        "officialMetrics": ["task_score and passed from pinned official grader; raw dimension scores"],
        "supplementaryMetrics": ["coverage, paired single-attempt differences, delivery evidence, tools, time and estimated cost"]}
    folder = path.parent / "report"
    folder.mkdir(exist_ok=True)
    run.save(folder / "complete-results.json", data)
    fields = ["position", "taskId", "kind", "group", "trial", "status", "score100", "passed", "executionStatus",
        "durationMs", "modelRequests", "toolDispatches", "toolHttpErrors", "simulatedReplies", "dialogueStop", "failure", "runDir"]
    with (folder / "all-120-attempts.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    with (folder / "all-requests.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        names = ["taskId", "identity", "phase", "status", "input", "cacheRead", "cacheWrite", "output", "estimatedUsd", "reservedUsd"]
        writer = csv.DictWriter(stream, fieldnames=names)
        writer.writeheader()
        for task in [*tasks, {"taskId": "wiring", "requests": probe}]:
            for identity, record in task["requests"].items():
                usage = record.get("usage") or {}
                writer.writerow({"taskId": task["taskId"], "identity": identity, "phase": phase_name(identity, record),
                    "status": record["status"], "input": usage.get("input", usage.get("inputTokens")),
                    **{name: usage.get(name) for name in ("cacheRead", "cacheWrite", "output")},
                    "estimatedUsd": record["estimatedUsd"], "reservedUsd": record["reservedUsd"]})
    def fmt(value):
        return "—" if value is None else f"{value:.3f}"
    summary, total = data["summary"], data["totalUsage"]
    lines = ["# Pi 自进化 V2：随机 40 题 A/B/C 完整报告", "",
        f"从固定版本的 {plan['populationCount']} 题中，按工具、模态和资源声明得到 {plan['eligibleCount']} 道可适配文本题。"
        f"随机种子 {plan['seed']}，无放回抽取 40 题；名单在模型请求前固定，失败题没有替换。", "",
        f"题型：{json.dumps(plan['sampleKinds'], ensure_ascii=False)}。每题一个独立空库，学习 1 次，A/B/C 各 1 次。"
        "A 无经验；B 获得首次学习的完整可见轨迹；C 查询冻结的 V2 结构化经验。", "",
        "做题、复盘、独立复核、模拟用户和评分均为 deepseek-flash，分别独立会话。向量模型 qwen3-vl-embedding，1024 维。"
        "未改变 V2 核心学习策略、官方 grader 或得分公式。", "",
        f"Pi 基线 `{tasks and optional(Path(plan['configurations'][0]['configuration']), {})['piCommit']}`；"
        f"Claw-Eval `{optional(Path(plan['configurations'][0]['configuration']), {})['clawCommit']}`。未提交改动及全部适配源码哈希见 plan.json 的 coreVariant。", "",
        "## 完成率和得分", "", "| 组别 | 已评分 / 计划 | 通过 / 已评分 | 已评分题均分 | 全 40 题均分 |",
        "| --- | ---: | ---: | ---: | ---: |"]
    for group, values in summary["groups"].items():
        lines.append(f"| {group} | {values['scored']}/40 | {values['passed']}/{values['scored']} | {fmt(values['meanOfScored'])} | {fmt(values['meanOfAll40'])} |")
    paired = summary["pairedComplete"]
    lines.extend(["", f"三组均有有效评分的同题集合：{paired['tasks']}/40。该集合中的均分："
        + "，".join(f"{group} {fmt(value['mean'])}（通过 {value['passed']}/{paired['tasks']}）" for group, value in paired["groups"].items()) + "。",
        f"同题均差 C−A {fmt(paired['C-A']['meanDifference'])}，C−B {fmt(paired['C-B']['meanDifference'])}。",
        f"C 有 {summary['cReceivedExperience']}/40 题能核对经验正文进入真实模型请求；仅阅读或参数一致不证明因果收益。", "",
        "缺失评分保持缺失，不能当作零分或通过；不同组的已评分集合可能不同，直接比较其均分需同时查看配对集合。"
        "每组只有一次，不计算 Pass@3、Pass^3，也不代表对新任务的泛化收益。", "",
        "## 全部 40 题", "", "| # | 任务 | 类型 | A 分 / 通过 | B 分 / 通过 | C 分 / 通过 | C−A | C−B | C 收到技能 / 记忆版本 |",
        "| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |"])
    for task in tasks:
        a, b, c = task["rows"]
        scores = [row["score100"] for row in (a, b, c)]
        displays = [f"{fmt(row['score100'])} / {'通过' if row['passed'] else '未过' if row['passed'] is not None else row['status']}" for row in (a, b, c)]
        ev = c["experience"]
        delivered = f"{len(ev['deliveredSkillIds'])}/{len(ev['deliveredMemoryIds'])}" if ev else "—"
        delta_a = scores[2] - scores[0] if None not in (scores[2], scores[0]) else None
        delta_b = scores[2] - scores[1] if None not in (scores[2], scores[1]) else None
        lines.append(f"| {task['position'] + 1} | {task['taskId']} | {task['kind']} | {' | '.join(displays)} | {fmt(delta_a)} | {fmt(delta_b)} | {delivered} |")
    lines.extend(["", "## 失败与缺失", ""])
    missing = [row for row in rows if row["status"] != "scored"]
    if not missing:
        lines.append("120 次正式运行均取得评分。Agent 达到轮数或输出限制但仍按登记规则评分的情况见 executionStatus。")
    for task in tasks:
        if task["campaignFailure"]:
            last = task["campaignFailure"]["traceback"].strip().splitlines()[-1]
            lines.append(f"- {task['taskId']}：{last}")
        for row in task["rows"]:
            if row["status"] != "scored":
                lines.append(f"- {row['taskId']} / {row['group']}：{row['status']}；{row['failure'] or '前置阶段未通过，未启动此组'}")
    lines.extend(["", "## 全阶段用量和费用", "",
        "费用是冻结目录价格估算，并非账单；不要求人工核对。未知计费保留请求和预留值。学习与经验生成已经计入，未只统计 C 主任务。",
        "", "| 阶段 | 请求/预留数 | 非缓存输入 | 缓存读 | 缓存写 | 输出 | 已知美元估价 | 未知数 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"])
    for name, usage in data["phaseUsage"].items():
        lines.append(f"| {name} | {usage['requests']} | {usage['input']} | {usage['cacheRead']} | {usage['cacheWrite']} | {usage['output']} | {usage['reportedEstimatedUsd']:.6f} | {usage['unknownUsageRequests']} |")
    lines.extend(["", f"已知费用合计 ${total['reportedEstimatedUsd']:.6f}，未知请求 {total['unknownUsageRequests']}；"
        f"包括未知预留的预算计量 ${total['upperAccountingUsd']:.6f}。单独的向量接线请求只计一次。", "",
        "## 口径与证据", "",
        "官方指标：task_score、各维原始 scores、passed。百分制仅将 task_score 乘 100；通过阈值沿用官方 0.75。"
        "官方评分代码保持固定，但模型、工具适配、经验辅助流程及一次重复属于本项目实验协议，不能作为官方榜单成绩。", "",
        "补充指标：随机子集覆盖、配对分差、经验送达/版本、引用匹配、工具/错误、耗时及全阶段费用。"
        "同题训练后的差异仅描述本次复用表现。全部失败和未开始组列入 120 行明细，没有自动重试或挑选最好记录。", "",
        "协议差异见各 configuration 的 protocolDifferences。文本任务不代表多模态总体。模拟用户和评分可见的私有信息未进入 Pi 输入。"
        "B 的完整轨迹超出输入限制时直接失败，不做临时摘要。", "",
        "产物：complete-results.json（全部配置、120 行、来源/版本/队列、成本和冻结核验）；all-120-attempts.csv；all-requests.csv。"
        "每个 runDir 保留原生 session、provider-requests.jsonl、claw-trace.jsonl、grading.json、工具返回、沙箱产物和错误。"
        "原始学习来源留在主机目录，沙箱删除后仍可追溯；快照和来源在运行前后核对。", ""])
    (folder / "REPORT.md").write_text("\n".join(lines), encoding="utf-8")
    return folder / "REPORT.md"
