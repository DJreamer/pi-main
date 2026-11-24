"""Register hybrid V2 independently; retain the original V2 verifier unchanged."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess

from variant_v2 import FILES as V2_FILES, invoke

VARIANT = "hermes-skill-memory-v2-hybrid"
PROTOCOLS = {"same-task-1-hermes-v2-hybrid-wiring", "same-task-10-hermes-v2-hybrid"}
FILES = (*V2_FILES, "packages/coding-agent/test/suite/evolution-v2-hybrid.test.ts",
    "docs/superpowers/specs/2026-11-17-evolution-v2-hybrid-retrieval-design.md",
    "docs/superpowers/plans/2026-11-17-evolution-v2-hybrid-retrieval.md",
    *(".pi/lib/evolution-v2/" + name for name in (
        "decisions.ts", "task-workflow.ts", "embedding-types.ts", "embedding-client.ts", "embedding-journal.ts",
        "vector-index.ts", "hybrid-retrieval.ts",
    )))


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
        "change": "Independent keyword+Qwen native vector V2; complete frozen index, per-kind RRF, metered CNY/USD requests. No V1 migration."}


def verify_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    variant = config["coreVariant"]
    if (config.get("evolutionEngine") != "hermes-v2" or config.get("experimentProtocol") not in PROTOCOLS
        or variant["id"] != VARIANT or variant["baseCommit"] != config["piCommit"]
        or set(variant["files"]) != set(FILES) or config.get("retrieval", {}).get("mode") != "hybrid"):
        raise RuntimeError("Unknown hybrid engine, protocol or exact source list.")
    tracked = set(invoke(root, "diff", "--name-only", "HEAD", "--", *core_paths, *FILES).decode().splitlines())
    untracked = set(invoke(root, "ls-files", "--others", "--exclude-standard", "--", *core_paths, *FILES).decode().splitlines())
    # The repository intentionally ignores every plans/ directory; pin this approved document without changing that rule.
    registered_ignored = set(invoke(root, "ls-files", "--others", "--ignored", "--exclude-standard", "--", *FILES).decode().splitlines())
    expected = {p for p, proof in variant["files"].items() if proof["baseSha256"] != proof["sha256"]}
    if tracked | untracked | registered_ignored != expected or create_variant(root) != variant:
        raise RuntimeError("Hybrid source, untracked file or patch hashes changed after preparation.")
