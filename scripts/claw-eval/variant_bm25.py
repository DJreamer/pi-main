"""Register BM25+Qwen as an independent source/algorithm variant without relaxing historical verifiers."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess

from variant_hybrid import FILES as HYBRID_FILES
from variant_v2 import invoke

VARIANT = "hermes-skill-memory-v2-bm25"
PROTOCOLS = {"same-task-1-hermes-v2-bm25-wiring", "same-task-10-hermes-v2-bm25"}
FILES = (*HYBRID_FILES, "AGENTS.md", ".pi/evolution.json", ".pi/lib/evolution-v2/bm25.ts", ".pi/lib/evolution/fact-retriever.ts",
    "packages/coding-agent/test/suite/evolution-v2-bm25.test.ts",
    "packages/coding-agent/test/suite/evolution-project.test.ts",
    "packages/coding-agent/test/suite/evolution-v2-bridge.test.ts")


def create_variant(root: Path) -> dict:
    files = {}
    for relative in FILES:
        present = (root / relative).read_bytes()
        tracked = subprocess.run(["git", "cat-file", "-e", f"HEAD:{relative}"], cwd=root,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        base = invoke(root, "show", f"HEAD:{relative}") if tracked else None
        files[relative] = {"baseSha256": hashlib.sha256(base).hexdigest() if base is not None else None,
            "sha256": hashlib.sha256(present).hexdigest()}
    return {"id": VARIANT, "baseCommit": invoke(root, "rev-parse", "HEAD").decode().strip(),
        "hermesReference": "40d1e95f37e409f9f618f32c170661c66b86a4f4", "files": files,
        "patchSha256": hashlib.sha256(invoke(root, "diff", "--binary", "HEAD", "--", *FILES)).hexdigest(),
        "sourceManifestSha256": hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
        "change": "Enabled V2-only normal Pi runtime; V1 deprecated with historical sources retained. Historical V1 regressions explicitly select V1. V2 bridge SDK allowlist includes all four readers; verify executable registration and actual provider declarations before requests. Pin project policy/configuration and bridge regression. BM25 pi-terms-v2, Qwen vectors, RRF top50, automatic top10 skill descriptions/top20 memories. Paid budgets unchanged; failed wiring attempts and historical results remain separate."}


def verify_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    variant = config["coreVariant"]
    if (config.get("evolutionEngine") != "hermes-v2" or config.get("experimentProtocol") not in PROTOCOLS
        or variant["id"] != VARIANT or variant["baseCommit"] != config["piCommit"]
        or set(variant["files"]) != set(FILES)
        or config.get("retrieval", {}).get("lexical", {}).get("algorithm") != "bm25"):
        raise RuntimeError("Unknown BM25 engine, protocol or exact source list.")
    tracked = set(invoke(root, "diff", "--name-only", "HEAD", "--", *core_paths, *FILES).decode().splitlines())
    untracked = set(invoke(root, "ls-files", "--others", "--exclude-standard", "--", *core_paths, *FILES).decode().splitlines())
    registered_ignored = set(invoke(root, "ls-files", "--others", "--ignored", "--exclude-standard", "--", *FILES).decode().splitlines())
    expected = {p for p, proof in variant["files"].items() if proof["baseSha256"] != proof["sha256"]}
    if tracked | untracked | registered_ignored != expected or create_variant(root) != variant:
        raise RuntimeError("BM25 source, untracked file or patch hashes changed after preparation.")
