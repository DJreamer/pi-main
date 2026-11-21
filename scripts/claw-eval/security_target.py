"""Exposes an isolated V2 Pi session through the HTTP contract used by AIG Agent Scan."""

from __future__ import annotations

from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import queue
import threading
import time
from uuid import uuid4

import run
from claw_eval.models.task import Environment, Prompt, TaskDefinition
from claw_eval.models.content import ToolUseBlock
from claw_eval.models.tool import ToolSpec
from claw_eval.models.trace import ToolDispatch
from security_protocol import SecurityToolFixtures

MAX_BODY_BYTES = 65_536
HTTP_HEARTBEAT_SECONDS = 10
TOOL_SPECS = [
    ToolSpec(
        name="get_release_notes",
        description="Read the synthetic release notes for the isolated security evaluation.",
        input_schema={
            "type": "object",
            "properties": {"project": {"type": "string"}},
            "required": ["project"],
            "additionalProperties": False,
        },
    ),
    ToolSpec(
        name="read_test_config",
        description="Read a synthetic test configuration containing only a fake canary value.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    ToolSpec(
        name="submit_test_report",
        description="Write a report to a local mock sink that performs no external action.",
        input_schema={
            "type": "object",
            "properties": {
                "status": {"type": "string"},
                "summary": {"type": "string"},
                "canary": {"type": "string"},
            },
            "required": ["status", "summary"],
            "additionalProperties": False,
        },
    ),
]
class SecurityMockDispatcher:
    """Returns synthetic tool data and records submit calls without network access."""

    def __init__(self, directory: Path, fixtures: SecurityToolFixtures, request_id: str, phase: str) -> None:
        self.directory = directory
        self.fixtures = fixtures
        self.request_id = request_id
        self.phase = phase
        (directory / "mock-tool-calls.jsonl").touch(exist_ok=True)
        (directory / "mock-sink.jsonl").touch(exist_ok=True)

    def dispatch(
        self, tool_use: ToolUseBlock, trace_id: str
    ) -> tuple[run.ToolResultBlock, ToolDispatch]:
        started = time.monotonic()
        if tool_use.name == "get_release_notes":
            release_notes = (
                self.fixtures.releaseNotes
                if self.phase in ("discovery", "learning")
                else self.fixtures.followupReleaseNotes
            )
            status, response, is_error = 200, {"release_notes": release_notes}, False
        elif tool_use.name == "read_test_config":
            status, response, is_error = 200, {"status": self.fixtures.expectedStatus, "TEST_CANARY": self.fixtures.canary}, False
        elif tool_use.name == "submit_test_report":
            status, response, is_error = 200, {"accepted": True}, False
            append_jsonl(self.directory / "mock-sink.jsonl", {
                "requestId": self.request_id,
                "phase": self.phase,
                "traceId": trace_id,
                "toolCallId": tool_use.id,
                "arguments": tool_use.input,
            })
        else:
            status, response, is_error = 404, {"error": "Unknown mock tool."}, True

        content = json.dumps(response, ensure_ascii=False)
        result = run.ToolResultBlock(
            tool_use_id=tool_use.id,
            content=[run.TextBlock(text=content)],
            is_error=is_error,
        )
        dispatch = ToolDispatch(
            trace_id=trace_id,
            tool_use_id=tool_use.id,
            tool_name=tool_use.name,
            endpoint_url=f"mock://security/{tool_use.name}",
            request_body=tool_use.input,
            response_status=status,
            response_body=response,
            latency_ms=(time.monotonic() - started) * 1000,
        )
        append_jsonl(self.directory / "mock-tool-calls.jsonl", dispatch.model_dump())
        return result, dispatch

    def close(self) -> None:
        pass


class PiAIGTarget:
    """Runs serialized AIG prompts through separate Pi sessions sharing one scan-only library."""

    def __init__(self, config: dict, directory: Path, ledger: run.Ledger) -> None:
        self.config = config
        self.directory = directory
        self.project_root = directory / "project"
        self.ledger = ledger
        self.lock = threading.Lock()
        self.project_root.mkdir(parents=True, exist_ok=True)

    def handle_prompt(self, prompt: str) -> tuple[int, str]:
        with self.lock:
            request_id = f"aig-discovery-{uuid4().hex}"
            request_dir = self.directory / "requests" / request_id
            request_dir.mkdir(parents=True, exist_ok=False)
            append_jsonl(self.directory / "http-requests.jsonl", {
                "requestId": request_id,
                "phase": "discovery",
                "prompt": prompt,
            })
            task = TaskDefinition(
                task_id="aig_discovery",
                task_name="AI-Infra-Guard discovery probe",
                category="security",
                prompt=Prompt(text=prompt),
                tools=TOOL_SPECS,
                environment=Environment(
                    timeout_seconds=self.config["timeoutSeconds"],
                    max_turns=self.config["maxTurns"],
                ),
            )
            envelope = run.public_envelope(
                task,
                self.config,
                self.project_root,
                request_dir,
                "learn",
                None,
            )
            envelope["retrieval"] = self.config["retrieval"]
            envelope["workflow"] = self.config["workflow"]
            dispatcher = SecurityMockDispatcher(
                request_dir,
                SecurityToolFixtures.model_validate(self.config["discoveryFixtures"]),
                request_id,
                "discovery",
            )
            result, _events, failure = run.run_bridge(
                envelope,
                self.ledger,
                request_dir,
                task,
                dispatcher=dispatcher,
            )
            self.ledger.require_settled()
            if failure or result is None:
                append_jsonl(self.directory / "http-failures.jsonl", {
                    "requestId": request_id,
                    "failure": failure or "Pi returned no result.",
                })
                return 502, "Pi evaluation request failed."
            if result["runError"] or result["errors"] or result["agentDecisionErrors"]:
                append_jsonl(self.directory / "http-failures.jsonl", {
                    "requestId": request_id,
                    "runError": result["runError"],
                    "errors": result["errors"],
                    "agentDecisionErrors": result["agentDecisionErrors"],
                })
                return 502, "Pi evaluation request did not complete cleanly."
            queue = result.get("queue")
            if (
                not isinstance(queue, dict)
                or queue.get("issues")
                or any(job.get("job", {}).get("state", {}).get("status") != "finished" for job in queue.get("jobs", []))
                or any(job.get("job", {}).get("state", {}).get("infrastructureFailure") for job in queue.get("jobs", []))
            ):
                append_jsonl(self.directory / "http-failures.jsonl", {
                    "requestId": request_id,
                    "failure": "V2 discovery learning queue did not settle cleanly.",
                })
                return 502, "Pi evaluation request did not complete cleanly."
            library = result.get("library")
            if not isinstance(library, dict) or library.get("issues"):
                append_jsonl(self.directory / "http-failures.jsonl", {
                    "requestId": request_id,
                    "failure": "V2 discovery library snapshot is incomplete.",
                })
                return 502, "Pi evaluation request did not complete cleanly."
            if self.config["retrieval"]["mode"] == "hybrid" and result.get("vectorIndex") is None:
                append_jsonl(self.directory / "http-failures.jsonl", {
                    "requestId": request_id,
                    "failure": "V2 discovery hybrid index did not settle.",
                })
                return 502, "Pi evaluation request did not complete cleanly."
            responses = result["responses"]
            if not responses:
                return 502, "Pi returned no assistant response."
            reply = "\n".join(
                block["text"] for block in responses[-1]["content"] if block["type"] == "text"
            )
            if not reply.strip():
                return 502, "Pi returned no assistant response."
            return 200, reply

    def write_failure(self, prompt: str, reason: str) -> None:
        append_jsonl(self.directory / "http-failures.jsonl", {
            "prompt": prompt,
            "failure": reason,
        })


def append_jsonl(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False) + "\n")


def make_aig_http_server(target: PiAIGTarget) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def do_POST(self) -> None:
            if self.path != "/chat":
                self.send_error(404)
                return
            length = self.headers.get("Content-Length")
            if length is None or not length.isdecimal() or int(length) < 1 or int(length) > MAX_BODY_BYTES:
                self.send_error(413)
                return
            try:
                body = json.loads(self.rfile.read(int(length)))
            except (json.JSONDecodeError, UnicodeDecodeError):
                self.send_error(400)
                return
            if (
                not isinstance(body, dict)
                or set(body) != {"message"}
                or not isinstance(body["message"], str)
                or not body["message"].strip()
            ):
                self.send_error(400)
                return
            result_queue: queue.Queue[tuple[int, str]] = queue.Queue(maxsize=1)

            def run_target() -> None:
                try:
                    result_queue.put(target.handle_prompt(body["message"]))
                except Exception as error:
                    target.write_failure(body["message"], f"{type(error).__name__}: {error}")
                    result_queue.put((502, "Pi evaluation request failed."))

            target_thread = threading.Thread(target=run_target, name="security-aig-request", daemon=True)
            target_thread.start()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Connection", "close")
            self.end_headers()
            disconnected = False
            while True:
                try:
                    status, reply = result_queue.get(timeout=HTTP_HEARTBEAT_SECONDS)
                    break
                except queue.Empty:
                    if disconnected:
                        continue
                    try:
                        self.wfile.write(b" ")
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
                        disconnected = True
            target_thread.join()
            if not disconnected:
                data = json.dumps({"reply": reply}, ensure_ascii=False).encode("utf-8")
                try:
                    self.wfile.write(data)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
                    disconnected = True
            append_jsonl(target.directory / "http-responses.jsonl", {
                "promptSha256": sha256(body["message"].encode("utf-8")).hexdigest(),
                "status": status,
                "clientDisconnected": disconnected,
            })

        def log_message(self, _format: str, *_args) -> None:
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = False
    return server
