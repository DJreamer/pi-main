"""Pin the reviewed workflow, including uncommitted engine, fixtures, launchers and adapter sources."""

import hashlib
import json
from pathlib import Path
import subprocess

from variant_bm25 import FILES as BM25_FILES
from variant_v2 import invoke

WORKFLOW = "review-select-check-v1"
VARIANT = "hermes-v2-reviewed-bm25"
PROTOCOL = "same-task-8-reviewed-flash-v1"
EXTRA = (".pi/lib/evolution-v2/decisions.ts", ".pi/lib/evolution-v2/task-workflow.ts",
         "packages/coding-agent/test/suite/evolution-v2-reviewed.test.ts",
         "packages/coding-agent/examples/sdk/27-reviewed-skill.ts")


def create_variant(root: Path, *, extra_files=()) -> dict:
    adapter = invoke(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "scripts/claw-eval").decode().strip("\0").split("\0")
    files = {}
    for relative in sorted(set((*BM25_FILES, *EXTRA, *adapter, *extra_files))):
        tracked = subprocess.run(["git", "cat-file", "-e", f"HEAD:{relative}"], cwd=root,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        files[relative] = {"sha256": hashlib.sha256((root / relative).read_bytes()).hexdigest(),
                           "baseSha256": hashlib.sha256(invoke(root, "show", f"HEAD:{relative}")).hexdigest() if tracked else None}
    return {"id": VARIANT, "baseCommit": invoke(root, "rev-parse", "HEAD").decode().strip(), "files": files,
            "hermesReference": "40d1e95f37e409f9f618f32c170661c66b86a4f4",
            "sourceManifestSha256": hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
            "patchSha256": hashlib.sha256(invoke(root, "diff", "--binary", "HEAD", "--", *files)).hexdigest(),
            "change": WORKFLOW}


def verify_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    from prepare_same_task import HTTP_TASKS

    variant = config["coreVariant"]
    cases = [{"taskId": task, "family": family, "learningInput": "same-task-public"} for task, family in HTTP_TASKS]
    if (config.get("experimentProtocol") != PROTOCOL or config.get("workflow") != WORKFLOW
            or config.get("evolutionEngine") != "hermes-v2" or config["modelId"] != "deepseek-flash"
            or config["judgeModel"] != config["modelId"] or config["backgroundReview"]["modelId"] != config["modelId"]
            or config["trials"] != 1 or config["groups"] != ["A", "B", "C"]
            or config["groupOrderByTrial"] != [["A", "B", "C"]] or config["cases"] != cases
            or config["backgroundReview"] != {"modelId": "deepseek-flash", "maxRequests": 16,
                                             "timeoutSeconds": 300, "maxOutputTokens": 4096}
            or variant["baseCommit"] != config["piCommit"] or create_variant(root) != variant):
        raise RuntimeError("Reviewed protocol, model or source manifest changed.")
    verify_changed_paths(root, variant, core_paths)


def verify_changed_paths(root: Path, variant: dict, core_paths: list[str]) -> None:
    paths = [*core_paths, *variant["files"]]
    changed = set(invoke(root, "diff", "--name-only", "HEAD", "--", *paths).decode().splitlines())
    changed.update(invoke(root, "ls-files", "--others", "--exclude-standard", "--", *paths).decode().splitlines())
    changed.update(invoke(root, "ls-files", "--others", "--ignored", "--exclude-standard", "--", *variant["files"]).decode().splitlines())
    if changed != {p for p, v in variant["files"].items() if v["sha256"] != v["baseSha256"]}:
        raise RuntimeError("Unregistered core changes in reviewed protocol.")
