"""Produce the paired eight-task comparison from retained evidence, including incomplete attempts."""

import csv
import json
from pathlib import Path
from statistics import mean

import dialogue_continuation
import novada_serp
import run
import variant_dialogue as protocol
from report import request_texts


def optional(path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else default


def experience(directory):
    native = optional(directory / "pi-result.json", {})
    entries = [e for e in native.get("entries", []) if e["type"] == "custom"]
    wire = directory / "provider-requests.jsonl"
    payloads = [json.loads(line)["payload"] for line in wire.read_text(encoding="utf-8").splitlines()] if wire.is_file() else []
    texts = [s for payload in payloads for s in request_texts(payload)]
    tool_messages = {m["tool_call_id"]: m for payload in payloads for m in payload["messages"]
                     if m["role"] == "tool" and "tool_call_id" in m}
    skills, memories, matches = set(), set(), []
    for e in entries:
        data = e.get("data", {})
        if e["customType"] == "evolution-v2-task-selection" and data["loaded"]:
            if data["frame"] and any(data["frame"] in t for t in texts):
                skills.update(data["loaded"])
                bundles = json.loads(data["frame"].split("\n", 1)[1])
                memories.update(m["id"] for bundle in bundles for m in bundle["dependencies"])
        elif e["customType"] == "evolution-v2-retrieval" and data["memoryContent"]:
            if any(data["memoryContent"] in t for t in texts):
                memories.update(data["selectedMemoryIds"])
        elif e["customType"] == "evolution-v2-task-outcome":
            matches.extend(m for m in data["matches"] if m["verifiedQuote"])
        elif e["customType"] == "evolution-v2-read" and data["status"] == "ok":
            message = tool_messages.get(data.get("toolCallId"))
            if message and data["tool"] == "evolution_memory_view":
                body = request_texts({"messages": [message]})
                memories.update(i for i in data["completeIds"] if any(i in text for text in body))
    return {"deliveredSkillIds": sorted(skills), "deliveredMemoryIds": sorted(memories), "verifiedMatches": matches,
            "snapshotItems": len((native.get("library") or {}).get("items", []))}


def inspect_batch(stage, config, root):
    recorded = optional(root / "preregistered.json", None)
    if recorded is not None and config != recorded:
        raise ValueError("Run does not belong to the prepared batch.")
    records = optional(root / "results.json", [])
    keyed = {(r["taskId"], r["group"]): r for r in records}
    expected = {(case["taskId"], group) for case in config["cases"] for group in config["groups"]}
    if len(keyed) != len(records) or not set(keyed) <= expected or any(r["trial"] != 1 for r in records):
        raise ValueError("Unexpected repeat or task in the multi-turn results.")
    rows = []
    for case in config["cases"]:
        task = case["taskId"]
        manifest = optional(root / "projects" / task / "snapshot/manifest.json", None)
        if manifest is not None:
            if (run.manifest(Path(manifest["sourceRoot"])) != manifest["sources"] or
                    run.manifest(Path(manifest["projectRoot"])/".pi/evolution-v2") != manifest["memory"]):
                raise ValueError(f"Frozen multi-turn sources or experience changed for {task}.")
        for group in config["groups"]:
            r = keyed.get((task, group), {})
            row = {"task": task, "group": group, "status": r.get("status", "unstarted"), "score100": None,
                   "passed": None, "reason": r.get("failure"), "runDir": r.get("runDir"), "replies": None,
                   "stop": None, "experience": None}
            if r.get("runDir"):
                directory = Path(r["runDir"])
                dialogue = optional(directory / "dialogue.json", {})
                row.update(replies=dialogue.get("simulatedReplies"), stop=dialogue.get("stop"), experience=experience(directory))
                if r.get("status") == "scored":
                    grading = optional(directory / "grading.json", None)
                    if (not grading or grading["task_score"] != r["score"] or grading["passed"] != r["passed"]
                            or not r["memoryUnchanged"] or not r["sourcesUnchanged"]):
                        raise ValueError("Official score or freeze evidence does not match the recorded run.")
                    row.update(score100=round(100 * grading["task_score"], 4), passed=grading["passed"],
                               dimensions=grading["scores"], executionStatus=r.get("executionStatus"))
            rows.append(row)
    costs = {}
    for identity, record in optional(root / "cost-ledger.json", {}).get("requests", {}).items():
        phase = record["phase"]
        if phase == "background_review":
            phase = "critique" if "/critique-" in identity else "draft_and_revision"
        item = costs.setdefault(phase, {"reservations": 0, "estimatedUsd": 0., "unknown": 0,
                                        "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0})
        item["reservations"] += 1
        amount = record["estimatedUsd"]
        item["unknown"] += amount is None
        item["estimatedUsd"] += amount or 0
        usage = record.get("usage") or {}
        for key in ("input", "output", "cacheRead", "cacheWrite"):
            item[key] += usage.get(key, usage.get("inputTokens", 0) if key == "input" else 0)
    return {"stage": stage, "runDir": str(root), "rows": rows, "costs": costs}


def markdown(title, batch):
    rows = batch["rows"]
    lines = [f"## {title}", "", "| 题目 | A 分 | B 分 | C 分 | C−A | C−B | C 收到的技能 / 记忆版本数 |",
             "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"]
    fmt = lambda x: "—" if x is None else f"{x:.2f}"
    for index in range(0, len(rows), 3):
        a, b, c = rows[index:index+3]
        x, y, z = (r["score100"] for r in (a, b, c))
        ev = c["experience"]
        used = f'{len(ev["deliveredSkillIds"])} / {len(ev["deliveredMemoryIds"])}' if ev is not None else "—"
        lines.append(f'| {a["task"]} | {fmt(x)} | {fmt(y)} | {fmt(z)} | {fmt(z-x if None not in (z,x) else None)} '
                     f'| {fmt(z-y if None not in (z,y) else None)} | {used} |')
    lines.append("")
    if all(r["score100"] is not None for r in rows):
        averages = {}
        for group in ("A", "B", "C"):
            scored = [r for r in rows if r["group"] == group]
            averages[group] = mean(r["score100"] for r in scored)
            lines.append(f'{group} 均分 {averages[group]:.3f}，通过 {sum(r["passed"] for r in scored)}/{len(scored)}。')
        lines.append(f'同题配对均差 C−A {averages["C"]-averages["A"]:+.3f}，C−B {averages["C"]-averages["B"]:+.3f}。')
        received = sum(bool(r["experience"]["deliveredSkillIds"] or r["experience"]["deliveredMemoryIds"])
                       for r in rows if r["group"] == "C")
        lines.append(f'C 有 {received}/{len(rows)//3} 题的模型请求含技能全文或自动加载的记忆。')
        if not received:
            lines.append("本批未观察到经验正文送达。分差本身无法说明结构化经验产生了收益。")
    else:
        lines.append(f'取得官方评分 {sum(r["score100"] is not None for r in rows)}/{len(rows)} 次，整批均分待齐。')
    if batch["costs"]:
        lines.extend(["", "| 费用阶段 | 预留次数 | 已知估价（美元） | 计费未决 |", "| --- | ---: | ---: | ---: |"])
        for name, entry in batch["costs"].items():
            lines.append(f'| {name} | {entry["reservations"]} | {entry["estimatedUsd"]:.6f} | {entry["unknown"]} |')
    return lines


def report(plan_path):
    plan = optional(plan_path, {})
    if plan.get("protocol") != protocol.PROTOCOL:
        raise ValueError("Expected the public multi-turn plan.")
    folder = plan_path.parent / "report"
    folder.mkdir(exist_ok=True)
    batches = {}
    origin = plan_path.parent
    proof = plan.get("continuedFrom")
    for stage in ("eight", "pilot"):
        spec = plan["batches"][stage]
        path = plan_path.parent / spec["config"]
        if run.digest(path) != spec["sha256"]:
            raise ValueError("Prepared configuration hash differs.")
        config = optional(path, {})
        if stage == "eight" and proof:
            if config.get("searchContinuation") != proof:
                raise ValueError("报告与登记的原始接线不一致。")
            dialogue_continuation.original_config(config)
            parent = Path(proof["plan"])
            origin = parent.parent
            pilot = dialogue_continuation.read(parent)["batches"]["pilot"]
            if plan["batches"]["pilot"] != {**pilot, "config": str(origin / "pilot.json")}:
                raise ValueError("房贷试跑的来源目录或版本已改变。")
        batches[stage] = inspect_batch(stage, config, Path(spec["runDir"]))
    web = plan_path.parent / "web-preflight"
    wiring = {"embedding-probe": optional(origin / "embedding-probe/cost-ledger.json", None),
              "web-preflight": optional(web / "cost-ledger.json", None)}
    search_notes = []
    if proof:
        wiring["original-web-preflight"] = optional(origin / "web-preflight/cost-ledger.json", None)
        wiring["original-docker-diagnostics"] = {
            p.name: optional(p, None) for p in (origin / "diagnostics").glob("*.json")}
        linked = dialogue_continuation.prior_charge(plan_path.parent, proof)
        prior = linked[dialogue_continuation.PRIOR_SEARCH_ID]
        amount = prior["estimatedUsd"]
        wiring["prior-search-settlement"] = {dialogue_continuation.PRIOR_SEARCH_ID: prior} if amount is not None else {}
        if "previousPost" in proof:
            wiring["archived-search-requests"] = linked
        charged = (f"已核对扣费 {amount:.6f} 美元" if amount is not None else "已保留原回执，单笔实扣未核实")
        web_status = optional(web / "result.json", {})
        failure = optional(web / "failure.json", {})
        state = "检查通过" if web_status.get("passed") else f'检查失败（{failure["error"]}）' if failure else "待检查"
        receipt_path = web / "serp-receipts.jsonl"
        count = len(receipt_path.read_text(encoding="utf-8").splitlines()) if receipt_path.exists() else 0
        search_notes = ["", "## 搜索接线", "",
                        f"原接线发出一次 GET，返回 HTTP 402，{charged}。房贷试跑和向量接线沿用原始记录。"]
        archived_posts = [(identity, entry) for identity, entry in linked.items()
                          if identity.startswith("prior/post")]
        for index, (_, entry) in enumerate(archived_posts, start=1):
            receipt = entry["receipts"][0]
            search_notes.append(f"历史第 {index} 次 POST 收到 HTTP {receipt['status']}，解析结果为 `{receipt['outcome']}`；原回执与预留记录均保留。")
        response = proof.get("responseEvidence")
        if response:
            search_notes.append(f"用于复核的 Novada 页面 JSON：`{response['requestId']}`，查询 `{response['query']}`，SHA-256 `{response['sha256']}`。")
        search_notes.append(f"当前接线向 `{novada_serp.ENDPOINT}` 提交 POST，{state}。此目录已有 {count} 条外部搜索回执。")
    run.save(folder / "comparison.json", {**batches, "wiringLedgers": wiring})
    with (folder / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.writer(stream)
        writer.writerow(["阶段","任务","组","状态","官方百分制","通过","模拟用户回复数","对话结束原因","运行失败原因","原始证据目录"])
        for stage, batch in batches.items():
            for r in batch["rows"]:
                writer.writerow([stage, *(r[k] for k in ("task","group","status","score100","passed","replies","stop","reason","runDir"))])
    lines = ["# Pi V2 多轮对话对照", "", "每题首次公开对话供学习，随后 A/B/C 分别独立作答一次。"
             "分数来自该题官方 grader，百分制通过线为 75 分。模拟用户和裁判各自使用独立的 deepseek-flash 对话。", "",
             *markdown("正式八题", batches["eight"]), "", *markdown("独立房贷接线试跑", batches["pilot"]), "",
             "经验送达、引文相符与模拟用户回复数属于本项目的补充指标。每组一次只支持描述同题复用表现。"
             "每次回复、真实工具参数、评分明细和费用记录保存在逐任务表所列目录。", *search_notes]
    (folder / "REPORT.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return folder / "REPORT.md"
