"""A missing dispatch is valid only with Pi's exact native truncation rejection."""

import unittest

from audit import verify_tool_execution


class ToolExecutionAudit(unittest.TestCase):
    def setUp(self):
        self.call = {"type": "toolCall", "id": "write-1", "name": "Write", "arguments": {}}
        self.reason = 'Tool call "Write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.'
        self.native = {
            "responses": [{"stopReason": "length", "content": [self.call]}],
            "entries": [{"type": "message", "message": {
                "role": "toolResult", "toolCallId": "write-1", "toolName": "Write",
                "isError": True, "content": [{"type": "text", "text": self.reason}],
            }}],
        }

    def test_native_truncation_rejection_is_accounted_without_fictitious_dispatch(self):
        rejected = verify_tool_execution(self.native, [])
        self.assertEqual(rejected, [{"id": "write-1", "name": "Write", "reason": self.reason}])

    def test_unexplained_missing_dispatch_remains_a_failure(self):
        self.native["responses"][0]["stopReason"] = "toolUse"
        with self.assertRaises(AssertionError):
            verify_tool_execution(self.native, [])

    def test_unrelated_native_error_cannot_explain_missing_dispatch(self):
        self.native["entries"][0]["message"]["content"][0]["text"] = "A different failure"
        with self.assertRaises(AssertionError):
            verify_tool_execution(self.native, [])

    def test_executed_arguments_must_match_and_extra_dispatches_are_rejected(self):
        event = {"tool_use_id": "write-1", "tool_name": "Write", "request_body": {}}
        self.assertEqual(verify_tool_execution(self.native, [event]), [])
        with self.assertRaises(AssertionError):
            verify_tool_execution(self.native, [{**event, "request_body": {"changed": True}}])
        with self.assertRaises(AssertionError):
            verify_tool_execution(self.native, [event, {**event, "tool_use_id": "extra"}])


if __name__ == "__main__":
    unittest.main()
