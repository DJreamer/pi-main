"""Prepare independent hybrid V2 runs without credentials, Docker, providers or task execution."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

import run
from claw_eval.models.task import TaskDefinition
from prepare_same_task import configurations as base_configurations
from prepare_v2 import DEFAULT_IMAGE
from variant_hybrid import create_variant


def hybrid_settings(usd_per_cny: float, conversion_basis: str) -> dict:
    return {"mode": "hybrid", "lexical": {
        "algorithm": "bm25", "version": 1, "analyzer": "pi-terms-v2",
        "fields": "summary-v1", "idf": "log1p", "k1": 1.2, "b": 0.75,
    }, "profile": {
        "endpoint": "https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding",
        "model": "qwen3-vl-embedding", "dimension": 1024, "apiKeyEnv": "DASHSCOPE_API_KEY", "chunkBytes": 8000,
    }, "pricing": {"currency": "CNY", "inputPerMillionCny": 0.7, "priceDate": "2026-11-17",
        "priceSource": "https://help.aliyun.com/zh/model-studio/qwen3-vl-embedding",
        "usdPerCny": usd_per_cny, "conversionBasis": conversion_basis},
        "rankWindow": 50, "rankConstant": 60, "indexMaxRequests": 64, "queryMaxRequests": 64,
        "indexTimeoutMs": 300000, "requestTimeoutMs": 30000, "maxEstimatedUsd": 0.20}


def configurations(image_id: str, *, stage: str, usd_per_cny: float, conversion_basis: str) -> dict[str, dict]:
    if stage not in ("pilot", "ten"):
        raise ValueError("Use pilot or ten; never pool the pilot into the ten-task batch.")
    configs = base_configurations(image_id)
    if stage == "pilot":
        configs = {"http": configs["http"]}
        configs["http"]["cases"] = [case for case in configs["http"]["cases"] if case["taskId"] == "T010_contact_lookup"]
        configs["http"]["maxCampaignEstimatedUsd"] = 0.20
    for config in configs.values():
        config.update(purpose=f"hermes-v2-hybrid-{stage}", evolutionEngine="hermes-v2",
            experimentProtocol="same-task-1-hermes-v2-hybrid-wiring" if stage == "pilot" else "same-task-10-hermes-v2-hybrid",
            retrieval=hybrid_settings(usd_per_cny, conversion_basis),
            backgroundReview={"modelId": "deepseek-flash", "maxRequests": 16, "timeoutSeconds": 300, "maxOutputTokens": 4096},
            recallBudget={"memoryChars": 6000, "catalogChars": 4000, "readChars": 24000},
            learningRule="One fresh real Pi source per task; bounded review; prepare a complete immutable vector index, then freeze. No grader feedback, old memory, implicit retries or cross-task skill merging.")
        config["protocolDifferences"] += [
            "Hybrid V2 is independent of V1 and original keyword V2; same-task reuse, not new-task transfer or official leaderboard results.",
            "All arms advertise identical four read-only helpers; A/B return an empty library, C reads frozen complete experience and index versions.",
            "Qwen native text vectors: 1024 dimensions, complete Unicode chunks of 8000 UTF-8 bytes, no document truncation; max chunk cosine, per-kind equal-weight RRF k=60/top50.",
            "Memory priority/budget 6000, skill catalog 4000, whole read bundle 24000 characters; dependencies use stable keys independently of keyword hits.",
            "Review has 16 requests/300s/4096 output; index finalization has 64 requests/300s, separate from the unchanged formal task deadline.",
            "Embedding index/query costs are metered in CNY and converted using the explicit preregistered USD rate; unknown usage stops all later paid operations.",
        ]
        run.validate_hybrid_config(config)
    return configs


def prepare(output: Path, image_id: str = DEFAULT_IMAGE, *, stage: str = "pilot",
            usd_per_cny: float, conversion_basis: str) -> dict:
    configs = configurations(image_id, stage=stage, usd_per_cny=usd_per_cny, conversion_basis=conversion_basis)
    variant = create_variant(run.ROOT)
    return prepare_registered(output, configs, variant, stage=stage)


def prepare_registered(output: Path, configs: dict[str, dict], variant: dict, *, stage: str) -> dict:
    """Write fully hashed independent plans; historical and BM25 entry points select their own strict protocol IDs."""
    for config in configs.values():
        config["coreVariant"] = variant
    versions = run.verify_versions(next(iter(configs.values())))
    output = output.resolve()
    if output.exists():
        raise FileExistsError("Use a new hybrid plan directory; retain old experiments and their original evidence.")
    for name, config in configs.items():
        config["embeddingProbe"] = {"directory": str(output / "embedding-probe"), "maxEstimatedUsd": 0.001,
            "chargeToBatch": name == "http"}
    batches, task_hashes = {}, {}
    for name, config in configs.items():
        destination = run.ROOT / ".artifacts/claw-eval/runs" / f"{output.name}-{name}"
        if destination.exists():
            raise FileExistsError(f"Run directory exists: {destination}")
        for case in config["cases"]:
            path = run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
            task = TaskDefinition.from_yaml(path)
            run.public_envelope(task, config, output, output, "learn", None)
            task_hashes[case["taskId"]] = {p.relative_to(run.DEFAULT_UPSTREAM).as_posix(): run.digest(p)
                for p in sorted(path.parent.rglob("*")) if p.is_file() and "__pycache__" not in p.parts}
        batches[name] = {"configuration": str(output / f"{name}.json"), "runDir": str(destination),
            "taskIds": [case["taskId"] for case in config["cases"]], "learningRuns": len(config["cases"]),
            "evaluationRuns": len(config["cases"]) * 3, "estimatedUsdCap": config["maxCampaignEstimatedUsd"]}
    output.mkdir(parents=True, exist_ok=False)
    for name, config in configs.items():
        path = Path(batches[name]["configuration"])
        run.save(path, config)
        batches[name]["configurationSha256"] = run.digest(path)
    (output / "core-variant.patch").write_bytes(run.core_patch(list(variant["files"])))
    plan = {"protocol": next(iter(configs.values()))["experimentProtocol"], "coreVariant": variant,
        "stage": stage, "versions": versions, "retrieval": next(iter(configs.values()))["retrieval"],
        "createdAt": datetime.now(timezone.utc).isoformat(), "executionOwner": "user", "executionStarted": False,
        "taskCount": sum(len(c["cases"]) for c in configs.values()),
        "learningRuns": sum(b["learningRuns"] for b in batches.values()),
        "evaluationRuns": sum(b["evaluationRuns"] for b in batches.values()),
        "estimatedUsdCap": sum(b["estimatedUsdCap"] for b in batches.values()), "batches": batches,
        "embeddingProbe": next(iter(configs.values()))["embeddingProbe"],
        "taskInputHashes": task_hashes, "historyRule": "Empty library per task. Do not migrate V1/keyword V2 or pilot memory. Preserve all failures and retry lineage.",
        "previousCampaignResultHashes": {str(p.parent): run.digest(p)
            for p in sorted((run.ROOT / ".artifacts/claw-eval/runs").glob("*/results.json"))},
        "preparedWithout": ["credentials", "Docker access", "services", "model calls", "Agent execution"]}
    run.save(output / "plan.json", plan)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--stage", choices=["pilot", "ten"], default="pilot")
    parser.add_argument("--image-id", default=DEFAULT_IMAGE)
    parser.add_argument("--usd-per-cny", type=float, required=True)
    parser.add_argument("--conversion-basis", required=True)
    args = parser.parse_args()
    plan = prepare(args.output, args.image_id, stage=args.stage,
        usd_per_cny=args.usd_per_cny, conversion_basis=args.conversion_basis)
    print(json.dumps({"plan": str(args.output.resolve() / "plan.json"), **{key: plan[key] for key in (
        "stage", "taskCount", "learningRuns", "evaluationRuns", "estimatedUsdCap", "executionStarted")},
        "batches": plan["batches"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
