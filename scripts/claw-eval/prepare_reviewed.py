"""Prepare a fresh reviewed eight-task HTTP configuration. No model or Docker execution."""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import sys
from uuid import uuid4

import run
import variant_reviewed
from prepare_bm25 import configurations
from prepare_hybrid import prepare_registered
from prepare_v2 import DEFAULT_IMAGE

# Original 24 scored A/B/C arms for the eight tasks used in the diagnosis.
HISTORICAL_RESULTS_SHA256 = "358ea4b6699b69efea7ccab910561c2a322c2bd41432688ca744bebd7ad0068c"

def write_launchers(output: Path, plan: dict) -> None:
    root = os.path.relpath(run.ROOT, output)
    node = shutil.which("node") or "node"
    python = f'"{sys.executable}" -B -X utf8'
    config = '"%~dp0http.json"'
    config_arg = "--config " + config
    batch = plan["batches"]["http"]
    tests = " ".join(f"test/suite/{name}.test.ts" for name in ("evolution-v2-reviewed", "evolution-v2-bridge",
        "evolution-v2-bm25", "evolution-v2-hybrid", "evolution-v2", "evolution-fact-extractor", "evolution-project"))
    python_checks = [
        f'{python} -m unittest discover -s scripts\\claw-eval -p {name}'
        for name in ("test_reviewed.py", "test_bm25.py", "test_hybrid.py", "test_v2.py")
    ]
    scripts = {
        "01-离线回归.cmd": [
            'cd /d "packages\\coding-agent"',
            f'"{node}" "..\\..\\node_modules\\vitest\\dist\\cli.js" --run {tests}',
            'cd /d "..\\.."',
            *python_checks,
        ],
        "01b-继续Python离线回归.cmd": python_checks,
        "02-库存原轨迹复核-一次Flash.cmd": [f'"{node}" scripts\\claw-eval\\replay_reviewed.ts critique "%~dp0diagnostics"'],
        "03-固定联系人技能-最多三次Flash.cmd": [f'"{node}" scripts\\claw-eval\\replay_reviewed.ts skill "%~dp0diagnostics"'],
        "04-模型配置检查.cmd": [f'{python} scripts\\claw-eval\\run.py preflight {config_arg} --output "%~dp0models-preflight.json"'],
        "05-向量接线-一次Qwen.cmd": [f'{python} scripts\\claw-eval\\probe_hybrid.py {config_arg}'],
        "06-正式八题-付费运行.cmd": [f'{python} scripts\\claw-eval\\run.py evaluate {config_arg} --output "{batch["runDir"]}"'],
        "07-生成对照报告.cmd": [f'{python} scripts\\claw-eval\\report_reviewed.py --plan "%~dp0plan.json"'],
    }
    for name, commands in scripts.items():
        content = ["@echo off", "setlocal DisableDelayedExpansion", "chcp 65001 >nul", f'cd /d "%~dp0{root}"', "if errorlevel 1 goto failed"]
        for command in commands:
            content.extend([command, "if errorlevel 1 goto failed"])
        content.extend(["echo 完成。", "pause", "exit /b 0", ":failed", "echo 本步失败，以上输出和已有记录保留。", "pause", "exit /b 1"])
        (output / name).write_bytes(("\r\n".join(content)+"\r\n").encode("utf-8"))


def prepare(output: Path, previous: Path) -> dict:
    project = json.loads((run.ROOT / ".pi/evolution.json").read_text(encoding="utf-8"))
    price = project["retrieval"]["pricing"]
    config = configurations(DEFAULT_IMAGE, stage="ten", usd_per_cny=price["usdPerCny"],
                            conversion_basis=price["conversionBasis"])["http"]
    config.update(workflow=variant_reviewed.WORKFLOW, experimentProtocol=variant_reviewed.PROTOCOL,
                  purpose="reviewed-flash-eight-http", selectionRule="All eight previously diagnosed HTTP tasks.",
                  protocolDifferences=[
                      "One public source run per task, one independent A/B/C run, same-task reuse.",
                      "Flash drafts; an isolated Flash context checks each proposed revision against native evidence; one revision allowed.",
                      "All arms explicitly select from descriptions (including empty) before execution, and check the current deliverable once.",
                      "Selection and final check share the official-task execution limits; full B history, frozen C, same official grader.",
                      "BM25 and Qwen retrieval, identical task and read-only interfaces; dollars reported separately.",
                  ])
    if project.get("workflow") != config["workflow"] or project["retrieval"] != config["retrieval"]:
        raise ValueError("The current project retrieval/quality configuration differs from the registered policy.")
    previous = previous.resolve()
    if run.digest(previous) != HISTORICAL_RESULTS_SHA256:
        raise ValueError("The eight-task historical result differs from the original diagnosed batch.")
    previous_rows = json.loads(previous.read_text(encoding="utf-8"))
    wanted = {(c["taskId"], group) for c in config["cases"] for group in config["groups"]}
    if (len(previous_rows) != len(wanted) or {(row["taskId"], row["group"]) for row in previous_rows} != wanted
            or any(row["trial"] != 1 or row["status"] != "scored" for row in previous_rows)):
        raise ValueError("The historical comparator must contain the original 24 scored arms.")
    plan = prepare_registered(output, {"http": config}, variant_reviewed.create_variant(run.ROOT), stage="eight")
    plan.update(recallBudget=config["recallBudget"], previousResults={"file": str(previous), "sha256": run.digest(previous)})
    run.save(output.resolve() / "plan.json", plan)
    write_launchers(output.resolve(), plan)
    return plan


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--open-folder", action="store_true")
    parser.add_argument("--previous", type=Path, default=run.ROOT / ".artifacts/claw-eval/runs/desktop-v2-bm25-ten-20261118-01-http/results.json")
    args = parser.parse_args()
    output = args.output or run.ROOT / ".artifacts/claw-eval/manual" / ("quality-" + datetime.now().strftime("%Y%m%d") + "-" + uuid4().hex[:6])
    prepared = prepare(output, args.previous)
    print(f"已准备 {prepared['taskCount']} 道 HTTP 任务。模型与服务均由用户手动启动。")
    print(output.resolve())
    if args.open_folder:
        os.startfile(output.resolve())
