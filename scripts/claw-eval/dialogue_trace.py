"""Drive the official simulated user with the conversation actually delivered by Pi."""

import hashlib
import json
import time
from types import SimpleNamespace

import run
from claw_eval.runner.user_agent import UserAgent


class MeteredSimulator:
    """Use the official prompt, transcript formatting and DONE parser with one paid request per turn."""

    def __init__(self, config, ledger, key, directory, mode):
        self.config, self.ledger, self.directory, self.mode = config, ledger, directory, mode
        self.agent = UserAgent(model_id=config["simulatorModel"], api_key=key, base_url="https://api.deepseek.com")
        self.client = self.agent.client
        self.transport = self.client.with_options(max_retries=0, timeout=45)
        self.calls = []
        # The upstream UserAgent accepts a standard OpenAI completions client.
        self.agent.client = SimpleNamespace(chat=SimpleNamespace(completions=self))

    def create(self, **kwargs):
        phase = "learning_simulated_user" if self.mode == "learn" else "evaluation_simulated_user"
        identity = f"{self.directory.name}/simulator-{len(self.calls) + 1}"
        kwargs.update(max_tokens=self.config["simulatorMaxOutputTokens"], extra_body={"thinking": {"type": "disabled"}})
        payload = json.dumps(kwargs, ensure_ascii=False).encode()
        if len(payload) > self.config["maxInputBytes"]:
            raise run.BudgetStop("Simulated-user input exceeds its registered limit.")
        if not self.ledger.reserve(identity, phase, len(payload), kwargs["max_tokens"]):
            raise run.BudgetStop("Campaign cost limit before simulated-user request.")
        call = {"id": identity, "role": "simulated_user", "model": kwargs["model"], "startedAt": time.time(),
                "requestSha256": hashlib.sha256(payload).hexdigest(), "inputBytes": len(payload)}
        self.calls.append(call)
        path = self.directory / "simulator-requests.json"
        run.save(path, self.calls)
        try:
            response = self.transport.chat.completions.create(**kwargs)
            usage = response.usage
            if usage is None:
                raise run.BudgetStop("Missing simulator usage.")
            cached = getattr(usage, "prompt_cache_hit_tokens", None)
            if cached is None:
                cached = getattr(usage.prompt_tokens_details, "cached_tokens", 0) or 0
            counts = {"input": usage.prompt_tokens - cached, "output": usage.completion_tokens,
                      "cacheRead": cached, "cacheWrite": 0}
            self.ledger.finish(identity, counts, True)
            self.ledger.require_settled()
            choice = response.choices[0]
            call.update(usage=counts, reply=choice.message.content, finishReason=choice.finish_reason,
                        responseModel=response.model)
            if choice.finish_reason != "stop" or not (choice.message.content or "").strip():
                raise run.BudgetStop("Simulator returned an incomplete reply; retain it as infrastructure failure.")
            return response
        except Exception as exc:
            # UserAgent catches Exception and retries 30 times. Escape that handler without spending twice.
            call["error"] = type(exc).__name__
            raise run.BudgetStop(f"Simulated-user transport failed ({type(exc).__name__}).") from exc
        finally:
            call["finishedAt"] = time.time()
            run.save(path, self.calls)

    def close(self):
        self.client.close()


class PublicDialogue:
    def __init__(self, task, directory, generate):
        self.task, self.directory, self.generate = task, directory, generate
        self.names = {t.name for t in task.tools}
        self.trace_id = directory.name
        self.events = []
        self.cursor = 0
        self.rounds = 0
        self.stop = None
        self.delivered = 0
        self.message("user", [run.TextBlock(text=task.prompt.text)])

    def message(self, role, blocks, usage=None):
        self.events.append(run.TraceMessage(trace_id=self.trace_id, message=run.Message(role=role, content=blocks),
                                            usage=usage or run.TokenUsage()))

    def collect(self, events, *, delivered_answer=None):
        pending = events[self.cursor:]
        last = next((i for i in range(len(pending) - 1, -1, -1) if pending[i][0] == "assistant"), None)
        if delivered_answer is not None:
            if last is None:
                raise ValueError("Missing native Pi answer for the public turn.")
            parts = pending[last][1]["content"]
            if (any(b["type"] == "toolCall" for b in parts)
                    or "\n".join(b["text"] for b in parts if b["type"] == "text") != delivered_answer):
                raise ValueError("Published reply differs from the actual last Pi answer.")
        for i, (kind, value) in enumerate(pending):
            if kind == "assistant":
                blocks = []
                tools = [b for b in value["content"] if b["type"] == "toolCall" and b["name"] in self.names]
                if tools or (i == last and delivered_answer is not None):
                    for b in value["content"]:
                        if b["type"] == "text":
                            blocks.append(run.TextBlock(text=b["text"]))
                        elif b["type"] == "toolCall" and b["name"] in self.names:
                            blocks.append(run.ToolUseBlock(id=b["id"], name=b["name"], input=b["arguments"]))
                    u = value["usage"]
                    self.message("assistant", blocks, run.TokenUsage(input_tokens=u["input"] + u["cacheRead"] + u["cacheWrite"],
                                                                      output_tokens=u["output"]))
            elif kind == "native_tool_result" and value["toolName"] in self.names:
                self.message("user", [run.ToolResultBlock(tool_use_id=value["toolCallId"], is_error=value["isError"],
                    content=[run.TextBlock(text=b["text"]) for b in value["content"] if b["type"] == "text"])])
            elif kind == "dispatch" and value.tool_name in self.names:
                self.events.append(value)
        self.cursor = len(events)

    def next_reply(self, event, events):
        if event["round"] != self.rounds or self.stop is not None:
            raise ValueError("Duplicated or out-of-order public round.")
        self.collect(events, delivered_answer=event["answer"])
        self.delivered += 1
        self.persist()
        text = None
        if self.rounds == self.task.user_agent.max_rounds:
            self.stop = "round_limit"
        else:
            messages = [e.message for e in self.events if isinstance(e, run.TraceMessage)]
            text = self.generate(self.task.user_agent.persona, messages)
            if text is None:
                self.stop = "simulator_done"
            else:
                self.rounds += 1
                self.message("user", [run.TextBlock(text="[user_agent]\n" + text)])
        self.persist()
        return {"type": "dialogue_reply", "round": event["round"], "text": text}

    def persist(self):
        run.save(self.directory / "dialogue.json", {"deliveredAnswers": self.delivered, "simulatedReplies": self.rounds,
                 "maxReplies": self.task.user_agent.max_rounds, "stop": self.stop})
        run.save(self.directory / "public-history.json", [
            e.message.model_dump(exclude_none=True) for e in self.events if isinstance(e, run.TraceMessage)])

    def verify_native(self, result):
        turns = []
        for entry in result["entries"]:
            if entry["type"] == "message" and entry["message"]["role"] == "user":
                content = entry["message"]["content"]
                turns.append(content if isinstance(content, str) else "\n".join(b["text"] for b in content if b["type"] == "text"))
        expected = [e.message.text for e in self.events if isinstance(e, run.TraceMessage)
                    and e.message.role == "user" and e.message.content[0].type == "text"]
        if self.stop is None or turns != expected or sum(e.get("customType") == "evolution-run" for e in result["entries"]) != 1:
            raise ValueError("The native session does not contain the complete single-source public dialogue.")

    def write_trace(self, result, failure):
        self.persist()
        with run.TraceWriter(self.directory / "claw-trace.jsonl") as writer:
            writer.write_event(run.TraceStart(trace_id=self.trace_id, task_id=self.task.task_id, model="deepseek-flash"))
            for event in self.events:
                writer.write_event(event)
            uses = [r["usage"] for r in (result or {}).get("responses", [])]
            inputs = sum(u["input"] + u["cacheRead"] + u["cacheWrite"] for u in uses)
            outputs = sum(u["output"] for u in uses)
            writer.write_event(run.TraceEnd(trace_id=self.trace_id, total_turns=len(uses), model_input_tokens=inputs,
                model_output_tokens=outputs, input_tokens=inputs, output_tokens=outputs, total_tokens=inputs+outputs,
                wall_time_s=(result or {}).get("durationMs", 0)/1000, failure_modes=[failure] if failure else [],
                user_agent_rounds=self.rounds, user_agent_max_rounds=self.task.user_agent.max_rounds,
                user_agent_done=self.stop == "simulator_done"))
