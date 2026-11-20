"""Register the two independent public-dialogue batches and their complete source manifests."""

import json
from pathlib import Path

import freeze_files
import novada_serp
import variant_reviewed

PROTOCOL = "same-task-multiturn-reviewed-flash-v1"
VARIANT = "hermes-v2-reviewed-multiturn"
COMPLETION_PROTOCOL = "same-task-multiturn-fetch-repair-v1"
COMPLETION_VARIANT = "hermes-v2-reviewed-multiturn-fetch-repair"
UNSTARTED_PROTOCOL = "same-task-multiturn-unstarted-v1"
UNSTARTED_VARIANT = "hermes-v2-reviewed-multiturn-unstarted"
PROTOCOLS = frozenset((PROTOCOL, COMPLETION_PROTOCOL, UNSTARTED_PROTOCOL))
COMPLETION_NOTE = ("Post-hoc infrastructure amendment: keep the first five tasks and the failed restaurant learning immutable. "
                   "Retry only restaurant learning once in a new empty project, then run the two unstarted tasks. "
                   "Each new task has one learning conversation and one A/B/C trial. Local web dispatch waits 45 seconds; "
                   "official fetch keeps 30 seconds. Carry the entire preceding ledger into the original USD 1 total cap. "
                   "Report adapter versions separately; do not claim a homogeneous original eight-task experiment.")
UNSTARTED_NOTE = ("Post-hoc independent continuation of only never-started accessibility/inventory tasks. "
                  "Never repeat a task with an existing project or formal attempt. Preserve every preceding failure and score. "
                  "Retain hash-bound historical malformed-search reservations as unknown, not zero or settled; "
                  "new live failures still stop their campaign. Carry all earlier requests into the unchanged USD 1 total cap.")
SERVER_FAILURE_NOTE = ("Also retain the hash-bound preceding Novada HTTP 502 / serp capture failed reservation as unknown. "
                       "This is a failed provider request, never a successful or empty search; do not repeat its task.")
MODEL = "deepseek-flash"
TASKS = (
    "C01zh_mortgage_prepay", "C04zh_image_processing", "C16en_hr_workforce_planning",
    "C19en_ab_testing_sample_size", "C23zh_academic_writing", "C31zh_restaurant_management",
    "C33zh_accessibility_design", "C38zh_inventory_management",
)
IMAGE = "sha256:4db33f03657bdca817c42d56e284bb8531e5db769fa017113cc9f84fc0c0e470"


def cases(stage):
    if stage not in ("pilot", "eight", "completion"):
        raise ValueError("Unknown dialogue stage.")
    return [{"taskId": name, "family": name.split("_", 1)[1], "learningInput": "same-task-public"}
            for name in (TASKS[:1] if stage == "pilot" else TASKS[5:] if stage == "completion" else TASKS)]


def create_variant(root):
    proof = variant_reviewed.create_variant(root, extra_files=(
        "packages/coding-agent/test/suite/evolution-dialogue.test.ts",
    ))
    return {**proof, "id": VARIANT, "change": PROTOCOL}


def verify_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    stage = config["dialogueStage"]
    if stage not in ("pilot", "eight"):
        raise ValueError("Historical dialogue variants support only their original stages.")
    expected = {
        "cases": cases(stage), "groups": ["A", "B", "C"], "trials": 1, "groupOrderByTrial": [["A", "B", "C"]],
        "evolutionEngine": "hermes-v2", "workflow": variant_reviewed.WORKFLOW, "experimentProtocol": PROTOCOL,
        "modelId": MODEL, "judgeModel": MODEL, "simulatorModel": MODEL,
        "backgroundReview": {"modelId": MODEL, "maxRequests": 16, "timeoutSeconds": 300, "maxOutputTokens": 4096},
        "maxTurns": 25, "maxInputBytes": 150000, "maxOutputTokens": 2048, "maxTotalOutputTokens": 16384,
        "timeoutSeconds": 900, "simulatorMaxOutputTokens": 1024, "judgeMaxOutputTokens": 1024,
        "judgeMaxCallsPerRun": 4, "providerRetries": 0, "infrastructureReruns": 0, "imageId": IMAGE,
        "maxCampaignEstimatedUsd": 0.20 if stage == "pilot" else 1.0,
        "retrieval": json.loads((root / ".pi/evolution.json").read_text(encoding="utf-8"))["retrieval"],
    }
    if config.get("webSearchTransport") not in (None, novada_serp.TRANSPORT) or any(config.get(k) != v for k, v in expected.items()):
        raise ValueError("The registered multi-turn tasks, models, tools or budgets changed.")
    variant = config["coreVariant"]
    if variant["baseCommit"] != config["piCommit"] or create_variant(root) != variant:
        raise ValueError("Multi-turn source files differ from the prepared batch.")
    variant_reviewed.verify_changed_paths(root, variant, core_paths)


def create_completion_variant(root):
    proof = create_variant(root)
    return {**proof, "id": COMPLETION_VARIANT, "change": COMPLETION_PROTOCOL}


def completion_configuration(original, proof, variant):
    """Change only the declared task tail, adapter identity and infrastructure amendment."""
    return {**original, "coreVariant": variant, "experimentProtocol": COMPLETION_PROTOCOL,
            "dialogueStage": "completion", "purpose": "same-task-multiturn-infrastructure-completion",
            "cases": cases("completion"), "completionFrom": proof,
            "selectionRule": "Prespecified final three tasks after the first five completed; restaurant learning retry is explicit.",
            "protocolDifferences": [*original["protocolDifferences"], COMPLETION_NOTE]}


def verify_completion_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    proof = config["completionFrom"]
    evidence_path = Path(proof["evidenceManifest"])
    if freeze_files.file_hash(evidence_path) != proof["evidenceManifestSha256"]:
        raise ValueError("Interrupted campaign manifest changed.")
    evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
    original_path = Path(proof["runDir"]) / "preregistered.json"
    if freeze_files.file_hash(original_path) != evidence["files"]["preregistered.json"]:
        raise ValueError("Original multi-turn configuration changed.")
    original = json.loads(original_path.read_text(encoding="utf-8"))
    if (original["experimentProtocol"] != PROTOCOL or original["dialogueStage"] != "eight"
            or original["cases"] != cases("eight") or original["maxCampaignEstimatedUsd"] != 1.0
            or config != completion_configuration(original, proof, create_completion_variant(root))):
        raise ValueError("Completion changed task models, output limits, original budget or registered sources.")
    variant_reviewed.verify_changed_paths(root, config["coreVariant"], core_paths)


def create_unstarted_variant(root):
    proof = create_variant(root)
    return {**proof, "id": UNSTARTED_VARIANT, "change": UNSTARTED_PROTOCOL}


def unstarted_configuration(original, proof, variant):
    return {**original, "coreVariant": variant, "experimentProtocol": UNSTARTED_PROTOCOL,
            "dialogueStage": "completion", "purpose": "same-task-multiturn-never-started-only",
            "cases": [{"taskId": name, "family": name.split("_", 1)[1], "learningInput": "same-task-public"}
                      for name in proof["taskIds"]], "unstartedFrom": proof,
            "selectionRule": "Only a never-started suffix of the originally fixed accessibility/inventory tasks; no score selection.",
            "protocolDifferences": [*original["protocolDifferences"], UNSTARTED_NOTE,
                                    *([SERVER_FAILURE_NOTE] if proof.get("serverFailures") else [])]}


def verify_unstarted_variant(root: Path, config: dict, core_paths: list[str]) -> None:
    proof = config["unstartedFrom"]
    evidence_path = Path(proof["originalEvidence"])
    if freeze_files.file_hash(evidence_path) != proof["originalEvidenceSha256"]:
        raise ValueError("Original evidence manifest changed.")
    evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
    original_path = Path(proof["originalRunDir"]) / "preregistered.json"
    if freeze_files.file_hash(original_path) != evidence["files"]["preregistered.json"]:
        raise ValueError("Original configuration changed.")
    original = json.loads(original_path.read_text(encoding="utf-8"))
    if (original["experimentProtocol"] != PROTOCOL or original["cases"] != cases("eight")
            or original["maxCampaignEstimatedUsd"] != 1.0
            or proof["taskIds"] not in (list(TASKS[6:]), list(TASKS[7:]))
            or config != unstarted_configuration(original, proof, create_unstarted_variant(root))):
        raise ValueError("Unknown unstarted task scope, budget, model or exact sources.")
    variant_reviewed.verify_changed_paths(root, config["coreVariant"], core_paths)
