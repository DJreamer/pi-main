"""Report official single-trial scores and independently audit the reviewed workflow without rescoring."""

import argparse
import csv
import json
from pathlib import Path
from statistics import mean

import run
import variant_reviewed
from report import request_texts
from report_hybrid import collect_registered, usage_total
from report_v2 import read


def diagnostic_costs(root: Path) -> list[dict]:
    attempts = []
    for path in sorted(root.glob("*/events.jsonl")):
        events = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        sent = [e for e in events if e["event"] == "request"]
        replies = {e["data"]["phase"]: e["data"] for e in events if e["event"] == "response"}
        amounts = [replies.get(e["data"]["phase"], {}).get("estimatedUsd") for e in sent]
        attempts.append({
            "directory": str(path.parent), "requests": len(sent),
            "estimatedUsd": sum(amounts) if all(v is not None for v in amounts) else None,
            "usage": {phase: reply["response"]["usage"] for phase, reply in replies.items()},
            "verdicts": [e["data"] for e in events if e["event"] == "verdict"],
            "failures": [e["data"] for e in events if e["event"] == "failed"],
        })
    return attempts


def workflow_evidence(directory: Path, config: dict) -> dict:
    native = read(directory / "pi-result.json")
    envelope = read(directory / "agent-input.json")
    assert native["workflow"] == envelope["workflow"] == variant_reviewed.WORKFLOW
    events = [(entry.get("customType"), entry.get("data")) for entry in native["entries"] if entry["type"] == "custom"]
    def items(name):
        return [value for event, value in events if event == "evolution-v2-task-" + name]
    selections = items("selection")
    outcomes = items("outcome")
    assert len(selections) == len(outcomes) == 1
    selection, outcome = selections[0], outcomes[0]
    catalog = next(value for event, value in events if event == "evolution-v2-retrieval")
    assert selection["candidates"] == catalog["catalogIds"] and set(selection["ids"]) <= set(catalog["catalogIds"])
    if native["mode"] in ("A", "B"):
        assert not selection["ids"] and not selection["loaded"]
    assert set(selection["loaded"]) == {r["request"]["id"] for r in items("host-read") if r["status"] == "ok"}
    assert len(items("delivery")) == 1 and outcome["delivered"] and outcome["selected"] == selection["loaded"]
    decisions = [json.loads(line) for line in (directory / "decision-provider-requests.jsonl").read_text(encoding="utf-8").splitlines()]
    business = [json.loads(line)["payload"] for line in (directory / "provider-requests.jsonl").read_text(encoding="utf-8").splitlines()]
    assert len(business) == native["requests"] and len(decisions) == native["decisionRequests"]
    assert business and any(r["stopReason"] not in ("error", "aborted") for r in native["responses"]), "No confirmed task-model response."
    assert len(business) + len(decisions) <= envelope["maxTurns"]
    assert [r["phase"] for r in decisions] == (["selection", "delivery_check"] if outcome["checked"] else ["selection"])
    assert outcome["checked"] or items("check-skipped")
    for record in decisions:
        payload = record["payload"]
        tool = "select_skill_versions" if record["phase"] == "selection" else "check_task_delivery"
        assert [t["function"]["name"] for t in payload["tools"]] == [tool]
        assert payload["model"] == config["modelId"] and payload["max_tokens"] <= envelope["maxOutputTokens"]
    if selection["loaded"]:
        assert selection["frame"] and all(any(selection["frame"] in text for text in request_texts(payload)) for payload in business)
    responses = [*native["responses"], *(r["response"] for r in items("selection-response") + items("check-response"))]
    assert sum(msg["usage"]["output"] for msg in responses) <= envelope["maxTotalOutputTokens"]
    return {"chosen": selection["ids"], "loaded": selection["loaded"], "skipped": selection["skipped"],
            "delivered": outcome["delivered"], "checks": items("check"), "repair": items("repair"),
            "matches": outcome["matches"], "verifiedMatches": sum(item["verifiedQuote"] for item in outcome["matches"]),
            "taskRequests": len(business) + len(decisions)}


def generate(plan_path: Path) -> Path:
    data = collect_registered(plan_path, {variant_reviewed.PROTOCOL}, variant_reviewed.VARIANT)
    baseline = data["plan"]["previousResults"]
    if run.digest(Path(baseline["file"])) != baseline["sha256"]:
        raise ValueError("Historical result hash changed.")
    old = {(r["taskId"], r["group"]): r["score"] for r in read(Path(baseline["file"]))}
    config = read(Path(data["plan"]["batches"]["http"]["configuration"]))
    def audit_workflow(row):
        if not row["runDir"] or not (Path(row["runDir"]) / "pi-result.json").exists():
            return None
        try:
            return workflow_evidence(Path(row["runDir"]), config)
        except (AssertionError, OSError, KeyError, StopIteration, ValueError) as exc:
            data["evidenceComplete"] = False
            audit = data["audits"]["http"]
            audit["passed"] = False
            audit["errors"].append({"task": row["taskId"], "group": row.get("group", "learn"), "workflow": repr(exc)})
            return None

    for item in data["learning"]:
        item["workflow"] = audit_workflow(item)
        for review in item["reviews"]:
            raw = read(Path(review["file"]))
            review["critiques"] = raw["critiques"]
            published = [c["publishedRevision"] for c in raw["critiques"] if c.get("publishedRevision")]
            if sorted(published) != sorted(raw["savedIds"]) or any(c["decision"]["verdict"] != "approve" for c in raw["critiques"] if c.get("publishedRevision")):
                raise ValueError("A published proposal lacks its independent approval.")
    for row in data["rows"]:
        row["previousScore"] = old[row["taskId"], row["group"]]
        row["workflow"] = audit_workflow(row)
    old_c = mean(score for (_, group), score in old.items() if group == "C")
    groups = data["groups"]
    complete = all(g["meanScore"] is not None for g in groups.values())
    contrasts = {k: None for k in ("C-oldC", "C-A", "C-B")}
    if complete:
        c = groups["C"]["meanScore"]
        contrasts.update({"C-oldC": c-old_c, "C-A": c-groups["A"]["meanScore"], "C-B": c-groups["B"]["meanScore"]})
    data["meanDifferences"] = contrasts
    data["decisionCosts"] = {role: usage_total([v for v in data["costRecords"] if "/" + role + "-" in v["identity"]])
                             for role in ("review", "critique", "task-selection", "task-delivery_check")}
    data["diagnostics"] = diagnostic_costs(plan_path.parent / "diagnostics")
    output = plan_path.parent / "reviewed-report"
    run.save(output / "comparison.json", data)
    fields = ["taskId", "group", "status", "score", "previousScore", "passed", "failure", "runDir"]
    with (output / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(data["rows"])
    def points(score): return "待完成" if score is None else f"{100*score:.3f}"
    lines = ["# V2 同题复测", "", "每题学习一次，每组各运行一次。官方 grader 给出 score 和 passed。下表采用百分制。", "",
             "| 组 | 已评分 | 平均分 | 通过数 |", "|---|---:|---:|---:|"]
    lines.extend(f"| {k} | {g['scored']}/{g['planned']} | {points(g['meanScore'])} | {g['passed']} |" for k,g in groups.items())
    old_a = mean(score for (_, group), score in old.items() if group == "A")
    lines += ["", f"历史八题均分为 A {points(old_a)}、C {points(old_c)}。A 和 C 当时各通过五题。",
              " / ".join(f"{k} {points(v)}" for k,v in contrasts.items()) + "。",
              "", "| 任务 | A | B | C | 旧 C | C−旧 C | C−A | C−B |", "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for task_id in data["plan"]["batches"]["http"]["taskIds"]:
        scores = {r["group"]: r["score"] for r in data["rows"] if r["taskId"] == task_id}
        diffs = [scores["C"]-scores[k] if scores["C"] is not None and scores[k] is not None else None for k in ("A", "B")]
        prior = old[task_id, "C"]
        change = scores["C"] - prior if scores["C"] is not None else None
        lines.append("| " + task_id + " | " + " | ".join(points(v) for v in [scores["A"],scores["B"],scores["C"],prior,change,*diffs]) + " |")
    lines += ["", "证据核验" + ("已完整通过。" if data["evidenceComplete"] else "尚未完整通过，详见 comparison.json。"),
              "逐次失败、来源、复核意见、选中版本、实际送达、参数及产物引文见 comparison.json。引文一致是补充指标。",
              "本轮使用已诊断的八道 HTTP 题。B 的学习历史可能影响评分模型判断。每组单次不估计重复运行成功概率或新题收益。",
              f"批次估算合计 USD {data['totalUsage']['estimatedUsd']}，包含复核、选技能及交付检查。",
              f"另有 {len(data['diagnostics'])} 次诊断尝试，逐次费用见 comparison.json 的 diagnostics。"]
    (output / "REPORT.md").write_text("\n".join(lines)+"\n", encoding="utf-8")
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    print(generate(parser.parse_args().plan.resolve()))
