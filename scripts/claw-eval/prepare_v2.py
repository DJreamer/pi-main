"""Prepare an empty-library V2 contact pilot or the fixed ten-task study without executing anything."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

import run
from claw_eval.models.task import TaskDefinition
from prepare_same_task import configurations
from variant_v2 import create_variant

DEFAULT_IMAGE = "sha256:4db33f03657bdca817c42d56e284bb8531e5db769fa017113cc9f84fc0c0e470"


def prepare(output: Path, image_id: str = DEFAULT_IMAGE, *, stage: str = "pilot") -> dict:
    if stage not in ("pilot", "ten"):
        raise ValueError("Use pilot or ten; a pilot is never pooled into the ten-task study.")
    configs = configurations(image_id)
    if stage == "pilot":
        configs = {"http": configs["http"]}
        configs["http"]["cases"] = [case for case in configs["http"]["cases"] if case["taskId"] == "T010_contact_lookup"]
        configs["http"]["maxCampaignEstimatedUsd"] = 0.20
    protocol = "same-task-1-hermes-v2-wiring" if stage == "pilot" else "same-task-10-hermes-v2"
    variant = create_variant(run.ROOT)
    for config in configs.values():
        config.update(
            purpose="hermes-v2-contact-wiring" if stage == "pilot" else "hermes-v2-seen-task-ten",
            evolutionEngine="hermes-v2", experimentProtocol=protocol, coreVariant=variant,
            backgroundReview={"modelId": "deepseek-flash", "maxRequests": 16, "timeoutSeconds": 300, "maxOutputTokens": 4096},
            recallBudget={"memoryChars": 6000, "catalogChars": 4000, "readChars": 24000},
            judgeProtocol=config["judgeProtocol"],
            learningRule="One fresh real Pi source run, followed by the evidence-bound V2 review; no grader feedback. Keep all outcomes. No V1 migration, implicit retries or favorable selection.",
        )
        config["protocolDifferences"] += [
            "Hermes-style V2: native evidence labels, up to sixteen review requests and 300 seconds, independent unlimited-size memory storage.",
            "All arms advertise identical four local read-only experience helpers; A/B have empty experience snapshots; C reads frozen versions.",
            "Memory context 6000 characters, skill catalog 4000, complete read bundle 24000; storage and learning-source characters are not capped.",
            "Skill classification is a reviewer judgment, not proven semantics; uncertain classification creates an independently enabled candidate.",
            "This protocol is separate from both V1 and its input-cap tuning; pilot and ten-task results are never pooled.",
        ]
    versions = run.verify_versions(next(iter(configs.values())))
    output = output.resolve()
    if output.exists():
        raise FileExistsError("Use a new V2 plan directory; never overwrite a prepared or executed experiment.")
    batches, task_hashes = {}, {}
    for name, config in configs.items():
        destination = run.ROOT / ".artifacts/claw-eval/runs" / f"{output.name}-{name}"
        if destination.exists():
            raise FileExistsError(f"Run directory already exists: {destination}")
        for case in config["cases"]:
            task_path = run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
            task = TaskDefinition.from_yaml(task_path)
            run.public_envelope(task, config, output, output, "learn", None)
            task_hashes[case["taskId"]] = {
                path.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(path)
                for path in sorted(task_path.parent.rglob("*"))
                if path.is_file() and "__pycache__" not in path.parts
            }
        path = output / f"{name}.json"
        batches[name] = {
            "configuration": str(path), "runDir": str(destination),
            "taskIds": [case["taskId"] for case in config["cases"]],
            "learningRuns": len(config["cases"]), "evaluationRuns": len(config["cases"]) * 3,
            "estimatedUsdCap": config["maxCampaignEstimatedUsd"],
        }
    output.mkdir(parents=True, exist_ok=False)
    for name, config in configs.items():
        run.save(Path(batches[name]["configuration"]), config)
        batches[name]["configurationSha256"] = run.digest(Path(batches[name]["configuration"]))
    (output / "core-variant.patch").write_bytes(run.core_patch(list(variant["files"])))
    plan = {
        "protocol": protocol, "stage": stage, "coreVariant": variant, "versions": versions,
        "createdAt": datetime.now(timezone.utc).isoformat(), "executionOwner": "user", "executionStarted": False,
        "taskCount": sum(len(config["cases"]) for config in configs.values()),
        "learningRuns": sum(batch["learningRuns"] for batch in batches.values()),
        "evaluationRuns": sum(batch["evaluationRuns"] for batch in batches.values()),
        "estimatedUsdCap": sum(batch["estimatedUsdCap"] for batch in batches.values()),
        "taskInputHashes": task_hashes, "batches": batches,
        "historyRule": "Empty V2 libraries; do not migrate V1 or reuse pilot memory; keep every original attempt.",
        "previousCampaignResultHashes": {
            str(path.parent): run.digest(path)
            for path in sorted((run.ROOT / ".artifacts/claw-eval/runs").glob("*/results.json"))
        },
        "preparedWithout": ["credentials", "Docker access", "service startup", "model calls", "Agent execution"],
    }
    run.save(output / "plan.json", plan)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--stage", choices=["pilot", "ten"], default="pilot")
    parser.add_argument("--image-id", default=DEFAULT_IMAGE)
    args = parser.parse_args()
    plan = prepare(args.output, args.image_id, stage=args.stage)
    print(json.dumps({"plan": str(args.output.resolve() / "plan.json"),
        **{name: plan[name] for name in ("stage", "taskCount", "learningRuns", "evaluationRuns", "estimatedUsdCap", "executionStarted")},
        "batches": plan["batches"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
