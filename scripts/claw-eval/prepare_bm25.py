"""Prepare BM25+Qwen contact/ten-task runs from empty libraries, without reading keys or executing anything."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import run
from prepare_hybrid import configurations as overlap_configurations, prepare_registered
from prepare_v2 import DEFAULT_IMAGE
from variant_bm25 import create_variant


def configurations(image_id: str, *, stage: str, usd_per_cny: float, conversion_basis: str) -> dict[str, dict]:
    configs = overlap_configurations(image_id, stage=stage, usd_per_cny=usd_per_cny, conversion_basis=conversion_basis)
    for config in configs.values():
        config.update(purpose=f"hermes-v2-bm25-{stage}", experimentProtocol="same-task-1-hermes-v2-bm25-wiring"
            if stage == "pilot" else "same-task-10-hermes-v2-bm25")
        config["retrieval"]["lexical"] = {"algorithm": "bm25", "version": 1, "analyzer": "pi-terms-v2",
            "fields": "summary-v1", "idf": "log1p", "k1": 1.2, "b": 0.75}
        config["recallBudget"].update(memoryItems=20, catalogItems=10)
        config["protocolDifferences"] += [
            "BM25 positive IDF ln(1+(N-df+0.5)/(df+0.5)), k1=1.2, b=0.75; document TF retained, query repetitions deduplicated.",
            "Keyword fields retained. Analyzer pi-terms-v2 uses NFKC, lowercase and Intl word segmentation, dropping only whitespace/punctuation-only segments. No stopword, length, letter, numeric, camel-case or identifier-splitting rules.",
            "N, df and average document length use only the eligible same-scope, same-kind snapshot. Earlier pi-terms-v1 BM25 results remain separate.",
            "BM25, vector and RRF scores plus per-term TF/DF/IDF/length details are supplementary audit metrics; official graders and budgets unchanged.",
            "Separate from overlap+vector V2 and original keyword V2. Existing plans, indexes and scores are not relabeled or pooled.",
            "Each BM25/vector rank window remains 50 per kind. Automatic recall selects the top 10 skill descriptions and top 20 memories, with explicit preferences first and counting toward the memory limit; apply the existing character budgets afterwards, without filling from lower ranks. Read-only queries and full skill/dependency reads remain available; the main Agent may use none of the candidates, with no extra selection model.",
        ]
        run.validate_hybrid_config(config)
    return configs


def prepare(output: Path, image_id: str = DEFAULT_IMAGE, *, stage: str = "pilot", usd_per_cny: float,
            conversion_basis: str) -> dict:
    configs = configurations(image_id, stage=stage, usd_per_cny=usd_per_cny, conversion_basis=conversion_basis)
    plan = prepare_registered(output, configs, create_variant(run.ROOT), stage=stage)
    plan["recallBudget"] = next(iter(configs.values()))["recallBudget"]
    run.save(output.resolve() / "plan.json", plan)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--stage", choices=["pilot", "ten"], default="pilot")
    parser.add_argument("--image-id", default=DEFAULT_IMAGE)
    parser.add_argument("--usd-per-cny", type=float, required=True)
    parser.add_argument("--conversion-basis", required=True)
    args = parser.parse_args()
    plan = prepare(args.output, args.image_id, stage=args.stage, usd_per_cny=args.usd_per_cny, conversion_basis=args.conversion_basis)
    print(json.dumps({"plan": str(args.output.resolve() / "plan.json"), **{key: plan[key] for key in (
        "stage", "protocol", "taskCount", "learningRuns", "evaluationRuns", "estimatedUsdCap", "executionStarted")},
        "batches": plan["batches"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
