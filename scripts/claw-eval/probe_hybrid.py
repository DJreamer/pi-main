"""Run one explicitly budgeted Qwen wiring request; the later campaign includes this cost in its original cap."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import time

import run


def probe(config: dict) -> dict:
    run.validate_hybrid_config(config, require_credentials=True)
    run.verify_versions(config)
    declaration = config["embeddingProbe"]
    directory = Path(declaration["directory"])
    directory.mkdir(parents=True, exist_ok=False)
    probe_config = {**config, "maxCampaignEstimatedUsd": declaration["maxEstimatedUsd"]}
    run.save(directory / "preregistered.json", probe_config)
    ledger = run.Ledger(probe_config, directory / "cost-ledger.json")
    envelope = {"type": "start", "mode": "C", "timeoutMs": 30000,
        "retrieval": config["retrieval"], "runDir": str(directory)}
    result, _, failure = run.run_bridge(envelope, ledger, directory, None,
        bridge=run.HERE / "embedding-probe.ts")
    status = {"passed": bool(result and result.get("passed") and not failure), "failure": failure,
        "result": result, "finishedAt": time.time(), "rule": "One request, no retries; cost allocated to the HTTP campaign's original total cap."}
    ledger.flush()
    run.save(directory / "result.json", status)
    run.save(directory / "evidence-manifest.json", run.manifest(directory))
    if not status["passed"]:
        raise RuntimeError("Qwen wiring failed; keep all evidence and reservations. No implicit retry.")
    ledger.require_settled()
    return status


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    config = json.loads(args.config.read_text(encoding="utf-8"))
    result = probe(config)
    print(json.dumps({"directory": config["embeddingProbe"]["directory"], **result}, ensure_ascii=False))


if __name__ == "__main__":
    main()
