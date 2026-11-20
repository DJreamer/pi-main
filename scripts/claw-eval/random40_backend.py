"""Reuse isolated official task environments for the independently registered random text sample."""

from contextlib import ExitStack, closing
import json
import time
from uuid import uuid4

import run
from claw_eval.config import SandboxConfig
from dialogue_backend import DialogueBackend, TaskTools, use_local_services, web_service
from dialogue_trace import MeteredSimulator, PublicDialogue
from sandbox_eval import IsolatedRunner, SandboxBackend, save_workspace
import variant_random40 as protocol


def check_dialogue(task):
    """Accept only the pre-inventoried official text-dialogue shape, without a task-ID allowlist."""
    names = [tool.name for tool in task.tools]
    if (names not in ([], ["Bash"], ["Bash", "web_search", "web_fetch"])
            or [service.name for service in task.services] != (["web_real"] if "web_search" in names else [])
            or [endpoint.tool_name for endpoint in task.tool_endpoints] != [name for name in names if name.startswith("web_")]
            or not task.user_agent.enabled or not task.user_agent.persona or task.user_agent.max_rounds != 8
            or task.environment.max_turns != 25 or task.environment.timeout_seconds != 900
            or task.prompt.attachments or task.sandbox_files or task.sandbox_grader_files or task.environment.fixtures
            or task.local_grader_files or task.env_snapshot_files or task.env_snapshot_commands
            or task.environment.enable_todo or task.environment.enable_compact):
        raise ValueError("Random dialogue no longer matches the preregistered text/tool/resource contract.")


def clean_trace(mode, directory, result):
    """Grade current actions only; keep historical references in the saved actor input and native session."""
    references = []
    if mode == "B":
        references.append(json.loads((directory / "agent-input.json").read_text(encoding="utf-8"))["history"])
    elif mode == "C":
        for entry in result["entries"]:
            if entry["type"] == "custom" and entry.get("customType") == "evolution-v2-retrieval":
                references.extend([entry["data"]["memoryContent"], entry["data"]["catalogContent"]])
    references = list(filter(None, references))
    path = directory / "claw-trace.jsonl"
    original = run.digest(path)
    raw = path.read_bytes()
    lines = raw.splitlines(keepends=True)
    if json.loads(lines[0])["type"] != "trace_start":
        raise ValueError("Reference projection requires the original ungraded trace.")
    for offset, reference in enumerate(references, start=1):
        event = json.loads(lines[offset])
        if (event["type"] != "message" or event["message"]["role"] != "user"
                or len(event["message"]["content"]) != 1 or event["message"]["content"][0].get("text") != reference):
            raise ValueError("Historical reference prefix differs from the retained native input.")
    if references:
        with (directory / "trace-before-reference-filter.jsonl").open("xb") as saved:
            saved.write(raw)
        path.write_bytes(b"".join([lines[0], *lines[len(references)+1:]]))
    run.save(directory / "trace-projection.json", {"group": mode, "historicalReferenceFramesExcluded": True,
             "removedReferenceCount": len(references), "originalSha256": original, "gradingTraceSha256": run.digest(path),
             "rule": "Only current actor messages, actual tools and official audit state are scored; no learning-reference prose."})


class RandomDialogueBackend(DialogueBackend):
    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
        check_dialogue(task)
        run_dir.mkdir(parents=True)
        envelope = run.public_envelope(task, config, project, run_dir, mode, history)
        envelope["serviceId"] += ":random40-dialogue-v1" + (":" + self.image if task.tools else "")
        if task.services:
            envelope["serviceId"] += ":" + self.tariff["transport"]
        run.save(run_dir / "run-config.json", {"taskId": task.task_id, "group": mode, "configuration": config,
                 "backend": self.metadata(), "startedAt": time.time()})
        result, events, failure = None, [], None
        with closing(MeteredSimulator(config, ledger, self.key, run_dir, mode)) as simulator:
            dialogue = PublicDialogue(task, run_dir, simulator.agent.generate_response)
            try:
                with ExitStack() as stack:
                    sandbox = None
                    if task.services:
                        stack.enter_context(web_service(task, run_dir, self.tariff))
                    if any(tool.name == "Bash" for tool in task.tools):
                        runner = stack.enter_context(closing(IsolatedRunner(SandboxConfig(enabled=True, image=self.image))))
                        handle = runner.start_container(run_id="pi-random40-" + uuid4().hex[:16])
                        stack.callback(runner.stop_container, handle)
                        handle.container.reload()
                        if handle.container.attrs["Config"]["Image"] != self.image:
                            raise ValueError("Docker did not use the immutable random40 image.")
                        sandbox = handle.sandbox_url
                        run.save(run_dir / "sandbox-runtime.json", {"imageId": self.image,
                            "container": handle.container.id, "platformImage": handle.container.attrs["Image"]})
                        stack.callback(save_workspace, handle, run_dir / "workspace.tar")
                        stack.callback(handle.container.stop, timeout=2)
                    result, events, failure = run.run_bridge(envelope, ledger, run_dir, task,
                        dispatcher=TaskTools(task, run_dir, sandbox, ledger, self.tariff), dialogue=dialogue)
                    if result and not failure and not result["runError"] and not result["agentDecisionErrors"]:
                        dialogue.verify_native(result)
            except (Exception, run.BudgetStop) as exc:
                failure = f"{type(exc).__name__}: {exc}"
            finally:
                dialogue.collect(events)
                dialogue.write_trace(result, failure or (result or {}).get("runError"))
                run.save(run_dir / "execution-status.json", {"failure": failure, "hasPiResult": result is not None})
        return result, failure


class RandomHttpBackend(run.HttpBackend):
    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
        result, failure = super().execute(task, config, mode, project, run_dir, ledger, history)
        if result is not None and failure is None and mode != "learn":
            clean_trace(mode, run_dir, result)
        return result, failure


class RandomSandboxBackend(SandboxBackend):
    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
        result, failure = super().execute(task, config, mode, project, run_dir, ledger, history)
        if result is not None and failure is None and mode != "learn":
            clean_trace(mode, run_dir, result)
        return result, failure


def backend(config, key, tariff):
    use_local_services()
    if config["experimentProtocol"] == protocol.DIALOGUE:
        return RandomDialogueBackend(config, key, tariff)
    if config["randomTaskKind"] == "sandbox":
        return RandomSandboxBackend(config)
    return RandomHttpBackend()
