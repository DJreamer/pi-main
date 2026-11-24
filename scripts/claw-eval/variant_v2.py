"""Pin every V2 source, including untracked additions, without relaxing V1's tuning rules."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess

VARIANT = "hermes-skill-memory-v2"
PROTOCOLS = {"same-task-1-hermes-v2-wiring", "same-task-10-hermes-v2"}
FILES = (
    ".pi/extensions/evolution.ts",
    ".pi/lib/evolution/project-config.ts",
    ".pi/lib/evolution/fact-extractor.ts",
    ".pi/lib/evolution/README.md",
    "packages/coding-agent/test/suite/evolution-fact-extractor.test.ts",
    "packages/coding-agent/test/suite/evolution-v2.test.ts",
    "packages/coding-agent/test/suite/evolution-v2-security-policy.test.ts",
    "packages/coding-agent/examples/sdk/26-self-evolution-v2.ts",
    *(".pi/lib/evolution-v2/" + name for name in (
        "README.md", "types.ts", "evidence.ts", "security-policy.ts", "store.ts", "recall.ts", "review.ts",
        "queue.ts", "project.ts", "session.ts", "project-extension.ts", "index.ts",
    )),
)


def invoke(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=root)


def create_variant(root: Path) -> dict:
    files = {}
    for relative in FILES:
        present = (root / relative).read_bytes()
        tracked = subprocess.run(
            ["git", "cat-file", "-e", f"HEAD:{relative}"], cwd=root,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0
        base = invoke(root, "show", f"HEAD:{relative}") if tracked else None
        files[relative] = {
            "baseSha256": hashlib.sha256(base).hexdigest() if base is not None else None,
            "sha256": hashlib.sha256(present).hexdigest(),
        }
    return {
        "id": VARIANT,
        "baseCommit": invoke(root, "rev-parse", "HEAD").decode().strip(),
        "hermesReference": "40d1e95f37e409f9f618f32c170661c66b86a4f4",
        "files": files,
        "patchSha256": hashlib.sha256(invoke(root, "diff", "--binary", "HEAD", "--", *FILES)).hexdigest(),
        "sourceManifestSha256": hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
        "change": "Opt-in independent V2 library, evidence labels, bounded review, progressive skills and scoped memories. Includes the retained user-requested V1 input-cap removal.",
    }


def verify_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    variant = config["coreVariant"]
    if (
        config.get("evolutionEngine") != "hermes-v2"
        or config.get("experimentProtocol") not in PROTOCOLS
        or variant["id"] != VARIANT
        or variant["baseCommit"] != config["piCommit"]
        or set(variant["files"]) != set(FILES)
    ):
        raise RuntimeError("Unknown V2 engine, protocol or exact source file list.")
    tracked = set(invoke(root, "diff", "--name-only", "HEAD", "--", *core_paths, *FILES).decode().splitlines())
    untracked = set(invoke(root, "ls-files", "--others", "--exclude-standard", "--", *core_paths, *FILES).decode().splitlines())
    expected = {relative for relative, proof in variant["files"].items() if proof["baseSha256"] != proof["sha256"]}
    if tracked | untracked != expected:
        raise RuntimeError("V2 core changes or untracked sources differ from the exact registered file set.")
    if create_variant(root) != variant:
        raise RuntimeError("V2 source or patch hashes changed after preparation.")
