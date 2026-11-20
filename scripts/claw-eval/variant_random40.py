"""Pin a reproducible random sample from the adapter-compatible text population."""

import hashlib
import json
from pathlib import Path
import random
from urllib.parse import urlsplit

import yaml
import variant_dialogue
import variant_reviewed

GENERAL = "same-task-random40-general-v1"
DIALOGUE = "same-task-random40-dialogue-v1"
PROTOCOLS = frozenset((GENERAL, DIALOGUE))
VARIANT = "hermes-v2-reviewed-random40"
SEED = 20261120
COUNT = 40
TASK_CAP = 1.0
PROBE_CAP = 0.001
MOCK_SERVICES = frozenset(("gmail", "todo", "contacts", "finance", "notes", "kb", "helpdesk", "inventory"))


def inventory(root):
    """Use declarations and resource availability only, never scores or expected solution quality."""
    upstream = root / ".artifacts/claw-eval/upstream"
    rows = []
    media = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".mp4", ".mp3", ".wav", ".mov", ".pptx", ".docx"}
    for path in sorted((upstream / "tasks").glob("*/task.yaml")):
        task = yaml.safe_load(path.read_text(encoding="utf-8"))
        environment, prompt, user = task.get("environment", {}), task["prompt"], task.get("user_agent", {})
        services, tools, endpoints = task.get("services", []), task.get("tools", []), task.get("tool_endpoints", [])
        names = [tool["name"] for tool in tools]
        public = task.get("sandbox_files", []) or environment.get("fixtures", [])
        private = task.get("sandbox_grader_files", [])
        kind = "unsupported"
        reasons = []
        if user.get("enabled"):
            split = "multi_turn"
            if (names in ([], ["Bash"], ["Bash", "web_search", "web_fetch"])
                    and [service["name"] for service in services] == (["web_real"] if "web_search" in names else [])
                    and [endpoint["tool_name"] for endpoint in endpoints] == [name for name in names if name.startswith("web_")]
                    and user.get("persona") and user.get("max_rounds", 3) == 8
                    and environment.get("max_turns", 20) == 25 and environment.get("timeout_seconds", 300) == 900
                    and not public and not private and not task.get("local_grader_files")
                    and not task.get("env_snapshot_files") and not task.get("env_snapshot_commands")):
                kind = "dialogue"
        else:
            split = "multimodal" if "multimodal" in task.get("tags", []) else "general"
            if split == "general" and not services and not tools and not endpoints:
                kind = "sandbox"
            elif (split == "general" and len(services) == 1 and services[0]["name"] in MOCK_SERVICES
                  and names and set(names) == {endpoint["tool_name"] for endpoint in endpoints}
                  and services[0].get("reset_endpoint") and not private
                  and not task.get("env_snapshot_files") and not task.get("env_snapshot_commands")):
                ports = {service["port"] for service in services}
                if all(urlsplit(endpoint["url"]).port in ports for endpoint in endpoints):
                    kind = "http"
        if kind == "unsupported":
            reasons.append("unsupported modality, tool/service combination or dialogue contract")
        if prompt.get("attachments") or environment.get("enable_todo") or environment.get("enable_compact"):
            reasons.append("attachments or unadapted official auxiliary tools")
        if environment.get("max_turns", 20) > 30:
            reasons.append("official model-turn limit exceeds the current bridge schema")
        if any(Path(relative).suffix.lower() in media for relative in public):
            reasons.append("media/document resource requires another adapter")
        if set(public) & set(private):
            reasons.append("public inputs overlap private grader resources")
        for relative in [*public, *private, *task.get("local_grader_files", [])]:
            target = path.parent / relative
            if not target.is_file() and not (upstream / relative).is_file():
                reasons.append(f"missing declared resource: {relative}")
            if kind == "sandbox" and (not target.is_file() or Path(relative).is_absolute() or ".." in Path(relative).parts or "\\" in relative):
                reasons.append(f"sandbox resource is not a supported local relative path: {relative}")
        rows.append({"taskId": task["task_id"], "kind": kind, "split": split,
                     "language": prompt.get("language", "zh"), "category": task.get("category", ""),
                     "eligible": not reasons, "exclusionReasons": reasons,
                     "taskPath": path.relative_to(upstream).as_posix()})
    if len(rows) != 300 or len({row["taskId"] for row in rows}) != 300:
        raise ValueError("Expected the pinned 300-task population.")
    return rows


def sample(rows):
    eligible = sorted((row for row in rows if row["eligible"]), key=lambda row: row["taskId"])
    if len(eligible) < COUNT:
        raise ValueError("Fewer than forty compatible tasks; never fill with unsupported tasks or repeats.")
    return random.Random(SEED).sample(eligible, COUNT)


def create_variant(root):
    proof = variant_dialogue.create_variant(root)
    return {**proof, "id": VARIANT, "change": "fixed-seed-random40-text-subset-v1"}


def configuration(root, selected, selection_proof, variant, probe):
    base = json.loads((root / "scripts/claw-eval/frozen-baseline.json").read_text(encoding="utf-8"))
    project = json.loads((root / ".pi/evolution.json").read_text(encoding="utf-8"))
    result = {key: base[key] for key in ("schemaVersion", "piCommit", "clawCommit", "hfDataset", "hfRevision", "datasetUsed", "judgeProtocol")}
    result.update(purpose="random40-independent-task", experimentProtocol=DIALOGUE if selected["kind"] == "dialogue" else GENERAL,
        evolutionEngine="hermes-v2", workflow=variant_reviewed.WORKFLOW,
        modelId="deepseek-flash", judgeModel="deepseek-flash", simulatorModel="deepseek-flash",
        groups=["A", "B", "C"], trials=1, groupOrderByTrial=[["A", "B", "C"]],
        cases=[{"taskId": selected["taskId"], "family": selected["taskId"].split("_", 1)[1], "learningInput": "same-task-public"}],
        maxTurns=25 if selected["kind"] == "dialogue" else 30,
        maxOutputTokens=2048, maxTotalOutputTokens=16384, maxInputBytes=150000,
        timeoutSeconds=900 if selected["kind"] == "dialogue" else 300,
        judgeMaxOutputTokens=1024, judgeMaxCallsPerRun=4, simulatorMaxOutputTokens=1024,
        maxCampaignEstimatedUsd=TASK_CAP, providerRetries=0, infrastructureReruns=0,
        priceUsdPerMillion={"input": 0.3, "output": 1.2, "cacheRead": 0.006},
        priceBasis="DeepSeek official peak list price recorded 2026-11-17; fixed estimate, not an invoice",
        retrieval=project["retrieval"], recallBudget=project["recallBudget"],
        backgroundReview={"modelId": "deepseek-flash", "maxRequests": 16, "timeoutSeconds": 300, "maxOutputTokens": 4096},
        gradeStoppedAgentRuns=True, historyOverflow="fail; preserve full visible history, never summarize",
        holdout=False, coreVariant=variant, randomSelection=selection_proof, randomTaskKind=selected["kind"],
        imageId=variant_dialogue.IMAGE, webSearchTransport="novada-google-form-post-v1", embeddingProbe=probe,
        selectionRule="Random.sample of sorted eligible declarations with fixed seed; sample frozen before execution.",
        learningRule="One fresh same-task public source; no old memory or cross-task merging; freeze after queue and index settlement.",
        scoringRule="Pinned official grader and formula; exclude historical references and review/selection/check scaffolding from public dialogue.",
        protocolDifferences=[
            "Uniform sample of adapter-compatible text tasks, not all 300 tasks; exclusions and complete pool retained.",
            "One independent source and one A/B/C attempt per task; same-task reuse, no Pass@3 or Pass^3.",
            "Current unchanged V2 reviewed workflow, identical reader tools and task budgets in A/B/C; full B history, frozen C.",
            "Flash actor, reviewer, independent critic, simulator and LLM judge; official graders/formula retained.",
            "Auxiliary selection/check requests count within each task's registered limits. Complete B overflow is a retained failure.",
            "Independent one-task campaigns: infrastructure/unknown billing stops that task; untouched tasks continue without replay or replacement.",
            "Disjoint USD 1 allocations for 40 tasks plus USD 0.001 probe; unknown reservations retained. No historical ledgers are rebilled.",
            "HTTP fixture copies are supplied by the official mock services; no extra file tools are added to their task-declared interface.",
            "Historical/reference frames stay in actor context only, not as newly performed actions in the official grading trace.",
        ])
    if selected["kind"] == "sandbox":
        result["sandbox"] = {"imageId": variant_dialogue.IMAGE, "memoryLimit": "1g", "cpuLimit": 2.0,
                             "checkpointRetention": "delete-after-evidence"}
    return result


def verify_variant(root, config, core_paths):
    proof = config["randomSelection"]
    selection_path = Path(proof["file"])
    if hashlib.sha256(selection_path.read_bytes()).hexdigest() != proof["sha256"]:
        raise ValueError("Random sample proof changed.")
    selection = json.loads(selection_path.read_text(encoding="utf-8"))
    current = inventory(root)
    expected_sample = sample(current)
    if selection["seed"] != SEED or selection["population"] != current or selection["selected"] != expected_sample:
        raise ValueError("Random population or fixed sample changed after registration.")
    if type(proof["position"]) is not int or not 0 <= proof["position"] < COUNT:
        raise ValueError("Invalid random sample position.")
    selected = expected_sample[proof["position"]]
    probe = {"directory": str(selection_path.parent / "embedding-probe"), "maxEstimatedUsd": PROBE_CAP, "chargeToBatch": False}
    expected = configuration(root, selected, proof, create_variant(root), probe)
    if config != expected or config["coreVariant"]["baseCommit"] != config["piCommit"]:
        raise ValueError("Random40 task, source, model or policy changed.")
    variant_reviewed.verify_changed_paths(root, config["coreVariant"], core_paths)
