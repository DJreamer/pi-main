"""Prepare and execute forty isolated, fixed-seed same-task A/B/C experiments."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import traceback

import run
import docker
import httpx
import probe_hybrid
import report_random40
import variant_random40 as protocol
from random40_backend import backend


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def prepare(directory):
    directory = directory.resolve()
    output = run.ROOT / ".artifacts/claw-eval/runs" / directory.name
    if directory.exists() or output.exists():
        raise FileExistsError("Use a fresh random40 plan and preserve previous attempts.")
    population = protocol.inventory(run.ROOT)
    selected = protocol.sample(population)
    directory.mkdir(parents=True)
    selection = directory / "selection.json"
    run.save(selection, {"seed": protocol.SEED, "population": population, "selected": selected,
             "method": "random.Random(seed).sample(sorted eligible task IDs, 40); no score-based replacements"})
    variant = protocol.create_variant(run.ROOT)
    probe = {"directory": str(directory / "embedding-probe"), "maxEstimatedUsd": protocol.PROBE_CAP, "chargeToBatch": False}
    configurations = []
    for position, task in enumerate(selected):
        proof = {"file": str(selection), "sha256": run.digest(selection), "position": position}
        config = protocol.configuration(run.ROOT, task, proof, variant, probe)
        destination = directory / "configurations" / f"{task['taskId']}.json"
        run.save(destination, config)
        configurations.append({"taskId": task["taskId"], "position": position, "kind": task["kind"],
            "configuration": str(destination), "configurationSha256": run.digest(destination),
            "runDir": str(output / "tasks" / task["taskId"])})
    plan = {"protocol": "random40-text-reviewed-v1", "createdAt": datetime.now(timezone.utc).isoformat(),
            "selection": str(selection), "selectionSha256": run.digest(selection), "seed": protocol.SEED,
            "taskCount": protocol.COUNT, "learningRuns": protocol.COUNT, "formalRuns": protocol.COUNT * 3,
            "populationCount": len(population), "eligibleCount": sum(row["eligible"] for row in population),
            "sampleKinds": dict(Counter(row["kind"] for row in selected)),
            "parallelTasks": 2, "perTaskEstimatedUsdCap": protocol.TASK_CAP,
            "totalEstimatedUsdCap": protocol.COUNT * protocol.TASK_CAP + protocol.PROBE_CAP,
            "runDir": str(output), "configurations": configurations, "coreVariant": variant,
            "retryRule": "Zero automatic attempts of any begun learning, actor or grading phase; no replacements.",
            "failureRule": "Stop the failing independent task. Continue only untouched tasks within disjoint registered allocations.",
            "executionOwner": "assistant per user delegation; manual Docker Desktop changes remain user-owned"}
    run.save(directory / "plan.json", plan)
    verify(directory / "plan.json")
    return plan


def verify(path):
    plan = read(path)
    if (plan["protocol"] != "random40-text-reviewed-v1" or plan["seed"] != protocol.SEED
            or plan["taskCount"] != protocol.COUNT or plan["learningRuns"] != protocol.COUNT
            or plan["formalRuns"] != protocol.COUNT * 3 or plan["parallelTasks"] != 2
            or plan["perTaskEstimatedUsdCap"] != protocol.TASK_CAP
            or plan["runDir"] != str(run.ROOT / ".artifacts/claw-eval/runs" / path.parent.name)
            or plan["selection"] != str(path.parent / "selection.json")
            or plan["totalEstimatedUsdCap"] != protocol.COUNT * protocol.TASK_CAP + protocol.PROBE_CAP):
        raise ValueError("Random40 protocol or allocation changed.")
    if run.digest(Path(plan["selection"])) != plan["selectionSha256"]:
        raise ValueError("Random selection changed.")
    selection = read(Path(plan["selection"]))
    population = protocol.inventory(run.ROOT)
    if (selection["seed"] != protocol.SEED or selection["population"] != population
            or selection["selected"] != protocol.sample(population)
            or plan["populationCount"] != len(population)
            or plan["eligibleCount"] != sum(row["eligible"] for row in population)
            or plan["sampleKinds"] != dict(Counter(row["kind"] for row in selection["selected"]))):
        raise ValueError("Pool/sample differs from fixed-seed selection.")
    if len(plan["configurations"]) != protocol.COUNT:
        raise ValueError("Incomplete task configuration list.")
    for position, item in enumerate(plan["configurations"]):
        config_path = Path(item["configuration"])
        if (item["position"] != position or item["taskId"] != selection["selected"][position]["taskId"]
                or item["kind"] != selection["selected"][position]["kind"]
                or item["runDir"] != str(Path(plan["runDir"]) / "tasks" / item["taskId"])
                or config_path != path.parent / "configurations" / f"{item['taskId']}.json"
                or run.digest(config_path) != item["configurationSha256"]):
            raise ValueError("A random task/configuration changed.")
        config = read(config_path)
        proof = {"file": plan["selection"], "sha256": plan["selectionSha256"], "position": position}
        probe = {"directory": str(path.parent / "embedding-probe"), "maxEstimatedUsd": protocol.PROBE_CAP, "chargeToBatch": False}
        if config != protocol.configuration(run.ROOT, selection["selected"][position], proof, plan["coreVariant"], probe):
            raise ValueError("A child configuration differs from its original registration.")
    run.verify_versions(read(Path(plan["configurations"][0]["configuration"])))
    return plan


def preflight(path):
    plan = verify(path)
    config = read(Path(plan["configurations"][0]["configuration"]))
    run.validate_hybrid_config(config, require_credentials=True)
    if plan["sampleKinds"].get("dialogue") and not os.environ.get("SERP_DEV_KEY"):
        raise ValueError("The fixed sample needs the already configured SERP_DEV_KEY.")
    key = run.credentials()
    with httpx.Client(timeout=25) as client:
        response = client.get("https://api.deepseek.com/models", headers={"Authorization": f"Bearer {key}"})
        response.raise_for_status()
        models = sorted(row["id"] for row in response.json()["data"])
        if "deepseek-flash" not in models:
            raise ValueError("deepseek-flash is absent from the real provider catalog.")
    with closing(docker.from_env()) as client:
        image = client.images.get(config["imageId"])
        if image.id != config["imageId"]:
            raise ValueError("The random40 immutable Docker image differs.")
        engine = client.version()
    probe_dir = path.parent / "embedding-probe"
    if not probe_dir.exists():
        probe_hybrid.probe(config)
    run.verified_embedding_probe(config)
    result = {"passed": True, "models": models, "imageId": image.id,
              "engine": {key: engine[key] for key in ("Version", "Os", "Arch")},
              "selectionSha256": plan["selectionSha256"], "finishedAt": time.time()}
    run.save(path.parent / "preflight.json", result)
    print(json.dumps(result, ensure_ascii=False), flush=True)


def execute_task(plan_path, task_id):
    plan = verify(plan_path)
    item = next(item for item in plan["configurations"] if item["taskId"] == task_id)
    output = Path(item["runDir"])
    if output.exists():
        raise FileExistsError("This task has already begun; no automatic replay is permitted.")
    config = read(Path(item["configuration"]))
    tariff = {"usdPerSearch": 0.0012, "basis": "Novada Google Search price recorded 2026-11-19: USD 1.20/1000 successful requests; not an invoice",
              "endpoint": "https://scraper.novada.com/request", "transport": config["webSearchTransport"], "method": "POST"}
    key = run.credentials()
    try:
        run.campaign(config, output, key, backend=backend(config, key, tariff))
    except BaseException:
        if output.exists():
            run.save(output / "campaign-failure.json", {"at": time.time(), "traceback": traceback.format_exc()})
        raise


def execute(path):
    plan = verify(path)
    ready = read(path.parent / "preflight.json")
    if not ready["passed"] or ready["selectionSha256"] != plan["selectionSha256"]:
        raise ValueError("Complete preflight for this exact fixed sample before execution.")
    output = Path(plan["runDir"])
    output.mkdir(parents=True, exist_ok=False)
    run.save(output / "preregistered-plan.json", plan)
    (output / "logs").mkdir()
    progress = {"startedAt": time.time(), "taskCount": protocol.COUNT, "completed": [], "running": [], "state": "running"}
    run.save(output / "progress.json", progress)

    def invoke(item):
        console = output / "logs" / f"{item['taskId']}.log"
        started = time.time()
        run.save(output / "logs" / f"{item['taskId']}.started.json", {"taskId": item["taskId"], "startedAt": started})
        with console.open("w", encoding="utf-8") as stream:
            process = subprocess.run([sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                      "task", "--plan", str(path), "--task-id", item["taskId"]],
                cwd=run.ROOT, env={**os.environ, "PYTHONUTF8": "1"}, stdout=stream, stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        record = {"taskId": item["taskId"], "position": item["position"], "exitCode": process.returncode,
                  "startedAt": started, "finishedAt": time.time(), "console": str(console), "runDir": item["runDir"]}
        run.save(output / "logs" / f"{item['taskId']}.execution.json", record)
        return record

    with ThreadPoolExecutor(max_workers=plan["parallelTasks"]) as executor:
        pending = {executor.submit(invoke, item): item for item in plan["configurations"]}
        for future in as_completed(pending):
            item = pending[future]
            try:
                record = future.result()
            except Exception as exc:
                record = {"taskId": item["taskId"], "position": item["position"], "exitCode": None,
                          "failure": f"{type(exc).__name__}: {exc}", "finishedAt": time.time(), "runDir": item["runDir"]}
            progress["completed"].append(record)
            run.save(output / "progress.json", progress)
            directory = Path(item["runDir"])
            records = read(directory / "results.json") if (directory / "results.json").exists() else []
            count = sum(row["status"] == "scored" for row in records)
            print(f"[{len(progress['completed'])}/40] {item['taskId']}: scored {count}/3; exit={record['exitCode']}", flush=True)
    progress.update(state="finished", finishedAt=time.time())
    run.save(output / "progress.json", progress)
    report_random40.report(path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "verify", "preflight", "run", "task", "report"))
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--task-id")
    args = parser.parse_args()
    if args.command == "prepare":
        prepared = prepare(args.output)
        print(json.dumps({"plan": str(args.output.resolve() / "plan.json"),
            **{key: prepared[key] for key in ("eligibleCount", "taskCount", "sampleKinds", "learningRuns", "formalRuns", "runDir")}}, ensure_ascii=False))
    elif args.command == "verify":
        verified = verify(args.plan.resolve())
        print(json.dumps({"verified": True, "eligibleCount": verified["eligibleCount"], "sampleKinds": verified["sampleKinds"]}))
    elif args.command == "preflight":
        preflight(args.plan.resolve())
    elif args.command == "run":
        execute(args.plan.resolve())
    elif args.command == "task":
        execute_task(args.plan.resolve(), args.task_id)
    else:
        print(report_random40.report(args.plan.resolve()))
