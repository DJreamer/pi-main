"""Run each dialogue with its own Pi session, declared business tools, simulator and public trace."""

from contextlib import ExitStack, closing, contextmanager
import json
import math
import os
from pathlib import Path
import time
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import novada_serp
import run
import variant_dialogue as protocol
from claw_eval.config import SandboxConfig
from claw_eval.runner.sandbox_dispatcher import SandboxToolDispatcher
from dialogue_trace import MeteredSimulator, PublicDialogue
from sandbox_eval import IsolatedRunner, save_workspace


def check_task(task):
    i = protocol.TASKS.index(task.task_id)
    names = [] if i in (0, 2) else ["Bash"] if i == 1 else ["Bash", "web_search", "web_fetch"]
    if ([t.name for t in task.tools] != names or not task.user_agent.enabled or not task.user_agent.persona
            or task.user_agent.max_rounds != 8 or task.environment.max_turns != 25 or task.environment.timeout_seconds != 900
            or [s.name for s in task.services] != (["web_real"] if "web_search" in names else [])
            or [e.tool_name for e in task.tool_endpoints] != [n for n in names if n.startswith("web_")]
            or task.prompt.attachments or task.sandbox_files or task.sandbox_grader_files or task.environment.fixtures
            or task.env_snapshot_files or task.env_snapshot_commands or task.local_grader_files):
        raise ValueError(f"Multi-turn tool, fixture or simulator contract changed for {task.task_id}.")


def web_settings(directory, config):
    rate = json.loads((directory / "搜索计费.json").read_text(encoding="utf-8-sig"))
    transport = config.get("webSearchTransport")
    if transport not in (None, novada_serp.TRANSPORT):
        raise ValueError("Unknown registered search transport.")
    endpoint = novada_serp.ENDPOINT if transport else os.environ.get("SERP_API_URL", novada_serp.LEGACY_ENDPOINT)
    parsed = urlsplit(endpoint)
    if not os.environ.get("SERP_DEV_KEY"):
        raise ValueError("请在 Windows 环境变量中设置官方网页搜索服务的 SERP_DEV_KEY，再重新打开本入口。")
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("SERP_API_URL must be an HTTPS service URL without credentials or query parameters.")
    price = rate["usdPerSearch"]
    if type(price) not in (int, float) or not math.isfinite(price) or price < 0 or not rate["basis"].strip():
        raise ValueError("请在本计划的 搜索计费.json 中填写每次实际搜索的美元价格和依据。")
    return {"usdPerSearch": price, "basis": rate["basis"], "endpoint": endpoint,
            **({"transport": transport, "method": "POST"} if transport else {})}


def use_local_services():
    for name in ("NO_PROXY", "no_proxy"):
        os.environ[name] = ",".join(filter(None, [os.environ.get(name), "localhost", "127.0.0.1"]))


@contextmanager
def web_service(task, directory, tariff):
    task.apply_port_offset(run.unused_port() - task.services[0].port)
    service = task.services[0]
    worker = run.HERE / "dialogue_web.py"
    service.command = f'python -B -X utf8 "{worker.as_posix()}"'
    service.env.update(WEB_REAL_CACHE_DIR=str(directory / "web-cache"),
                       CLAW_SERP_RECEIPTS=str(directory / "serp-receipts.jsonl"),
                       CLAW_SERP_TRANSPORT=tariff.get("transport", "claw-eval-get"), ERROR_RATE="0.0")
    with run.LocalServiceManager(task.services, cwd=run.DEFAULT_UPSTREAM) as manager:
        if not manager._spawned:
            raise RuntimeError("The trial must own its web service.")
        with httpx.Client(trust_env=False, timeout=10) as http:
            reset = http.post(service.reset_endpoint)
            reset.raise_for_status()
            if reset.json().get("status") != "reset":
                raise RuntimeError("The new web service did not confirm reset.")
            try:
                yield
            finally:
                response = http.get(service.health_check.replace("/health", "/audit"))
                response.raise_for_status()
                run.save(directory / "web-audit.json", response.json())


class TaskTools:
    def __init__(self, task, directory, sandbox, ledger, tariff):
        self.names = {t.name for t in task.tools}
        self.directory, self.ledger, self.tariff = directory, ledger, tariff
        self.sandbox = sandbox
        if "Bash" in self.names and not (sandbox and sandbox.startswith("http://127.0.0.1:")):
            raise ValueError("Bash requires an isolated Docker container.")
        http = run.ToolDispatcher(task.get_endpoint_map())
        if "web_fetch" in self.names:
            # web_real may spend 30 seconds on a page. Allow its error response to reach Pi before the outer timeout.
            http._client.timeout = httpx.Timeout(45)
        self.dispatcher = SandboxToolDispatcher(http, sandbox_url=sandbox) if sandbox else http

    def dispatch(self, tool, trace_id):
        if tool.name not in self.names:
            raise ValueError(f"Tool outside declared task interface: {tool.name}")
        charge = None
        receipts = self.directory / "serp-receipts.jsonl"
        if tool.name == "web_search":
            charge = f"{self.directory.name}/search/{tool.id}"
            self.ledger.require_settled()
            price = self.tariff["usdPerSearch"]
            if charge in self.ledger.records or self.ledger.total_upper() + price > self.ledger.config["maxCampaignEstimatedUsd"]:
                raise run.BudgetStop("Duplicate search reservation or insufficient campaign budget.")
            self.ledger.records[charge] = {"phase": "web_search", "reservedUsd": price, "estimatedUsd": None,
                                           "status": "reserved_usage_unknown", "tariff": self.tariff, "usage": None}
            self.ledger.flush()
            offset = receipts.stat().st_size if receipts.exists() else 0
        result = self.dispatcher.dispatch(tool, trace_id)
        block, event = result[:2]
        with (self.directory / "tool-transports.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(event.model_dump_json() + "\n")
        if len(result) == 3 and result[2]:
            raise ValueError("Unexpected media in a text dialogue.")
        if charge is not None:
            records = []
            if receipts.exists():
                with receipts.open("rb") as stream:
                    stream.seek(offset)
                    records = [json.loads(line) for line in stream]
            if self.tariff.get("transport") == novada_serp.TRANSPORT and records:
                self.ledger.records[charge]["receipts"] = records
                self.ledger.flush()
                if any(r.get("transport") != novada_serp.TRANSPORT or r.get("outcome") != "success" for r in records):
                    last = records[-1]
                    raise run.BudgetStop(f"Novada POST 搜索失败，HTTP {last.get('status')}，"
                                         f"{last.get('providerCategory', last.get('outcome'))}。请查看 serp-receipts.jsonl。")
            if (len(records) > 1 or any(r["status"] != 200 for r in records)
                    or event.response_status >= 500 or not isinstance(event.response_body, dict)):
                raise run.BudgetStop("Search service or billing failed; see the original search receipt.")
            if event.response_body.get("error") and not event.response_body["error"].startswith("Session search limit"):
                raise run.BudgetStop("Official web search failed; preserve the reservation.")
            self.ledger.records[charge].update(status="metered_external_search", externalRequests=len(records),
                                              estimatedUsd=price * len(records))
            self.ledger.flush()
        if event.response_status >= 500:
            raise RuntimeError(f"Tool transport failed for {tool.name} (HTTP {event.response_status}).")
        return block, event

    def close(self):
        self.dispatcher.close()


class DialogueBackend(run.HttpBackend):
    def __init__(self, config, key, tariff=None):
        self.key, self.tariff = key, tariff
        use_local_services()
        self.image = config["imageId"]

    def metadata(self):
        return {"name": "pi-official-public-multiturn", "imageId": self.image, "simulator": protocol.MODEL,
                "searchTariff": self.tariff, "webCache": "fresh per attempt", "dockerHostMounts": [],
                "tools": "task.yaml declarations only; Bash runs in Docker"}

    def visible_history(self, directory):
        messages = json.loads((directory / "public-history.json").read_text(encoding="utf-8"))
        return ("<learning-trajectories>\nHistorical conversation and business tool results. "
                "Check current user requirements.\n" + json.dumps(messages, ensure_ascii=False) + "\n</learning-trajectories>")

    def execute(self, task, config, mode, project, run_dir, ledger, history=None):
        check_task(task)
        run_dir.mkdir(parents=True)
        envelope = run.public_envelope(task, config, project, run_dir, mode, history)
        envelope["serviceId"] += ":dialogue-v1" + (":" + self.image if task.tools else "")
        if task.services and self.tariff.get("transport"):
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
                    if any(t.name == "Bash" for t in task.tools):
                        runner = stack.enter_context(closing(IsolatedRunner(SandboxConfig(enabled=True, image=self.image))))
                        handle = runner.start_container(run_id="pi-dialogue-" + uuid4().hex[:16])
                        stack.callback(runner.stop_container, handle)
                        handle.container.reload()
                        if handle.container.attrs["Config"]["Image"] != self.image:
                            raise ValueError("Docker did not launch the pinned image reference.")
                        sandbox = handle.sandbox_url
                        run.save(run_dir / "sandbox-runtime.json", {"imageId": self.image, "container": handle.container.id,
                                                                   "platformImage": handle.container.attrs["Image"]})
                        stack.callback(save_workspace, handle, run_dir / "workspace.tar")
                        stack.callback(handle.container.stop, timeout=2)
                    dispatcher = TaskTools(task, run_dir, sandbox, ledger, self.tariff)
                    result, events, failure = run.run_bridge(envelope, ledger, run_dir, task,
                                                              dispatcher=dispatcher, dialogue=dialogue)
                    if result and not failure and not result["runError"] and not result["agentDecisionErrors"]:
                        dialogue.verify_native(result)
            except (Exception, run.BudgetStop) as exc:
                failure = f"{type(exc).__name__}: {exc}"
            finally:
                dialogue.collect(events)
                dialogue.write_trace(result, failure or (result or {}).get("runError"))
                run.save(run_dir / "execution-status.json", {"failure": failure, "hasPiResult": result is not None})
        return result, failure
