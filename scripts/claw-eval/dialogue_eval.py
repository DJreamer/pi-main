"""User-operated entry points for the multi-turn pilot, service check, formal batch and report."""

import argparse
from contextlib import ExitStack, closing
import json
from pathlib import Path
import time
import traceback
from uuid import uuid4

import docker
import dialogue_continuation
import novada_serp
import run
import variant_dialogue as protocol
from claw_eval.config import SandboxConfig
from dialogue_backend import DialogueBackend, TaskTools, check_task, use_local_services, web_service, web_settings
from report_dialogue import report
from sandbox_eval import IsolatedRunner


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def config_for(plan_path, stage):
    plan = read(plan_path)
    if plan["protocol"] != protocol.PROTOCOL or plan["taskIds"] != list(protocol.TASKS):
        raise ValueError("Wrong multi-turn plan.")
    batch = plan["batches"][stage]
    prior = plan.get("continuedFrom")
    if stage == "pilot" and prior:
        parent_path = Path(prior["plan"])
        parent = read(parent_path)
        if (run.digest(parent_path) != prior["planSha256"] or "continuedFrom" in parent
                or batch != {**parent["batches"]["pilot"], "config": str(parent_path.parent / "pilot.json")}
                or plan["taskInputHashes"] != parent["taskInputHashes"]):
            raise ValueError("Historical pilot reference or task hashes changed.")
        return config_for(parent_path, "pilot")
    path = plan_path.parent / batch["config"]
    if run.digest(path) != batch["sha256"]:
        raise ValueError("Prepared configuration changed.")
    config = read(path)
    if config["dialogueStage"] != stage:
        raise ValueError("Pilot and formal configurations must remain separate.")
    if config.get("searchContinuation") != prior:
        raise ValueError("Formal configuration and parent evidence must agree.")
    if prior:
        original = dialogue_continuation.original_config(config)
        run.verified_embedding_probe(original)
    expected = run.ROOT / ".artifacts/claw-eval/runs" / f"{plan_path.parent.name}-{stage}"
    if Path(batch["runDir"]).resolve() != expected.resolve():
        raise ValueError("The recorded run directory does not belong to this stage.")
    for case in config["cases"]:
        task = run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml")
        check_task(task)
        files = {p.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(p)
                 for p in Path(task.task_file).parent.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
        if files != plan["taskInputHashes"][task.task_id]:
            raise ValueError(f"Official task or grader changed: {task.task_id}")
    return config, expected


def confirm_pilot(plan_path):
    config, root = config_for(plan_path, "pilot")
    if not (root / "metrics.json").is_file() or read(root / "preregistered.json") != config:
        raise ValueError("请先完成本计划的独立房贷试跑。")
    rows = read(root / "results.json")
    if (len(rows) != 3 or {r["group"] for r in rows} != {"A", "B", "C"}
            or any(r["status"] != "scored" or not r["memoryUnchanged"] or not r["sourcesUnchanged"] for r in rows)):
        raise ValueError("房贷试跑缺少完整评分或冻结证据。")
    if not any(read(Path(r["runDir"]) / "dialogue.json")["simulatedReplies"] > 0 for r in rows):
        raise ValueError("房贷试跑未观察到一次实际往返。保留此次记录，先检查模拟用户接线。")


def web_probe(plan_path, config):
    use_local_services()
    root = plan_path.parent / "web-preflight"
    if root.exists():
        raise FileExistsError("本次网页接线已有记录，重复点击不会重发搜索。")
    tariff = web_settings(plan_path.parent, config)
    try:
        with closing(docker.from_env()) as client:
            engine = client.version()
            if client.images.get(config["imageId"]).id != config["imageId"] or engine["Os"] != "linux":
                raise ValueError("评测镜像与登记不符。")
    except (docker.errors.DockerException, ValueError) as exc:
        path = plan_path.parent / "diagnostics" / f"docker-{uuid4().hex[:12]}.json"
        run.save(path, {"stage": "web-preflight", "step": "docker_engine_and_image", "errorType": type(exc).__name__,
                        "at": time.time(), "externalRequests": 0, "estimatedUsd": 0})
        raise RuntimeError(f"请打开 Docker Desktop，核对 Linux 引擎与已登记的镜像。本次未发起搜索。记录 {path}") from exc
    prior = (dialogue_continuation.prior_charge(plan_path.parent, config["searchContinuation"])
             if "searchContinuation" in config else {})
    ledger = run.Ledger(config, root / "cost-ledger.json")
    ledger.records.update(prior)
    if ledger.total_upper() + tariff["usdPerSearch"] > config["maxCampaignEstimatedUsd"]:
        raise ValueError("搜索及既有费用已超过正式批次上限。")
    root.mkdir(exist_ok=False)
    if prior:
        ledger.flush()
    task = run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM/"tasks"/protocol.TASKS[3]/"task.yaml")
    try:
        with ExitStack() as stack:
            runner = stack.enter_context(closing(IsolatedRunner(SandboxConfig(enabled=True, image=config["imageId"]))))
            handle = runner.start_container(run_id="pi-dialogue-probe-" + uuid4().hex[:12])
            stack.callback(runner.stop_container, handle)
            stack.enter_context(web_service(task, root, tariff))
            dispatcher = stack.enter_context(closing(TaskTools(task, root, handle.sandbox_url, ledger, tariff)))
            bash, bash_event = dispatcher.dispatch(run.ToolUseBlock(id="bash-probe", name="Bash",
                input={"command": "printf PI_DIALOGUE_OK"}), "web-preflight")
            run.save(root / "bash-dispatch.json", bash_event.model_dump())
            if bash.is_error or bash_event.response_body.get("stdout") != "PI_DIALOGUE_OK":
                raise ValueError("The sandbox did not return the isolated Bash probe output.")
            block, event = dispatcher.dispatch(run.ToolUseBlock(id="probe", name="web_search",
                input={"query": "International Chess Federation", "max_results": 1}), "web-preflight")
            run.save(root / "tool-dispatch.json", event.model_dump())
            if block.is_error or not event.response_body.get("results"):
                raise ValueError("The live web service did not return a usable search result.")
        ledger.require_settled()
        if ledger.records["web-preflight/search/probe"]["externalRequests"] != 1:
            raise ValueError("此次接线没有恰好一条成功的外部搜索回执。")
        run.save(root / "result.json", {"passed": True, "tariff": tariff, "imageId": config["imageId"],
            "configSha256": run.digest(plan_path.parent / "eight.json"), "engine": engine["Version"]})
        run.save(root / "manifest.json", run.manifest(root))
    except (Exception, run.BudgetStop) as exc:
        run.save(root / "failure.json", {"error": str(exc), "at": time.time()})
        raise


def probe_records(plan_path, config):
    root = plan_path.parent / "web-preflight"
    if not (root / "manifest.json").exists():
        raise ValueError("请先完成本计划的网页搜索与 Docker 接线检查。")
    current = run.manifest(root)
    current.pop("manifest.json")
    status = read(root / "result.json")
    if (current != read(root / "manifest.json") or not status["passed"] or status["imageId"] != config["imageId"]
            or status["tariff"] != web_settings(plan_path.parent, config)
            or status["configSha256"] != run.digest(plan_path.parent / "eight.json")):
        raise ValueError("Web wiring evidence, source configuration or tariff changed after preflight.")
    records = read(root / "cost-ledger.json")["requests"]
    prior = (dialogue_continuation.prior_charge(plan_path.parent, config["searchContinuation"])
             if "searchContinuation" in config else {})
    if (set(records) != {"web-preflight/search/probe", *prior}
            or any(records[key] != value for key, value in prior.items())):
        raise ValueError("The archived request or the number of wiring searches changed.")
    probe = records["web-preflight/search/probe"]
    if probe["estimatedUsd"] is None or probe["externalRequests"] != 1:
        raise ValueError("Expected exactly one settled external wiring search in this probe.")
    if config.get("webSearchTransport") == novada_serp.TRANSPORT:
        receipts = [json.loads(line) for line in (root / "serp-receipts.jsonl").read_text(encoding="utf-8").splitlines()]
        if (len(receipts) != 1 or receipts != probe.get("receipts") or receipts[0].get("transport") != novada_serp.TRANSPORT
                or receipts[0].get("method") != "POST" or receipts[0].get("status") != 200 or receipts[0].get("outcome") != "success"
                or not receipts[0].get("resultCount") or receipts[0].get("endpoint") != novada_serp.ENDPOINT):
            raise ValueError("The registered POST did not deliver a successful Google search page.")
    return status["tariff"], records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("verify", "pilot", "web", "eight", "report"))
    parser.add_argument("--plan", type=Path, required=True)
    args = parser.parse_args()
    plan_path = args.plan.resolve()
    if args.command == "report":
        print(report(plan_path))
        return
    if args.command == "verify":
        for stage in ("pilot", "eight"):
            config, _ = config_for(plan_path, stage)
            if stage == "pilot" and "continuedFrom" in read(plan_path):
                confirm_pilot(plan_path)
            else:
                run.verify_versions(config)
        if "continuedFrom" in read(plan_path):
            print("旧房贷试跑和向量接线已核验。新搜索接口已登记。正式固定 8 题，每题学习 1 次、A/B/C 各 1 次。")
        else:
            print("静态登记核对通过。独立试跑 1 题，正式固定 8 题，每题学习 1 次、A/B/C 各 1 次。")
        return
    if args.command == "pilot" and "continuedFrom" in read(plan_path):
        raise ValueError("本计划沿用已完成的房贷试跑。请使用 04a 检查新的搜索接线。")
    stage = "pilot" if args.command == "pilot" else "eight"
    config, output = config_for(plan_path, stage)
    run.verify_versions(config)
    if stage == "eight":
        confirm_pilot(plan_path)
    if args.command == "web":
        web_probe(plan_path, config)
        print("真实搜索和本地镜像核对通过。")
        return
    if output.exists():
        raise FileExistsError("此批次已有记录。请打开 06 查看报告，重复点击不会重跑。")
    tariff, records = probe_records(plan_path, config) if stage == "eight" else (None, {})
    key = run.credentials()
    backend = DialogueBackend(config, key, tariff)
    backend.web_probe_records = records
    try:
        run.campaign(config, output, key, backend=backend)
    except BaseException:
        if output.exists():
            run.save(output / f"campaign-failure-{uuid4().hex[:8]}.json", {"at": time.time(), "traceback": traceback.format_exc()})
        raise
    print(report(plan_path))


if __name__ == "__main__":
    main()
