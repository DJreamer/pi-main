"""Inventory all pinned task declarations without launching services, graders or model requests."""

from __future__ import annotations

import argparse
from collections import Counter
from pathlib import Path

import run
from claw_eval.models.task import TaskDefinition


def inventory() -> dict:
    media = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".mp4", ".mp3", ".wav", ".mov", ".avi", ".pptx", ".docx"}
    known_services = {"gmail", "todo", "contacts", "finance", "notes", "kb", "helpdesk", "inventory"}
    validated = {"T008_todo_management", "T010_contact_lookup", "T006_email_reply_draft", "T012_expense_report", "T014_meeting_notes", "T016_kb_search", "T018_ticket_triage", "T020_inventory_check", "T100_reverse_decoder", "T103_schema_migration"}
    tasks = []
    for path in sorted((run.DEFAULT_UPSTREAM / "tasks").glob("*/task.yaml")):
        task = TaskDefinition.from_yaml(path)
        split = "multi_turn" if task.user_agent.enabled else "multimodal" if "multimodal" in task.tags else "general"
        gaps = []
        if split != "general":
            gaps.append("需要对应多轮或多模态协议")
        if task.prompt.attachments:
            gaps.append("附件输入尚未适配")
        if task.environment.enable_todo or task.environment.enable_compact:
            gaps.append("官方辅助工具尚未适配")
        if task.environment.max_turns > 30:
            gaps.append("官方轮数超过当前边界 Schema 的 30")
        public = task.sandbox_files or task.environment.fixtures
        missing = [relative for relative in [*public, *task.sandbox_grader_files, *task.local_grader_files]
                   if not (path.parent / relative).is_file() and not (run.DEFAULT_UPSTREAM / relative).is_file()]
        if missing:
            gaps.append("声明资源需按官方规则补齐")
        if any(Path(relative).suffix.lower() in media for relative in public):
            gaps.append("声明文件包含尚未适配的媒体或文档")
        if not task.services and not task.tools and not task.tool_endpoints:
            shape = "text-sandbox"
        elif len(task.services) == 1 and task.tools and {tool.name for tool in task.tools} == set(task.get_endpoint_map()):
            shape = "single-http"
            if task.services[0].name not in known_services:
                gaps.append("服务实现或外部依赖尚未验证")
            if task.sandbox_grader_files or task.env_snapshot_commands or task.env_snapshot_files:
                gaps.append("需要 HTTP 与文件沙箱组合适配")
        else:
            shape = "unadapted"
            gaps.append("服务和工具组合尚未适配")
        tasks.append({
            "taskId": task.task_id, "split": split, "language": task.prompt.language,
            "category": task.category, "shape": shape, "staticCandidate": not gaps,
            "wiringPreviouslyExercised": task.task_id in validated,
            "newPaidRunApprovedByInventory": False,
            "gaps": gaps, "missingResources": missing,
            "services": [service.name for service in task.services],
            "declaredFilesWithoutAgentFileTools": shape == "single-http" and bool(task.sandbox_files),
            "officialMaxTurns": task.environment.max_turns,
            "yamlSha256": run.digest(path),
        })
    assert len(tasks) == len({task["taskId"] for task in tasks}) == 300
    return {
        "clawCommit": run.git("rev-parse", "HEAD", cwd=run.DEFAULT_UPSTREAM),
        "taskCount": len(tasks),
        "splitCounts": dict(Counter(task["split"] for task in tasks)),
        "staticCandidateCounts": dict(Counter(task["shape"] for task in tasks if task["staticCandidate"])),
        "rule": "Declaration inventory only. Candidates still require official service/resource/grader validation, an independent learning plan and a fixed configuration/budget. No Agent, grader or model was executed.",
        "tasks": tasks,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    data = inventory()
    run.save(args.output, data)
    print({name: data[name] for name in ("taskCount", "splitCounts", "staticCandidateCounts")})
    for task in data["tasks"]:
        if task["staticCandidate"] and not task["wiringPreviouslyExercised"]:
            print(task["shape"], task["taskId"])


if __name__ == "__main__":
    main()
