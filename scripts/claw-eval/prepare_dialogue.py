"""Prepare eight independent multi-turn A/B/C tasks and a separate one-task wiring pilot."""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sys
from uuid import uuid4

import dialogue_continuation
import dialogue_eval
import freeze_files
import novada_serp
import run
import variant_dialogue as protocol
from dialogue_backend import check_task
from prepare_bm25 import configurations


def write_launchers(directory, *, continuation=False):
    root = os.path.relpath(run.ROOT, directory)
    python = f'"{sys.executable}" -B -X utf8'
    action = f'{python} scripts\\claw-eval\\dialogue_eval.py --plan "%~dp0plan.json"'
    steps = {
        "01-离线检查.cmd": [
            'cd /d "packages\\coding-agent"',
            'node "..\\..\\node_modules\\vitest\\dist\\cli.js" --run test/suite/evolution-dialogue.test.ts test/suite/evolution-v2-reviewed.test.ts',
            'cd /d "..\\.."',
            f'{python} -m unittest discover -s scripts\\claw-eval -p test_dialogue.py',
            f'{python} -m unittest discover -s scripts\\claw-eval -p test_novada_serp.py',
            f'{action} verify',
        ],
        "02-模型与向量接线-一次Qwen.cmd": [
            f'{action} verify',
            f'{python} scripts\\claw-eval\\run.py preflight --config "%~dp0pilot.json" --output "%~dp0models-preflight.json"',
            f'{python} scripts\\claw-eval\\probe_hybrid.py --config "%~dp0pilot.json"',
        ],
        "03-房贷多轮试跑-付费.cmd": [f'{action} pilot'],
        "04-网页搜索与Docker接线-一次搜索.cmd": [f'{action} web'],
        "05-正式八题-付费.cmd": [f'{action} eight'],
        "06-生成对照报告.cmd": [f'{action} report', 'start "" "%~dp0report\\REPORT.md"'],
    }
    if continuation:
        steps = {"04a-搜索适配离线检查.cmd": [
                    f'{python} -m unittest discover -s scripts\\claw-eval -p test_novada_serp.py',
                    f'{python} -m unittest discover -s scripts\\claw-eval -p test_dialogue.py',
                    f'{action} verify'],
                 "04b-新接口一次真实搜索.cmd": [
                    f'{python} -m unittest discover -s scripts\\claw-eval -p test_novada_serp.py',
                    f'{action} web'],
                 "05-正式八题-付费.cmd": steps["05-正式八题-付费.cmd"],
                 "06-生成对照报告.cmd": steps["06-生成对照报告.cmd"]}
    for name, commands in steps.items():
        lines = ["@echo off", "setlocal DisableDelayedExpansion", "chcp 65001 >nul",
                 f'cd /d "%~dp0{root}"', "if errorlevel 1 goto failed"]
        for command in commands:
            lines.extend([command, "if errorlevel 1 goto failed"])
        lines.extend(["echo 完成。", "pause", "exit /b 0", ":failed", "echo 本步失败，原始证据已保留。", "pause", "exit /b 1"])
        (directory / name).write_bytes(("\r\n".join(lines) + "\r\n").encode("utf-8"))


def prepare(directory):
    directory = directory.resolve()
    if directory.exists():
        raise FileExistsError("计划目录已存在，请保留原计划。")
    project = json.loads((run.ROOT / ".pi/evolution.json").read_text(encoding="utf-8"))
    price = project["retrieval"]["pricing"]
    base = configurations(protocol.IMAGE, stage="ten", usd_per_cny=price["usdPerCny"],
                          conversion_basis=price["conversionBasis"])["http"]
    variant = protocol.create_variant(run.ROOT)
    plan = {"protocol": protocol.PROTOCOL, "piCommit": base["piCommit"], "clawCommit": base["clawCommit"],
            "taskIds": protocol.TASKS, "learningRuns": 8, "formalRuns": 24,
            "pilotLearningRuns": 1, "pilotFormalRuns": 3, "executionStarted": False, "batches": {}, "taskInputHashes": {}}
    configs = {}
    for stage in ("pilot", "eight"):
        config = {**base, "coreVariant": variant, "experimentProtocol": protocol.PROTOCOL, "dialogueStage": stage,
                  "webSearchTransport": novada_serp.TRANSPORT,
                  "purpose": f"same-task-multiturn-{stage}", "cases": protocol.cases(stage), "workflow": project["workflow"],
                  "imageId": protocol.IMAGE, "simulatorModel": protocol.MODEL, "simulatorMaxOutputTokens": 1024,
                  "judgeMaxCallsPerRun": 4, "maxTurns": 25, "timeoutSeconds": 900,
                  "maxCampaignEstimatedUsd": .20 if stage == "pilot" else 1.,
                  "selectionRule": "Eight prespecified public multi_turn task IDs; pilot C01 is separate.",
                  "embeddingProbe": {"directory": str(directory / "embedding-probe"), "maxEstimatedUsd": .001,
                                     "chargeToBatch": stage == "pilot"},
                  "protocolDifferences": [
                      "One real Pi session per dialogue, new simulator context for each independent run, same public task and persona.",
                      "deepseek-flash for actor, simulated user and official judge in distinct conversations; no provider retries.",
                      "Only task-declared business tools plus identical V2 read tools; Bash in a fresh container.",
                      "Normal V2 selection and delivery check per public user message; shared task-wide request, output and time caps.",
                      "Public transcript only for the simulator, grading and B's source. C learns once after the whole conversation.",
                      "One trial per group; no Pass@3 or Pass^3. Separate pilot and eight-task results.",
                      novada_serp.PROTOCOL_NOTE,
                  ]}
        config.pop("priorAttempts", None)
        config.pop("repairReason", None)
        if project["retrieval"] != config["retrieval"]:
            raise ValueError("Project retrieval differs from the selected baseline.")
        run.verify_versions(config)
        output = run.ROOT / ".artifacts/claw-eval/runs" / f"{directory.name}-{stage}"
        if output.exists():
            raise FileExistsError(output)
        for case in config["cases"]:
            folder = run.DEFAULT_UPSTREAM / "tasks" / case["taskId"]
            task = run.TaskDefinition.from_yaml(folder / "task.yaml")
            check_task(task)
            run.public_envelope(task, config, directory, directory, "learn", None)
            plan["taskInputHashes"][task.task_id] = {
                p.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(p)
                for p in sorted(folder.rglob("*")) if p.is_file() and "__pycache__" not in p.parts}
        configs[stage] = config
        plan["batches"][stage] = {"config": f"{stage}.json", "runDir": str(output)}
    directory.mkdir(parents=True, exist_ok=False)
    for stage, config in configs.items():
        path = directory / plan["batches"][stage]["config"]
        run.save(path, config)
        plan["batches"][stage]["sha256"] = run.digest(path)
    run.save(directory / "plan.json", plan)
    run.save(directory / "搜索计费.json", novada_serp.TARIFF)
    write_launchers(directory)
    return plan


def prepare_continuation(directory, parent_path, response_path=None):
    """Keep the completed pilot and attach an independently registered search transport."""
    directory, parent_path = directory.resolve(), parent_path.resolve()
    output = run.ROOT / ".artifacts/claw-eval/runs" / f"{directory.name}-eight"
    if directory.exists() or output.exists():
        raise FileExistsError("请选择全新的计划和正式结果目录。")
    source = dialogue_eval.read(parent_path)
    previous_post = None
    if "continuedFrom" in source:
        previous_post = parent_path
        parent_path = Path(source["continuedFrom"]["plan"])
    parent = dialogue_eval.read(parent_path) if previous_post else source
    evidence = dialogue_continuation.response_evidence(response_path) if response_path else None
    proof = dialogue_continuation.capture(parent_path, previous_post, evidence)
    old, _ = dialogue_eval.config_for(parent_path, "eight")
    pilot, pilot_dir = dialogue_eval.config_for(parent_path, "pilot")
    dialogue_eval.confirm_pilot(parent_path)
    versions = dialogue_eval.read(pilot_dir / "versions.json")
    if (old["coreVariant"] != pilot["coreVariant"] or versions["coreVariant"] != pilot["coreVariant"]
            or versions["configurationSha256"] != parent["batches"]["pilot"]["sha256"]):
        raise ValueError("房贷试跑版本与原登记不符。")
    freeze_files.verify_archive(pilot_dir / "core-variant-source.zip",
                                {p: f["sha256"] for p, f in pilot["coreVariant"]["files"].items()})
    config = {**old, "coreVariant": protocol.create_variant(run.ROOT), "webSearchTransport": novada_serp.TRANSPORT,
              "searchContinuation": proof, "protocolDifferences": [
                  *old["protocolDifferences"], novada_serp.PROTOCOL_NOTE, dialogue_continuation.ACCOUNTING_NOTE]}
    if previous_post:
        config["protocolDifferences"].append(dialogue_continuation.DECODER_NOTE)
    if evidence:
        config["protocolDifferences"].append(dialogue_continuation.URL_NOTE)
    run.verified_embedding_probe(dialogue_continuation.original_config(config))
    run.verify_versions(config)
    directory.mkdir(parents=True, exist_ok=False)
    path = directory / "eight.json"
    run.save(path, config)
    plan = {**parent, "continuedFrom": proof, "batches": {
        "pilot": {**parent["batches"]["pilot"], "config": str(parent_path.parent / "pilot.json")},
        "eight": {"config": path.name, "sha256": run.digest(path), "runDir": str(output)}}}
    run.save(directory / "plan.json", plan)
    run.save(directory / "搜索计费.json", novada_serp.TARIFF)
    write_launchers(directory, continuation=True)
    return plan


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--continue-from", type=Path, metavar="PLAN", help="沿用原试跑，为已留证的搜索接线失败登记一次新检查。")
    parser.add_argument("--response-evidence", type=Path, metavar="JSON", help="登记已下载的 Novada 页面 JSON，以便离线复核链接解析。")
    parser.add_argument("--open-folder", action="store_true")
    args = parser.parse_args()
    directory = args.output or run.ROOT / ".artifacts/claw-eval/manual" / ("dialogue-" + datetime.now().strftime("%Y%m%d") + "-" + uuid4().hex[:6])
    if args.continue_from:
        plan = prepare_continuation(directory, args.continue_from, args.response_evidence)
        step = "04b-新接口一次真实搜索.cmd" if "previousPost" in plan["continuedFrom"] else "04a-搜索适配离线检查.cmd"
        print(f"已沿用已完成的房贷试跑。请双击 {step}。\n{directory.resolve()}")
    else:
        prepare(directory)
        print(f"已准备独立房贷试跑与正式八题。请双击 01-离线检查.cmd。\n{directory.resolve()}")
    if args.open_folder:
        os.startfile(directory.resolve())
