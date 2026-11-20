"""Register and run only the final three dialogue tasks after an evidenced fetch-transport failure."""

import argparse
import csv
import json
import os
from pathlib import Path
import sys
import time
import traceback
from uuid import uuid4

import dialogue_continuation
import dialogue_eval
import freeze_files
import run
import variant_dialogue as protocol
from dialogue_backend import DialogueBackend, check_task, web_settings
from report_dialogue import inspect_batch, markdown


def remaining_cases(records, failure, execution):
    """Reject score-based repeats and accept only the fixed five-complete/one-failed task boundary."""
    expected = {(task, group) for task in protocol.TASKS[:5] for group in ("A", "B", "C")}
    identities = [(row["taskId"], row["group"]) for row in records]
    if (len(identities) != len(expected) or set(identities) != expected
            or any(row["status"] != "scored" or row["trial"] != 1
                   or not row["memoryUnchanged"] or not row["sourcesUnchanged"] for row in records)):
        raise ValueError("继续范围必须是前五题已评分、末三题均未开始正式运行；不能按成绩挑选重跑。")
    reason = "RuntimeError: Tool transport failed for web_fetch (HTTP 500)."
    if (failure.get("executionStatus") != "infrastructure_failure" or failure.get("freezeAllowed") is not False
            or failure.get("failure") != reason or execution != {"failure": reason, "hasPiResult": False}):
        raise ValueError("只允许已留证且没有完整 Pi 结果的餐饮题网页传输故障重试。")
    return protocol.cases("completion")


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def original_state(plan_path):
    """Validate old scores, frozen sources and the failed learning without changing their directory."""
    plan = read(plan_path)
    config, directory = dialogue_eval.config_for(plan_path, "eight")
    if read(directory / "preregistered.json") != config:
        raise ValueError("旧正式批次与原配置不符。")
    project = directory / "projects" / protocol.TASKS[5]
    attempts = list(project.glob("learn-*"))
    if len(attempts) != 1 or (attempts[0] / "pi-result.json").exists():
        raise ValueError("原餐饮学习不再是唯一且未完成的尝试。")
    records = read(directory / "results.json")
    cases = remaining_cases(records, read(project / "learning-status.json"), read(attempts[0] / "execution-status.json"))
    if any((directory / "projects" / case["taskId"]).exists() for case in cases[1:]):
        raise ValueError("后两题已有来源，不能作为未运行任务重开。")
    inspect_batch("original-eight", config, directory)
    freeze_files.verify_archive(directory / "core-variant-source.zip",
                                {name: proof["sha256"] for name, proof in config["coreVariant"]["files"].items()})
    return plan, config, directory, attempts[0]


def read_prepared(plan_path):
    """Check the amendment, original evidence and exact task/configuration hashes before use."""
    plan_path = plan_path.resolve()
    plan = read(plan_path)
    config_path = plan_path.parent / "completion.json"
    if (plan["protocol"] != protocol.COMPLETION_PROTOCOL or plan["taskIds"] != list(protocol.TASKS[5:])
            or plan["configurationSha256"] != run.digest(config_path)):
        raise ValueError("继续计划的协议、题目或配置已变化。")
    config = read(config_path)
    proof = config["completionFrom"]
    parent_path = Path(proof["plan"])
    if run.digest(parent_path) != proof["planSha256"]:
        raise ValueError("旧计划发生变化。")
    parent, original, directory, failed = original_state(parent_path)
    evidence_path = Path(proof["evidenceManifest"])
    if run.digest(evidence_path) != proof["evidenceManifestSha256"]:
        raise ValueError("旧实验清单发生变化。")
    evidence = read(evidence_path)
    if (str(directory) != proof["runDir"] or run.manifest(directory) != evidence["files"]
            or evidence["directory"] != str(directory) or str(failed) != proof["retryOf"]):
        raise ValueError("旧实验、失败学习或原生文件发生变化。")
    repair_path = Path(proof["repairProof"])
    if run.digest(repair_path) != proof["repairProofSha256"]:
        raise ValueError("已通过离线检查的修复登记发生变化。")
    repair = read(repair_path)
    if (repair["protocol"] != "dialogue-web-fetch-timeout-repair-offline-v1"
            or repair["campaign"] != evidence or repair["paidExecutionAvailable"] is not False):
        raise ValueError("离线修复不属于本次中断的八题实验。")
    expected = protocol.completion_configuration(original, proof, config["coreVariant"])
    if config != expected or config["cases"] != protocol.cases("completion"):
        raise ValueError("继续配置改变了原模型、主任务规则或总预算。")
    tested = repair["sourceVariant"]["files"]
    files = config["coreVariant"]["files"]
    for name in ("scripts/claw-eval/dialogue_backend.py", "scripts/claw-eval/test_dialogue.py"):
        if files[name] != tested[name]:
            raise ValueError("网页超时处理不是已通过离线检查的版本。")
    changed = {name for name in original["coreVariant"]["files"].keys() | files.keys()
               if original["coreVariant"]["files"].get(name) != files.get(name)}
    allowed = {"scripts/claw-eval/" + name for name in (
        "dialogue_backend.py", "test_dialogue.py", "MULTITURN.md", "run.py", "variant_dialogue.py",
        "dialogue_completion.py", "test_dialogue_completion.py")}
    if not changed <= allowed:
        raise ValueError("继续入口包含核心策略或未经登记的源码改动。")
    if plan["taskInputHashes"] != parent["taskInputHashes"]:
        raise ValueError("继续计划改变了原始任务清单。")
    for case in config["cases"]:
        task_path = run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
        task = run.TaskDefinition.from_yaml(task_path)
        check_task(task)
        current = {path.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(path)
                   for path in task_path.parent.rglob("*") if path.is_file() and "__pycache__" not in path.parts}
        if current != plan["taskInputHashes"][case["taskId"]]:
            raise ValueError("官方任务或评分文件发生变化。")
    output = run.ROOT / ".artifacts/claw-eval/runs" / f"{plan_path.parent.name}-completion"
    if str(output) != plan["runDir"] or output.resolve() == directory.resolve():
        raise ValueError("继续结果必须使用独立目录。")
    wiring = parent_path.parent / "web-preflight"
    saved = read(wiring / "manifest.json")
    current = run.manifest(wiring)
    current.pop("manifest.json")
    status = read(wiring / "result.json")
    if (current != saved or not status["passed"] or status["imageId"] != config["imageId"]
            or status["configSha256"] != parent["batches"]["eight"]["sha256"]):
        raise ValueError("原搜索与 Docker 接线证据发生变化。")
    records = read(directory / "cost-ledger.json")["requests"]
    ledger = run.Ledger(config, plan_path.parent / "unwritten-validation-ledger.json")
    ledger.records.update(records)
    ledger.require_settled()
    if ledger.total_upper() >= config["maxCampaignEstimatedUsd"]:
        raise ValueError("原批次和失败尝试已用完登记的总预算。")
    return config, output, original, directory, failed, records


def verify(plan_path):
    config, *_ = read_prepared(plan_path)
    run.verify_versions(config)
    original = read(Path(config["completionFrom"]["runDir"]) / "preregistered.json")
    run.verified_embedding_probe(dialogue_continuation.original_config(original))
    print("继续登记核验通过：保留旧成绩；餐饮学习明确重试一次，后两题首次运行；不增加总预算。")


def prepare(directory, parent_path, repair_path):
    directory, parent_path, repair_path = directory.resolve(), parent_path.resolve(), repair_path.resolve()
    output = run.ROOT / ".artifacts/claw-eval/runs" / f"{directory.name}-completion"
    if directory.exists() or output.exists():
        raise FileExistsError("请选择全新的继续计划和结果目录。")
    parent, original, old_directory, failed = original_state(parent_path)
    repair = read(repair_path)
    if repair["campaign"] != {"directory": str(old_directory), "files": run.manifest(old_directory)}:
        raise ValueError("旧实验与离线修复登记不符。")
    directory.mkdir(parents=True, exist_ok=False)
    evidence = directory / "original-evidence.json"
    run.save(evidence, repair["campaign"])
    proof = {"plan": str(parent_path), "planSha256": run.digest(parent_path), "runDir": str(old_directory),
             "evidenceManifest": str(evidence), "evidenceManifestSha256": run.digest(evidence),
             "repairProof": str(repair_path), "repairProofSha256": run.digest(repair_path), "retryOf": str(failed)}
    config = protocol.completion_configuration(original, proof, protocol.create_completion_variant(run.ROOT))
    path = directory / "completion.json"
    run.save(path, config)
    plan = {"protocol": protocol.COMPLETION_PROTOCOL, "taskIds": list(protocol.TASKS[5:]),
            "taskInputHashes": parent["taskInputHashes"], "configurationSha256": run.digest(path),
            "runDir": str(output), "newLearningRuns": 3, "newFormalRuns": 9, "executionStarted": False}
    run.save(directory / "plan.json", plan)
    verify(directory / "plan.json")
    python = f'"{sys.executable}" -B -X utf8'
    action = f'{python} scripts\\claw-eval\\dialogue_completion.py --plan "%~dp0plan.json"'
    steps = {"08-继续末三题-餐饮学习重试一次.cmd": [
                 f'{python} -m unittest discover -s scripts\\claw-eval -p test_dialogue_completion.py',
                 f'{action} verify', f'{action} run'],
             "09-查看分版本报告.cmd": [f'{action} report', 'start "" "%~dp0report\\REPORT.md"']}
    for name, commands in steps.items():
        lines = ["@echo off", "setlocal DisableDelayedExpansion", "chcp 65001 >nul",
                 f'cd /d "%~dp0{os.path.relpath(run.ROOT, directory)}"', "if errorlevel 1 goto failed"]
        for command in commands:
            lines.extend([command, "if errorlevel 1 goto failed"])
        lines.extend(["echo 完成。", "pause", "exit /b 0", ":failed", "echo 本步失败，所有原始记录保留。", "pause", "exit /b 1"])
        (directory / name).write_bytes(("\r\n".join(lines) + "\r\n").encode("utf-8"))
    (directory / "README.md").write_text(
        "# 末三题独立继续评测\n\n双击 `08-继续末三题-餐饮学习重试一次.cmd`。先执行离线用例及静态登记核验，随后启动 3 次学习、9 次正式运行。\n\n"
        "前五题成绩和餐饮题第一次失败原样保留。本批餐饮学习为明确登记的基础设施重跑；无障碍设计、库存管理是首次运行。"
        "所有新项目均从空库开始，不读取前五题经验。每题学习完成后冻结，再执行 A/B/C 各一次。\n\n"
        "做题、复盘、模拟用户、官方评分均用原来的 deepseek-flash。模型、工具声明、输出与主任务预算不变。"
        "本地网页工具的外层等待为已离线验证的 45 秒，官方抓页仍为 30 秒。前批全部费用和失败预留只计入一次，总上限仍为原来的 1 美元。\n\n"
        "报告分开列出旧五题、新三题和旧餐饮失败；不合并成原协议下的完整八题结论。再次点击不会自动重跑；失败时保留来源和缺分。\n",
        encoding="utf-8")
    report(directory / "plan.json")
    return directory


class CompletionBackend(DialogueBackend):
    def __init__(self, config, key, tariff):
        super().__init__(config, key, tariff)
        self.original_learning = config["completionFrom"]["retryOf"]

    def prepare_training(self, task, case, project):
        retry = task.task_id == protocol.TASKS[5]
        run.save(project / "learning-attempt.json", {"taskId": task.task_id, "attempt": 2 if retry else 1,
            "retryOf": self.original_learning if retry else None,
            "reason": "retained web_fetch transport failure; explicit infrastructure retry" if retry else None,
            "rule": "Start in an empty project; never load a preceding task or partial learning transcript."})
        return super().prepare_training(task, case, project)


def execute(plan_path):
    verify(plan_path)
    config, output, original, _, _, records = read_prepared(plan_path)
    if output.exists():
        raise FileExistsError("此继续批次已有记录，请打开 09 查看；不会自动重跑。")
    parent_path = Path(config["completionFrom"]["plan"])
    tariff, _ = dialogue_eval.probe_records(parent_path, original)
    key = run.credentials()
    backend = CompletionBackend(config, key, tariff)
    backend.web_probe_records = records
    try:
        run.campaign(config, output, key, backend=backend)
    except BaseException:
        if output.exists():
            run.save(output / f"campaign-failure-{uuid4().hex[:8]}.json", {"at": time.time(), "traceback": traceback.format_exc()})
        raise
    finally:
        report(plan_path)


def report(plan_path):
    config, output, original, old_directory, failed, prior = read_prepared(plan_path)
    old = inspect_batch("original-eight", original, old_directory)
    old["rows"] = [row for row in old["rows"] if row["task"] in protocol.TASKS[:5]]
    old["costs"] = {}
    new = inspect_batch("completion", config, output)
    if (output / "cost-ledger.json").exists():
        current = read(output / "cost-ledger.json")["requests"]
        if any(current.get(identity) != record for identity, record in prior.items()):
            raise ValueError("继续账本修改或遗漏了原请求。")
    if (output / "core-variant-source.zip").exists():
        freeze_files.verify_archive(output / "core-variant-source.zip",
                                    {name: proof["sha256"] for name, proof in config["coreVariant"]["files"].items()})
    folder = plan_path.parent / "report"
    folder.mkdir(exist_ok=True)
    run.save(folder / "comparison.json", {"originalFive": old, "newThree": new, "retainedFailedLearning": str(failed),
        "protocolAmendment": protocol.COMPLETION_NOTE, "originalCostLedger": str(old_directory / "cost-ledger.json"),
        "rule": "New ledger includes every original request once. Cost columns below are cumulative, not additional."})
    with (folder / "per-task.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.writer(stream)
        writer.writerow(["接线版本", "任务", "组", "状态", "官方百分制", "通过", "失败原因", "原始目录"])
        for version, batch in (("original-five", old), ("fetch-repair-three", new)):
            for row in batch["rows"]:
                writer.writerow([version, *(row[key] for key in ("task", "group", "status", "score100", "passed", "reason", "runDir"))])
    lines = ["# 多轮评测：五题原记录与三题独立继续", "",
             "网页接线在正式批次中断后修复。本报告分别列出两个版本；新三题不是原八题协议的无重跑结果。"
             "餐饮题首次学习失败保留，第二次学习明确记为基础设施重跑。其余两题首次运行，每组均仅正式运行一次。", "",
             *markdown("旧版已完成五题（15 次正式运行，原分保留）", old), "",
             *markdown("修复后末三题（3 次学习、9 次正式运行）", new), "",
             "费用表是同一原始总预算的累计值，包含旧五题、旧餐饮失败和全部历史搜索；原费用不再额外相加。"
             "原房贷试跑与向量接线仍保存在原计划的独立报告中。", "",
             "官方指标仍由固定 Claw-Eval grader 及原公式计算。经验送达和学习重试属于本项目补充信息。"
             "两版分别报告，不计算 Pass@3、Pass^3，不声称新任务泛化收益。", "", "旧餐饮失败来源：", "", str(failed), ""]
    path = folder / "REPORT.md"
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "verify", "run", "report"))
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--from-plan", type=Path)
    parser.add_argument("--repair-proof", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        if not all((args.output, args.from_plan, args.repair_proof)):
            parser.error("prepare requires --output, --from-plan and --repair-proof")
        print(prepare(args.output, args.from_plan, args.repair_proof))
    elif args.plan is None:
        parser.error("--plan is required")
    elif args.command == "verify":
        verify(args.plan.resolve())
    elif args.command == "run":
        execute(args.plan.resolve())
    else:
        print(report(args.plan.resolve()))
