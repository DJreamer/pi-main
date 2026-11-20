"""Prepare the fixed ten-task, one-trial seen-task experiment without executing it."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess

import run
from claw_eval.models.task import TaskDefinition


# Selection is the complete set of previously connected tasks, including failures.
HTTP_TASKS = (
    ("T006_email_reply_draft", "gmail"),
    ("T008_todo_management", "todo"),
    ("T010_contact_lookup", "contacts"),
    ("T012_expense_report", "finance"),
    ("T014_meeting_notes", "notes"),
    ("T016_kb_search", "kb"),
    ("T018_ticket_triage", "helpdesk"),
    ("T020_inventory_check", "inventory"),
)
SANDBOX_TASKS = (
    ("T100_reverse_decoder", "terminal-encoder"),
    ("T103_schema_migration", "terminal-sqlite"),
)


def configurations(image_id: str) -> dict[str, dict]:
    """Build both preregistrations with identical per-arm limits and public same-task sources."""
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id):
        raise ValueError("Use the full immutable Docker image ID.")
    configs = {}
    for name, tasks, template, cap in (
        ("http", HTTP_TASKS, "frozen-baseline.json", 1.0),
        ("sandbox", SANDBOX_TASKS, "sandbox-smoke.json", 0.5),
    ):
        config = json.loads((run.HERE / template).read_text(encoding="utf-8"))
        config.update(
            purpose="seen-task-frozen-v1-ten-task-one-trial",
            experimentProtocol="same-task-10-v1",
            trials=1,
            groupOrderByTrial=[["A", "B", "C"]],
            gradeStoppedAgentRuns=True,
            maxCampaignEstimatedUsd=cap,
            priceBasis="DeepSeek official peak list price, verified 2026-11-17; conservative estimate, not an invoice",
            holdout="None: each task is attempted once before evaluation. This measures seen-task reuse, not independent-task transfer or an official leaderboard protocol.",
            selectionRule="All ten previously connected text tasks, including prior failures. Fixed before new execution; no score-based replacement.",
            learningRule="One real Pi attempt on the identical public prompt and initial tool-visible state; no grading of learning, hidden files, answers or rubric in Agent input. Wait for the native learning queue and retain empty memory or Agent task failures without replay.",
            scoringRule="Use original official task graders and formula on all completed execution traces/final artifacts, including Agent-limit failures. Preserve executionStatus and failure separately. Never assign fabricated zero scores to infrastructure or grading failures.",
            protocolDifferences=[
                "Real baseline Pi Agent, not the default Claw-Eval AgentLoop",
                "Seen-task learning; a separate project and frozen source per task",
                "One trial per arm, fixed ABC order; no Pass@3, Pass^3, uncertainty or significance claims",
                "deepseek-flash for execution, extraction and any LLM judging; possible same-model judge bias",
                "temperature=0, thinking disabled; explicit input/output/time/cost caps and no automatic retries",
                "B retains all visible messages/tool results; oversized complete context fails without summarization",
                "Sandbox uses six official text tools and a fresh post-agent grading container",
            ],
            cases=[
                {"taskId": task_id, "family": family, "learningInput": "same-task-public"}
                for task_id, family in tasks
            ],
        )
        if name == "sandbox":
            config["sandbox"]["imageId"] = image_id
            config["sandbox"]["checkpointRetention"] = "delete-after-evidence"
        configs[name] = config
    return configs


def uncapped_variant() -> dict:
    """Register the exact requested source, documentation and regression-test patch."""
    files = {}
    for relative in (
        ".pi/lib/evolution/fact-extractor.ts", ".pi/lib/evolution/README.md",
        "packages/coding-agent/test/suite/evolution-fact-extractor.test.ts",
    ):
        base = subprocess.check_output(["git", "show", f"HEAD:{relative}"], cwd=run.ROOT)
        files[relative] = {
            "baseSha256": hashlib.sha256(base).hexdigest(),
            "sha256": run.digest(run.ROOT / relative),
        }
    return {
        "id": "no-extraction-character-limit-v1", "baseCommit": run.git("rev-parse", "HEAD"),
        "files": files, "patchSha256": hashlib.sha256(run.core_patch(list(files))).hexdigest(),
        "change": "Remove the local extraction source character cap; retain complete input, request/output/time/retry limits and official scoring.",
    }


def prepare(output: Path, image_id: str, *, variant: str = "baseline") -> dict:
    """Write a new plan without credentials, Docker access, service startup or Agent/model calls."""
    configs = configurations(image_id)
    if variant not in ("baseline", "no-extraction-character-limit-v1"):
        raise ValueError("Unknown experiment variant.")
    core = uncapped_variant() if variant != "baseline" else None
    protocol = "same-task-10-no-extraction-character-limit-v1" if core else "same-task-10-v1"
    if core:
        for config in configs.values():
            config.update(
                purpose="seen-task-ten-task-one-trial-no-extraction-character-limit-tuning",
                experimentProtocol=protocol, coreVariant=core,
            )
            config["protocolDifferences"].append(
                "Explicit tuning variant: remove only the local extraction source-character cap. Fresh learning and evaluation; no pooling with the retained baseline."
            )
    versions = run.verify_versions(configs["http"])
    output = output.resolve()
    runs = run.ROOT / ".artifacts/claw-eval/runs"
    directories = {name: runs / f"{output.name}-{name}" for name in configs}
    if any(path.exists() for path in directories.values()):
        raise FileExistsError("A planned run directory exists; use a new experiment name.")
    inputs = {}
    for name, config in configs.items():
        for case in config["cases"]:
            task_path = run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
            task = TaskDefinition.from_yaml(task_path)
            run.public_envelope(task, config, output, output, "learn", None)
            if name == "http" and len(task.services) != 1:
                raise ValueError("The HTTP batch requires one service per task.")
            if name == "sandbox" and (task.services or task.tools or task.tool_endpoints):
                raise ValueError("The file batch requires sandbox-only tasks.")
            inputs[case["taskId"]] = {
                path.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(path)
                for path in sorted(task_path.parent.rglob("*"))
                if path.is_file() and "__pycache__" not in path.parts
            }
    # Historical attempts are retained references, never candidates for a best-score selection.
    history = {
        str(path.parent): run.digest(path)
        for path in sorted(runs.glob("*/results.json"))
    }
    output.mkdir(parents=True, exist_ok=False)
    if core:
        (output / "core-variant.patch").write_bytes(run.core_patch(list(core["files"])))
    batches = {}
    for name, config in configs.items():
        path = output / f"{name}.json"
        run.save(path, config)
        batches[name] = {
            "configuration": str(path), "configurationSha256": run.digest(path),
            "runDir": str(directories[name]),
            "taskIds": [case["taskId"] for case in config["cases"]],
            "learningRuns": len(config["cases"]),
            "evaluationRuns": len(config["cases"]) * 3,
            "estimatedUsdCap": config["maxCampaignEstimatedUsd"],
        }
    plan = {
        "protocol": protocol, "coreVariant": core,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "executionOwner": "user", "executionStarted": False,
        "taskCount": 10, "learningRuns": 10, "evaluationRuns": 30,
        "estimatedUsdCap": sum(batch["estimatedUsdCap"] for batch in batches.values()),
        "versions": versions, "taskInputHashes": inputs, "batches": batches,
        "previousCampaignResultHashes": history,
        "historyRule": "New preregistered experiment. Preserve all historical attempts; never reuse old memory, pool baseline/tuning scores or choose favorable reruns.",
        "imageVerification": "Operator must verify image existence/ID and run Docker integration checks before model execution.",
        "preparedWithout": ["credentials", "Docker access", "service startup", "Agent execution", "model calls"],
    }
    run.save(output / "plan.json", plan)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--image-id", required=True)
    parser.add_argument(
        "--variant", choices=("baseline", "no-extraction-character-limit-v1"), default="baseline",
        help="Register the requested, hashed tuning patch separately from the original baseline.",
    )
    args = parser.parse_args()
    plan = prepare(args.output, args.image_id, variant=args.variant)
    print(json.dumps({
        "plan": str(args.output.resolve() / "plan.json"),
        "variant": plan["coreVariant"]["id"] if plan["coreVariant"] else "baseline",
        **{name: plan[name] for name in ("taskCount", "learningRuns", "evaluationRuns", "estimatedUsdCap", "executionStarted")},
        "batches": plan["batches"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
