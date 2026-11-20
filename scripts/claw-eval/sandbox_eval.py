"""Real Pi + official text sandbox tools, with post-agent grader isolation."""

from __future__ import annotations

import argparse
from contextlib import closing
import importlib.metadata
import json
import os
from pathlib import Path, PurePosixPath
import time
import traceback
from uuid import uuid4

import run
import docker
import httpx
from claw_eval.cli import _collect_env_snapshot
from claw_eval.config import SandboxConfig
from claw_eval.models.task import TaskDefinition
from claw_eval.runner.dispatcher import ToolDispatcher
from claw_eval.runner.sandbox_dispatcher import SandboxToolDispatcher
from claw_eval.runner.sandbox_runner import ContainerHandle, SandboxRunner
from claw_eval.runner.sandbox_tools import get_sandbox_tools


class IsolatedRunner(SandboxRunner):
    """Use the official server/lifecycle helpers without host secrets or public ports."""

    def start_container(self, *, run_id: str) -> ContainerHandle:
        container = self._docker.containers.run(
            image=self._image,
            detach=True,
            name=f"claw-agent-{run_id}",
            mem_limit=self._config.memory_limit,
            nano_cpus=int(self._config.cpu_limit * 1e9),
            ports={f"{self._config.sandbox_port}/tcp": ("127.0.0.1", None)},
            labels={"app": "claw-eval", "role": "agent", "run_id": run_id},
            environment={},
        )
        try:
            host_port = self._get_mapped_port(container)
            url = f"http://127.0.0.1:{host_port}"
            self._wait_healthy(f"{url}/health")
            return ContainerHandle(container, host_port, run_id, url)
        except Exception:
            container.remove(force=True)
            raise

    def close(self) -> None:
        self._docker.close()


class TextDispatcher:
    """Require remote sandbox execution and reject unsupported image results explicitly."""

    def __init__(self, sandbox_url: str):
        if not sandbox_url.startswith("http://127.0.0.1:"):
            raise ValueError("A live loopback sandbox URL is required; no local fallback.")
        self.dispatcher = SandboxToolDispatcher(
            ToolDispatcher({}), sandbox_url=sandbox_url
        )

    def dispatch(self, tool_use, trace_id):
        block, event, images = self.dispatcher.dispatch(tool_use, trace_id)
        if images:
            raise RuntimeError("Image tool output is outside this text-only protocol.")
        return block, event

    def close(self) -> None:
        self.dispatcher.close()


def validate_task(task: TaskDefinition) -> None:
    """Validate the declared input boundary before spending model tokens."""
    if task.services or task.tools or task.tool_endpoints:
        raise ValueError("This sandbox pilot supports file tasks without HTTP services.")
    if (
        task.user_agent.enabled or task.prompt.attachments
        or task.environment.enable_todo or task.environment.enable_compact
    ):
        raise ValueError("Multi-turn users, attachments, Todo and Compact are not adapted.")
    public = set(task.sandbox_files or task.environment.fixtures)
    private = set(task.sandbox_grader_files)
    if public & private:
        raise ValueError("Public inputs overlap hidden grader files.")
    root = Path(task.task_file).parent
    for relative in public | private:
        path = PurePosixPath(relative)
        if path.is_absolute() or ".." in path.parts or "\\" in relative:
            raise ValueError(f"Unsupported fixture path: {relative}")
        if not (root / relative).is_file():
            raise FileNotFoundError(root / relative)


def save_workspace(handle: ContainerHandle, path: Path) -> None:
    """Retain exact container workspace bytes on the host before container deletion."""
    chunks, _ = handle.container.get_archive("/workspace")
    with path.open("wb") as stream:
        for chunk in chunks:
            stream.write(chunk)


def check_private_absent(handle: ContainerHandle, task: TaskDefinition) -> dict:
    """Controller-only check; no hidden path or response enters Agent messages."""
    checks = {}
    with httpx.Client(trust_env=False, timeout=15) as client:
        for relative in task.sandbox_grader_files:
            response = client.post(
                f"{handle.sandbox_url}/read", json={"path": f"/workspace/{relative}"}
            )
            response.raise_for_status()
            data = response.json()
            checks[relative] = data
            if data.get("error") != f"File not found: /workspace/{relative}":
                raise RuntimeError("Hidden grader file exists before the Agent has stopped.")
    return {"checkedAt": time.time(), "readResponses": checks, "allAbsent": True}


class SandboxBackend(run.HttpBackend):
    """Reuse the existing freeze/accounting pipeline with independent Docker state."""

    def __init__(self, config: dict):
        # Official HTTP helpers respect NO_PROXY; append loopback without changing persisted settings.
        for name in ("NO_PROXY", "no_proxy"):
            os.environ[name] = ",".join(
                filter(None, [os.environ.get(name, ""), "localhost", "127.0.0.1"])
            )
        self.settings = SandboxConfig(
            enabled=True, image=config["sandbox"]["imageId"],
            memory_limit=config["sandbox"]["memoryLimit"],
            cpu_limit=config["sandbox"]["cpuLimit"],
            enable_browser=False,
        )
        self.checkpoint_retention = config["sandbox"]["checkpointRetention"]
        if self.checkpoint_retention not in ("delete-after-evidence", "keep"):
            raise ValueError("Unknown checkpoint retention policy.")
        with closing(docker.from_env()) as client:
            image = client.images.get(self.settings.image)
            if image.id != self.settings.image:
                raise ValueError("Use an immutable local image ID, not a mutable tag.")
            version = client.version()
        self.runtime = {
            "name": "official-text-sandbox-with-separate-grading-container",
            "imageId": image.id,
            "engine": {key: version[key] for key in ("Version", "ApiVersion", "Os", "Arch")},
            "sdk": {
                name: importlib.metadata.version(name)
                for name in ("docker", "requests", "urllib3", "pywin32")
            },
            "toolNames": [tool.name for tool in get_sandbox_tools(enable_browser=False, enable_media=False)],
            "hostMounts": [], "hostEnvironmentPassedToContainer": [],
            "portBinding": "127.0.0.1", "gradingIsolation": "stop-commit-fresh-container",
            "checkpointRetention": self.checkpoint_retention,
        }
        for case in config["cases"]:
            task = TaskDefinition.from_yaml(
                run.DEFAULT_UPSTREAM / "tasks" / case["taskId"] / "task.yaml"
            )
            validate_task(task)

    def metadata(self) -> dict:
        return self.runtime

    def prepare_training(self, task, case: dict, project: Path):
        if case.get("learningInput") == "same-task-public":
            # Only public fixtures are injected by execute; hidden checks stay controller-side.
            return task.model_copy(deep=True)
        root = project / "training-input"
        root.mkdir(exist_ok=True)
        for relative, content in case["trainingFiles"].items():
            path = PurePosixPath(relative)
            if path.is_absolute() or ".." in path.parts or "\\" in relative:
                raise ValueError("Training inputs must be relative POSIX paths.")
            destination = root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                assert destination.read_text(encoding="utf-8") == content
            else:
                destination.write_text(content, encoding="utf-8")
        # Construct from public interface fields; no evaluation fixture, answer or rubric is copied.
        return TaskDefinition(
            task_id=task.task_id, task_name="Independent Python interface observation",
            category=task.category,
            prompt={"text": case["trainingPrompt"], "language": "en"},
            environment=task.environment.model_copy(update={"fixtures": []}),
            sandbox_files=list(case["trainingFiles"]),
            task_file=str(root / "task.yaml"),
        )

    def grading_snapshot(self, run_dir: Path) -> dict:
        return json.loads((run_dir / "env-snapshot.json").read_text(encoding="utf-8"))

    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
        validate_task(task)
        run_dir.mkdir(parents=True)
        envelope = run.public_envelope(task, config, project, run_dir, mode, history)
        envelope["tools"] = [
            tool.model_dump() for tool in get_sandbox_tools(enable_browser=False, enable_media=False)
        ]
        envelope["serviceId"] += f":sandbox:{self.settings.image}"
        run.save(run_dir / "run-config.json", {
            "taskId": task.task_id, "group": mode, "configuration": config,
            "piCommit": config["piCommit"], "clawCommit": config["clawCommit"],
            "startedAt": time.time(), "backend": self.metadata(),
        })
        runner = IsolatedRunner(self.settings)
        actor = grader_handle = grader_runner = None
        checkpoint = None
        evidence_saved = False
        result, events, failure = None, [], None
        runtime = {
            "startedAt": time.time(), "imageId": self.settings.image,
            "checkpointRetention": self.checkpoint_retention,
        }
        try:
            actor = runner.start_container(run_id=f"pi-{uuid4().hex[:20]}")
            runtime.update(actorContainerId=actor.container.id, actorUrl=actor.sandbox_url)
            expected = len(task.sandbox_files or task.environment.fixtures)
            injected = runner.inject_files(actor, task)
            if injected != expected:
                raise RuntimeError(f"Input injection incomplete: {injected}/{expected}.")
            runtime["privateBeforeAgent"] = check_private_absent(actor, task)
            run.save(run_dir / "sandbox-runtime.json", runtime)
            result, events, failure = run.run_bridge(
                envelope, ledger, run_dir, task, dispatcher=TextDispatcher(actor.sandbox_url)
            )
            runtime["agentEndedAt"] = time.time()
            runtime["privateAfterAgent"] = check_private_absent(actor, task)
            actor.container.stop(timeout=2)
            runtime["actorStoppedAt"] = time.time()
            save_workspace(actor, run_dir / "workspace-agent.tar")
            if mode != "learn":
                # Stopping all actor processes before committing prevents them from observing graders.
                checkpoint = actor.container.commit(
                    repository="pi-claw-checkpoints", tag=f"pi-{uuid4().hex[:20]}"
                )
                runtime["checkpointImageId"] = checkpoint.id
                grader_runner = IsolatedRunner(self.settings, image=checkpoint.id)
                grader_handle = grader_runner.start_container(run_id=f"grade-{uuid4().hex[:20]}")
                runtime.update(graderContainerId=grader_handle.container.id, graderStartedAt=time.time())
                injected = grader_runner.inject_grader_files(grader_handle, task)
                if injected != len(task.sandbox_grader_files):
                    raise RuntimeError("Hidden grader injection incomplete.")
                runtime["privateInjectedAt"] = time.time()
                snapshot = _collect_env_snapshot(grader_handle.sandbox_url, task)
                run.save(run_dir / "env-snapshot.json", snapshot)
                if any("error" in value for value in snapshot.values()):
                    raise RuntimeError("Environment snapshot transport failed; see original snapshot.")
                save_workspace(grader_handle, run_dir / "workspace-graded.tar")
                evidence_saved = True
        except Exception as exc:
            failure = f"{type(exc).__name__}: {exc}"
            runtime["traceback"] = traceback.format_exc()
        finally:
            if grader_handle is not None:
                grader_runner.stop_container(grader_handle)
            if grader_runner is not None:
                grader_runner.close()
            if actor is not None:
                runner.stop_container(actor)
            if checkpoint is not None:
                if self.checkpoint_retention == "delete-after-evidence" and evidence_saved:
                    try:
                        runner._docker.images.remove(checkpoint.id)
                        runtime["checkpointDeletedAt"] = time.time()
                    except docker.errors.DockerException as exc:
                        runtime["checkpointCleanupError"] = f"{type(exc).__name__}: {exc}"
                        failure = failure or "Checkpoint cleanup failed; see sandbox-runtime.json."
                else:
                    runtime["checkpointRetainedReason"] = (
                        "explicit-keep" if self.checkpoint_retention == "keep"
                        else "grading-evidence-incomplete"
                    )
            runner.close()
            runtime["finishedAt"] = time.time()
            runtime["artifacts"] = {
                path.name: run.digest(path) for path in run_dir.glob("workspace-*.tar")
            }
            run.save(run_dir / "sandbox-runtime.json", runtime)
        run.save(run_dir / "audit.json", {})
        run.save(run_dir / "execution-status.json", {"failure": failure, "hasPiResult": result is not None})
        run.write_trace(run_dir / "claw-trace.jsonl", task, envelope, result, events, {}, failure)
        return result, failure


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["preflight", "smoke"])
    parser.add_argument("--config", type=Path, default=run.HERE / "sandbox-smoke.json")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument(
        "--retain-learning-input-limit", action="store_true",
        help="Explicit protocol amendment: retain a verified local V1 input-limit failure as zero memory; requires --resume and never retries learning.",
    )
    args = parser.parse_args()
    config = json.loads(args.config.read_text(encoding="utf-8"))
    backend = SandboxBackend(config)
    if args.command == "preflight":
        report = run.verify_versions(config)
        report["executionBackend"] = backend.metadata()
        run.save(args.output, report)
        print(json.dumps(backend.metadata(), ensure_ascii=False))
        return
    key = run.credentials()
    try:
        run.campaign(
            config, args.output.resolve(), key, resume=args.resume, backend=backend,
            retain_learning_input_limit=args.retain_learning_input_limit,
        )
    except BaseException:
        if args.output.exists():
            run.save(args.output / f"campaign-failure-{uuid4().hex[:8]}.json", {
                "timestamp": time.time(), "traceback": traceback.format_exc(),
            })
        raise


if __name__ == "__main__":
    main()
