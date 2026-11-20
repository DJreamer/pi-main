"""Audit saved Pi requests, official traces, frozen sources and costs without model calls."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import zipfile

from report import payload_texts, report, request_texts
from run import manifest, save


def verify_tool_execution(native: dict, dispatches: list[dict], *, blocked: dict | None = None) -> list[dict]:
    """Account for dispatches, truncated calls and explicitly evidenced reviewed-workflow blocks."""
    calls = [(block, response["stopReason"]) for response in native["responses"]
             for block in response["content"] if block["type"] == "toolCall"]
    results = [entry["message"] for entry in native["entries"]
               if entry["type"] == "message" and entry["message"]["role"] == "toolResult"]
    assert len(calls) == len(results), "Tool intent and native results disagree."
    executed = {event["tool_use_id"]: event for event in dispatches}
    assert len(executed) == len(dispatches), "Duplicate dispatch IDs."
    assert len({call["id"] for call, _ in calls}) == len(calls), "Duplicate native tool IDs."
    rejected = []
    observed = []
    for (call, stop_reason), result in zip(calls, results):
        assert call["id"] == result["toolCallId"] and call["name"] == result["toolName"]
        dispatch = executed.get(call["id"])
        rejection = (blocked or {}).get(call["id"])
        if rejection:
            assert dispatch is None and result["isError"] and call["name"] == rejection["tool"]
            assert call["arguments"] == rejection["arguments"]
            assert result["content"] == [{"type": "text", "text": rejection["reason"]}]
            rejected.append({"id": call["id"], "name": call["name"], "reason": rejection["reason"]})
        elif dispatch is None:
            reason = f'Tool call "{call["name"]}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.'
            assert stop_reason == "length" and result["isError"]
            assert result["content"] == [{"type": "text", "text": reason}], "Unexplained tool non-execution."
            rejected.append({"id": call["id"], "name": call["name"], "reason": reason})
        else:
            assert call["name"] == dispatch["tool_name"]
            assert call["arguments"] == dispatch["request_body"]
            observed.append(dispatch["tool_use_id"])
    assert observed == [event["tool_use_id"] for event in dispatches], "Dispatch order or coverage differs."
    return rejected


def audit(campaign: Path, *, require_scored: bool = True) -> dict:
    data = report(campaign)
    config = data["config"]
    assert data["scopeWiringValid"], "Learning and evaluation scopes differ."
    assert (
        data["actualCampaignUsage"]["unknownUsageRequests"] == 0
    ), "Usage is incomplete."
    checked_sources = 0
    rejected_calls = []
    for case in config["cases"]:
        project = campaign / "projects" / case["taskId"]
        frozen = json.loads(
            (project / "snapshot/manifest.json").read_text(encoding="utf-8")
        )
        assert (
            manifest(project / ".pi/evolution") == frozen["memory"]
        ), "Frozen memory changed."
        assert (
            manifest(Path(frozen["sourceRoot"])) == frozen["sources"]
        ), "Native sources changed."
        checked_sources += len(frozen["sources"])
    for row in data["rows"]:
        if require_scored:
            assert row["status"] == "scored", f"Trial is incomplete: {row['runDir']}"
        directory = Path(row["runDir"])
        native = json.loads((directory / "pi-result.json").read_text(encoding="utf-8"))
        envelope = json.loads(
            (directory / "agent-input.json").read_text(encoding="utf-8")
        )
        texts = payload_texts(directory / "provider-requests.jsonl")
        requests = [
            json.loads(line)["payload"]
            for line in (directory / "provider-requests.jsonl")
            .read_text(encoding="utf-8")
            .splitlines()
        ]
        assert len(requests) == native["requests"]
        assert all(
            p["model"] == config["modelId"]
            and p["thinking"] == {"type": "disabled"}
            and p["max_tokens"] <= config["maxOutputTokens"]
            for p in requests
        )
        declared = {t["name"]: t for t in envelope["tools"]}
        for request in requests:
            assert {t["function"]["name"] for t in request["tools"]} == set(declared)
            for tool in request["tools"]:
                official = declared[tool["function"]["name"]]
                assert tool["function"]["parameters"] == official["input_schema"]
                assert tool["function"]["description"] == official["description"]
        if row["group"] == "A":
            assert not any(
                "<evolution-" in t or "<learning-trajectories>" in t for t in texts
            )
        if row["group"] == "B":
            assert all(envelope["history"] in request_texts(p) for p in requests)
        if row["group"] == "C":
            assert all(
                m["inActualRequest"] for m in row["memories"]
            ), "A selected memory did not reach the model."
            for entry in native["entries"]:
                if (
                    entry["type"] == "custom"
                    and entry.get("customType") == "evolution-fact-retrieval"
                ):
                    references = [
                        entry["data"]["content"],
                        entry["data"]["learned"]["content"],
                    ]
                    assert all(
                        ref in request_texts(p)
                        for ref in references
                        if ref
                        for p in requests
                    ), "A memory snapshot changed within the tool loop."
        trace = [
            json.loads(line)
            for line in (directory / "claw-trace.jsonl")
            .read_text(encoding="utf-8")
            .splitlines()
        ]
        dispatches = [e for e in trace if e["type"] == "tool_dispatch"]
        rejected_calls.extend(
            {"runDir": str(directory), **call}
            for call in verify_tool_execution(native, dispatches)
        )
        total = row["usageIncludingJudge"]["estimatedUsd"]
        assert (
            abs(
                total
                - row["executionUsage"]["estimatedUsd"]
                - row["gradingUsage"]["estimatedUsd"]
            )
            < 1e-10
        )
    versions = json.loads((campaign / "versions.json").read_text(encoding="utf-8"))
    archive = campaign / "adapter-used.zip"
    if archive.exists():
        with zipfile.ZipFile(archive) as saved:
            for filename in ("run.py", "pi-bridge.ts", "protocol.ts"):
                assert (
                    hashlib.sha256(saved.read(filename)).hexdigest()
                    == versions["adapter"][filename]
                ), "Archived adapter differs from executed version."
    return {
        "passed": True,
        "auditedTrials": len(data["rows"]),
        "scoredTrials": sum(row["status"] == "scored" for row in data["rows"]),
        "piRejectedToolCalls": rejected_calls,
        "checkedSourceFiles": checked_sources,
        "actualInjectedMemories": sum(r["memoryHits"] for r in data["rows"]),
        "unknownUsageRequests": 0,
        "campaignEstimatedUsd": data["actualCampaignUsage"]["estimatedUsd"],
        "adapterArchiveVerified": archive.exists(),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("campaign", type=Path)
    args = parser.parse_args()
    campaign = args.campaign.resolve()
    result = audit(campaign)
    save(campaign / "audit-verification.json", result)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
