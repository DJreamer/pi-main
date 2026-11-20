"""Prepare operator-owned configurations without Docker, credentials, services or model calls."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re

import run


def link_previous(config: dict, campaigns: dict[str, Path]) -> None:
    """Link every planned repeat to its predetermined parent, without inspecting its score."""
    available = {path: (path / "results.json").is_file() for path in campaigns.values()}
    if not any(available.values()):
        config["previousAttemptLinks"] = "No prior results present on this machine; new attempts start at 1."
        return
    if not all(available.values()):
        raise ValueError("Prior results are only partially present. Restore the retained batches before preparing a complete repeat.")
    previous = {}
    for directory in available:
        registered = json.loads((directory / "preregistered.json").read_text(encoding="utf-8"))
        for field in ("piCommit", "clawCommit", "modelId", "judgeModel"):
            if registered[field] != config[field]:
                raise ValueError(f"Previous {field} differs: {directory}")
        previous[directory] = json.loads((directory / "results.json").read_text(encoding="utf-8"))
    parents = {}
    for case in config["cases"]:
        directory = campaigns[case["taskId"]]
        for trial in range(1, config["trials"] + 1):
            for group in run.trial_groups(config, trial):
                matches = [row for row in previous[directory] if (
                    row["taskId"] == case["taskId"] and row["group"] == group and row["trial"] == trial
                )]
                if len(matches) != 1:
                    raise ValueError(f"Missing or ambiguous parent: {case['taskId']}/{group}/{trial}")
                parent = matches[0]
                if not Path(parent["runDir"]).is_dir():
                    raise FileNotFoundError(parent["runDir"])
                parents[f"{case['taskId']}/{group}/{trial}"] = {
                    "attempt": parent["attempt"], "runDir": parent["runDir"],
                }
    config["priorAttempts"] = parents
    config["repairReason"] = (
        "Operator-requested complete manual repeat in new sessions, environments and learning snapshots. "
        "Repeat every planned arm and trial, regardless of prior score; preserve all previous attempts."
    )
    config["previousCampaigns"] = {
        str(directory): {
            "resultsSha256": run.digest(directory / "results.json"),
            "configurationSha256": run.digest(directory / "preregistered.json"),
        } for directory in available
    }


def prepare(output: Path, image_id: str) -> dict:
    """Write fresh run plans and configurations; actual execution remains the operator's step."""
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id):
        raise ValueError("Pass the full immutable image ID returned by Docker image inspect.")
    sandbox_path = run.HERE / "sandbox-smoke.json"
    http_path = run.HERE / "frozen-baseline.json"
    correction_path = run.HERE / "inventory-repair.json"
    sandbox = json.loads(sandbox_path.read_text(encoding="utf-8"))
    http = json.loads(http_path.read_text(encoding="utf-8"))
    correction = json.loads(correction_path.read_text(encoding="utf-8"))
    sandbox["purpose"] = "operator-controlled-complete-sandbox-wiring-repeat"
    sandbox["sandbox"]["imageId"] = image_id
    sandbox["sandbox"]["checkpointRetention"] = "delete-after-evidence"
    http["purpose"] = "operator-controlled-six-http-task-calibrated-baseline-repeat"
    inventory_id = "T020_inventory_check"
    http["cases"] = [
        correction["cases"][0] if case["taskId"] == inventory_id else case
        for case in http["cases"]
    ]
    http["trainingInputCorrection"] = {
        "taskId": inventory_id,
        "sourceConfiguration": str(correction_path),
        "sourceSha256": run.digest(correction_path),
        "rule": "Use the previously corrected inventory learning input. Preserve other five tasks, budgets, prompts, tools, Pi strategy and official scoring. Do not overwrite or pool previous scores.",
    }
    runs = run.ROOT / ".artifacts/claw-eval/runs"
    link_previous(sandbox, {
        case["taskId"]: runs / "sandbox-pilot-20261116-01" for case in sandbox["cases"]
    })
    link_previous(http, {
        case["taskId"]: runs / (
            "inventory-repair-20261116-01" if case["taskId"] == inventory_id else "baseline-20261116-01"
        ) for case in http["cases"]
    })
    versions = run.verify_versions(sandbox)
    output = output.resolve()
    sandbox_run = runs / f"{output.name}-s"
    http_run = runs / f"{output.name}-h"
    if sandbox_run.exists() or http_run.exists():
        raise FileExistsError("A planned result directory already exists; choose a new preparation directory name.")
    output.mkdir(parents=True, exist_ok=False)
    run.save(output / "sandbox.json", sandbox)
    run.save(output / "http-baseline.json", http)
    plan = {
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "executionOwner": "user", "executionStarted": False,
        "imageVerification": "The operator must verify image existence and ID using Docker before execution.",
        "preparedWithout": ["Docker access", "credentials", "model requests", "Agent execution", "service startup"],
        "versions": versions,
        "templates": {str(path): run.digest(path) for path in (sandbox_path, http_path, correction_path)},
        "sandbox": {
            "configuration": str(output / "sandbox.json"), "runDir": str(sandbox_run),
            "configurationSha256": run.digest(output / "sandbox.json"),
            "evaluationRuns": len(sandbox["cases"]) * len(sandbox["groups"]) * sandbox["trials"],
            "estimatedUsdCap": sandbox["maxCampaignEstimatedUsd"],
            "linkedPriorAttempts": len(sandbox.get("priorAttempts", {})),
        },
        "httpBaseline": {
            "configuration": str(output / "http-baseline.json"), "runDir": str(http_run),
            "configurationSha256": run.digest(output / "http-baseline.json"),
            "evaluationRuns": len(http["cases"]) * len(http["groups"]) * http["trials"],
            "estimatedUsdCap": http["maxCampaignEstimatedUsd"],
            "linkedPriorAttempts": len(http.get("priorAttempts", {})),
        },
        "scope": "Two-task sandbox wiring repeat and separate six-task calibrated HTTP baseline. Not the full 300-task benchmark; no claim of strict official task-family holdout.",
    }
    run.save(output / "plan.json", plan)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--image-id", required=True)
    args = parser.parse_args()
    plan = prepare(args.output, args.image_id)
    print(json.dumps({
        "plan": str(args.output.resolve() / "plan.json"),
        "sandbox": plan["sandbox"], "httpBaseline": plan["httpBaseline"],
        "executionStarted": False,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
