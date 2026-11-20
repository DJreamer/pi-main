"""Exercise dialogue wiring, public grading data and simulator error accounting entirely offline."""

from contextlib import closing
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import httpx

import run
import variant_dialogue as protocol
from dialogue_backend import TaskTools, check_task
from dialogue_trace import MeteredSimulator, PublicDialogue
from report_dialogue import inspect_batch


def task(index=0):
    return run.TaskDefinition.from_yaml(run.DEFAULT_UPSTREAM / "tasks" / protocol.TASKS[index] / "task.yaml")


def answer(text):
    return ("assistant", {"content": [{"type": "text", "text": text}],
                           "usage": {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}})


class DialogueTests(unittest.TestCase):
    def test_eight_pinned_tasks_and_three_tool_configurations(self):
        self.assertEqual(len(set(protocol.TASKS)), 8)
        for index in range(8):
            t = task(index)
            check_task(t)
            self.assertEqual(t.user_agent.max_rounds, 8)
        self.assertEqual(len(protocol.cases("pilot")), 1)
        self.assertEqual(len(protocol.cases("eight")), 8)

    def test_private_persona_and_rubrics_are_absent_from_pi_start(self):
        conf = {"experimentProtocol": protocol.PROTOCOL, "evolutionEngine": "hermes-v2", "retrieval": {},
                "clawCommit": "pinned", "modelId": protocol.MODEL, "maxTurns": 25, "maxOutputTokens": 2048,
                "maxTotalOutputTokens": 16384, "maxInputBytes": 150000, "timeoutSeconds": 900}
        t = task()
        t.user_agent.persona, t.judge_rubric, t.reference_solution = ("SECRET_PERSONA", "SECRET_RUBRIC", "SECRET_ANSWER")
        for group in ("learn", "A", "B", "C"):
            env = run.public_envelope(t, conf, Path("."), Path("."), group, "public only" if group == "B" else None)
            self.assertNotIn("SECRET_", json.dumps(env))
            self.assertEqual(env["dialogueRounds"], 8)
            self.assertEqual("history" in env, group == "B")
        with self.assertRaises(ValueError):
            run.public_envelope(t, {**conf, "experimentProtocol": "single-turn"}, Path("."), Path("."), "A", None)

    def test_only_delivered_current_messages_reach_simulator_and_official_grader(self):
        t = task()
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            seen = []
            def simulate(persona, messages):
                self.assertEqual(persona, t.user_agent.persona)
                seen.append([m.text for m in messages])
                return "还剩十年。" if len(seen) == 1 else None
            d = PublicDialogue(t, directory, simulate)
            events = [answer("内部交付草案"), answer("还剩多少年？")]
            first = d.next_reply({"round": 0, "answer": "还剩多少年？"}, events)
            self.assertEqual(first["text"], "还剩十年。")
            events.append(answer("按十年估算。"))
            self.assertIsNone(d.next_reply({"round": 1, "answer": "按十年估算。"}, events)["text"])
            self.assertEqual(seen[-1], [t.prompt.text, "还剩多少年？", "[user_agent]\n还剩十年。", "按十年估算。"])
            native = {"entries": [{"type":"message","message":{"role":"user","content":s}} for s in seen[-1][::2]]
                      + [{"type":"custom", "customType":"evolution-run"}]}
            d.verify_native(native)
            d.write_trace(native, None)
            _, messages, _, _, end, _ = run.load_trace(directory / "claw-trace.jsonl")
            self.assertEqual([m.message.text for m in messages], seen[-1])
            self.assertEqual((end.user_agent_done, end.user_agent_rounds), (True, 1))
            native["entries"].pop(1)
            with self.assertRaisesRegex(ValueError, "native session"):
                d.verify_native(native)

    def test_round_boundary_never_calls_the_simulator_again_or_invents_done(self):
        with TemporaryDirectory() as temporary:
            t = task()
            t.user_agent.max_rounds = 1
            generator = Mock(return_value="回答")
            d = PublicDialogue(t, Path(temporary), generator)
            events = [answer("问")]
            d.next_reply({"round":0,"answer":"问"}, events)
            with self.assertRaisesRegex(ValueError, "out-of-order"):
                d.next_reply({"round":0,"answer":"问"}, events)
            events.append(answer("答"))
            self.assertIsNone(d.next_reply({"round":1,"answer":"答"}, events)["text"])
            generator.assert_called_once()
            self.assertEqual(d.stop, "round_limit")

    def test_business_parameters_and_results_retained_private_readers_excluded(self):
        with TemporaryDirectory() as temporary:
            d = PublicDialogue(task(1), Path(temporary), Mock(return_value=None))
            event = answer("计算")
            event[1]["content"].extend([
                {"type":"toolCall","name":"Bash","id":"b","arguments":{"command":"echo public"}},
                {"type":"toolCall","name":"evolution_skill_view","id":"s","arguments":{"id":"secret"}},
            ])
            events = [event, ("native_tool_result",{"toolName":"Bash","toolCallId":"b","isError":False,
                       "content":[{"type":"text","text":"public-result"}]}), answer("答")]
            d.next_reply({"round":0,"answer":"答"}, events)
            saved = (d.directory / "public-history.json").read_text(encoding="utf8")
            self.assertIn("echo public", saved)
            self.assertIn("public-result", saved)
            self.assertNotIn("secret", saved)

    def test_simulator_error_cannot_become_done_or_a_paid_retry(self):
        with TemporaryDirectory() as temporary:
            client = Mock()
            client.chat.completions.create.side_effect = TimeoutError("offline")
            directory = Path(temporary)
            s = MeteredSimulator.__new__(MeteredSimulator)
            s.config = {"simulatorMaxOutputTokens":1024,"maxInputBytes":150000}
            s.directory, s.mode, s.calls, s.transport = directory, "A", [], client
            s.ledger = Mock()
            s.ledger.reserve.return_value = True
            from claw_eval.runner.user_agent import UserAgent
            agent = UserAgent.__new__(UserAgent)
            agent.model_id = protocol.MODEL
            agent.client = SimpleNamespace(chat=SimpleNamespace(completions=s))
            with self.assertRaises(run.BudgetStop):
                agent.generate_response("private", [run.Message(role="user", content="public")])
            client.chat.completions.create.assert_called_once()
            s.ledger.finish.assert_not_called()
            self.assertNotIn("private", (directory / "simulator-requests.json").read_text())

    def test_page_fetch_timeout_is_delivered_with_margin_for_the_official_service(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            sent = []
            url = "https://www.google.com/goto?url=offline-example"
            body = {"status_code": 500, "url": url, "error": "Fetch failed: timed out", "content": None}
            def respond(request):
                sent.append(request)
                return httpx.Response(200, json=body)
            client = httpx.Client(transport=httpx.MockTransport(respond), trust_env=False)
            ledger = Mock()
            with patch("claw_eval.runner.dispatcher.httpx.Client", return_value=client), \
                    closing(TaskTools(task(5), directory, "http://127.0.0.1:1", ledger, None)) as tools:
                tool = run.ToolUseBlock(id="fetch", name="web_fetch", input={"url": url})
                block, event = tools.dispatch(tool, "offline")
            self.assertEqual(len(sent), 1)
            # The official fetch waits up to 30 seconds; the caller must allow the error response to arrive.
            self.assertEqual(sent[0].extensions["timeout"]["read"], 45)
            self.assertEqual(json.loads(sent[0].content), {"url": url})
            self.assertEqual((event.response_status, event.response_body), (200, body))
            self.assertEqual(json.loads(block.content[0].text), body)
            saved = [json.loads(line) for line in (directory / "tool-transports.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual(saved[0]["response_body"], body)
            ledger.reserve.assert_not_called()

    def test_local_fetch_transport_failure_still_stops_without_retry(self):
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            sent = []
            def respond(request):
                sent.append(request)
                raise httpx.ConnectError("offline service unavailable", request=request)
            client = httpx.Client(transport=httpx.MockTransport(respond), trust_env=False)
            with patch("claw_eval.runner.dispatcher.httpx.Client", return_value=client), \
                    closing(TaskTools(task(5), directory, "http://127.0.0.1:1", Mock(), None)) as tools:
                tool = run.ToolUseBlock(id="fetch", name="web_fetch", input={"url": "https://example.org"})
                with self.assertRaisesRegex(RuntimeError, "Tool transport failed for web_fetch"):
                    tools.dispatch(tool, "offline")
            self.assertEqual(len(sent), 1)
            saved = [json.loads(line) for line in (directory / "tool-transports.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual(saved[0]["response_status"], 500)
            self.assertEqual(saved[0]["response_body"], {"error": "offline service unavailable"})

    def test_unstarted_batch_keeps_all_24_scores_missing(self):
        with TemporaryDirectory() as temporary:
            data = inspect_batch("eight", {"cases":protocol.cases("eight"),"groups":["A","B","C"]}, Path(temporary))
            self.assertEqual(len(data["rows"]), 24)
            self.assertTrue(all(r["score100"] is None for r in data["rows"]))


if __name__ == "__main__":
    unittest.main()
