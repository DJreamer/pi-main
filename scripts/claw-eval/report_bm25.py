"""Report the BM25 variant separately, using original saved official scores and complete cost evidence."""

from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path

import run
from report_hybrid import collect_registered, markdown as hybrid_markdown
from variant_bm25 import PROTOCOLS, VARIANT


def collect(plan_path: Path) -> dict:
    data = collect_registered(plan_path, PROTOCOLS, VARIANT)
    data["lexical"] = data["plan"]["retrieval"]["lexical"]
    budget = data["recallBudget"] = data["plan"]["recallBudget"]
    for row in data["rows"]:
        row["recalls"] = []
        native_path = Path(row["runDir"]) / "pi-result.json" if row["runDir"] else None
        if native_path and native_path.exists():
            native = json.loads(native_path.read_text(encoding="utf-8"))
            if native.get("recallBudget") != budget:
                raise ValueError("Native Pi recall budget differs from preregistration.")
            row["recalls"] = [entry["data"] for entry in native["entries"] if entry["type"] == "custom"
                and entry.get("customType") == "evolution-v2-retrieval"]
            for recall in row["recalls"]:
                if recall["budget"] != budget or len(recall["selectedMemoryIds"]) > budget["memoryItems"] or len(recall["catalogIds"]) > budget["catalogItems"]:
                    raise ValueError("Automatic recall exceeds the registered item limits or uses another budget.")
                if any(len(recall[field].encode("utf-16-le")) // 2 > budget[limit] for field, limit in
                    (("memoryContent", "memoryChars"), ("catalogContent", "catalogChars"))):
                    raise ValueError("Automatic recall exceeds the registered character budget.")
        for event in row["rankings"]:
            if event["lexical"] != data["lexical"]:
                raise ValueError("Actual BM25 parameters differ from preregistration.")
            if any(rank["keywordAlgorithm"] != "bm25" or rank["bm25"] is None for rank in event["ranks"]):
                raise ValueError("A BM25 result contains a different keyword scoring method.")
    return data


def markdown(data: dict) -> str:
    text = hybrid_markdown(data).replace("# Pi V2 混合检索对照报告", "# Pi V2：BM25＋Qwen 向量对照报告", 1)
    return text + "\n## BM25 补充记录\n\n" + f"算法与参数：{json.dumps(data['lexical'], ensure_ascii=False)}。\n\n" + \
        "keywordScore 在本协议中为 BM25 分数。每条排名保存 N、平均文档长度、当前长度，以及命中词的 TF、DF、IDF 和分项贡献；零分和空结果也保留。\n\n" + \
        "BM25 在本地计算，不新增模型请求。pi-terms-v2 只做 NFKC 规范化、转小写及删除纯空白/纯标点片段；保留单字、纯数字、原停用词及符号，不主动拆驼峰或标识符。与此前 pi-terms-v1 的结果分开报告。\n\n" + \
        f"自动展示预算：{json.dumps(data['recallBudget'], ensure_ascii=False)}。两路候选窗口各 50 不变；偏好优先且占用 memory 名额，先取前 20 条 memory/前 10 个 skill 目录项，再应用字符预算。超预算不截断、不用低排名凑数；未展示的经验仍可主动查询。技能全文按需读取，由主任务模型决定是否参考，不增加筛选模型调用。comparison.json 的 recalls 保存实际预算、选择及跳过原因。\n"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.plan.resolve())
    output = args.plan.resolve().parent / "bm25-report"
    run.save(output / "comparison.json", data)
    (output / "REPORT.md").write_text(markdown(data), encoding="utf-8")
    fields = ["taskId", "group", "trial", "batch", "status", "score", "passed", "modelRequests", "automaticMemories",
        "catalogSkills", "fullSkillReads", "actualReadDeliveries", "indexId", "input", "output", "cacheRead", "cacheWrite",
        "estimatedCny", "estimatedUsd", "failure", "runDir"]
    with (output / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows({**row, **row["usage"]} for row in data["rows"])
    print(json.dumps({"report": str(output / "REPORT.md"), "estimatedUsd": data["totalUsage"]["estimatedUsd"],
        "audits": data["audits"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
