import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
  EXIT_CANCELLED,
  EXIT_CONFIG,
  EXIT_OK,
  EXIT_RUN_FAILED,
  EXIT_USAGE,
  UsageError,
  createApprovalCallback,
  parseArgs,
  renderEvent,
  truncate,
} from "../src/cli.ts";
import type { AgentEvent, ApprovalRequest } from "../src/core/contracts.ts";

function collector(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += String(chunk);
      callback();
    },
  });
  return { stream, text: () => text };
}

function envelope(seq: number): { runId: string; seq: number; ts: number } {
  return { runId: "run-1", seq, ts: 1000 + seq };
}

function approvalRequest(): ApprovalRequest {
  return {
    requestId: "req-1",
    toolCallId: "call-1",
    tool: "write_file",
    args: { path: "a.txt", content: "hi" },
    summary: 'write_file {"path":"a.txt","content":"hi"}',
    risk: "write",
  };
}

test("parseArgs keeps positional tasks, supported flags and the -- separator", () => {
  assert.deepEqual(parseArgs(["hello", "world"]), {
    configPath: "auriga.config.json",
    task: ["hello", "world"],
    help: false,
    version: false,
  });
  assert.deepEqual(parseArgs(["-c", "cfg.json", "-m", "m1", "task"]), {
    configPath: "cfg.json",
    model: "m1",
    task: ["task"],
    help: false,
    version: false,
  });
  assert.deepEqual(parseArgs(["-h", "--version"]), {
    configPath: "auriga.config.json",
    task: [],
    help: true,
    version: true,
  });
  assert.deepEqual(parseArgs(["task", "--", "-x", "--model"]).task, ["task", "-x", "--model"]);
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(() => parseArgs(["-c"]), /-c requires a path/);
  assert.throws(() => parseArgs(["-m"]), /-m requires a model name/);
});

test("exit code constants cover usage, config, run failure, cancel and success", () => {
  assert.deepEqual(
    [EXIT_OK, EXIT_RUN_FAILED, EXIT_USAGE, EXIT_CONFIG, EXIT_CANCELLED],
    [0, 1, 2, 3, 130],
  );
});

test("truncate keeps short text and appends an ellipsis only when over the limit", () => {
  assert.equal(truncate("abc", 3), "abc");
  assert.equal(truncate("abcd", 3), "abc…");
});

test("renderEvent prints tool progress, approval cards, decisions and retries to the stream", () => {
  const c = collector();
  const events: AgentEvent[] = [
    { ...envelope(1), type: "run_start", model: "m" },
    { ...envelope(2), type: "tool_call_start", toolCallId: "call-1", name: "read_file", arguments: '{"path":"README.md"}' },
    { ...envelope(3), type: "tool_result", toolCallId: "call-1", result: { content: "line1\nline2", isError: false } },
    {
      ...envelope(4),
      type: "permission_request",
      requestId: "req-1",
      toolCallId: "call-2",
      tool: "write_file",
      summary: 'write_file {"path":"a.txt"}',
      risk: "write",
    },
    { ...envelope(5), type: "permission_decision", requestId: "req-1", decision: "allow_once" },
    {
      ...envelope(6),
      type: "tool_result",
      toolCallId: "call-2",
      result: { content: "Error: denied", isError: true, details: { code: "approval_denied" } },
    },
    { ...envelope(7), type: "retry", attempt: 2, reason: "http_500" },
    { ...envelope(8), type: "text_delta", text: "hidden" },
    { ...envelope(9), type: "run_finish", status: "completed" },
  ];
  for (const event of events) renderEvent(event, c.stream);
  const text = c.text();

  assert.match(text, /→ read_file \{"path":"README\.md"\}/);
  assert.match(text, /← line1 \(\+1 more line\(s\)\)/);
  assert.match(text, /\[审批\] 工具 write_file（风险：write）需要确认/);
  assert.match(text, /摘要：write_file/);
  assert.match(text, /\[审批\] 已允许本次（allow_once）/);
  assert.match(text, /← \[错误\] Error: denied/);
  assert.match(text, /↻ 重试 #2：http_500/);
  assert.doesNotMatch(text, /hidden/);
});

test("renderEvent labels deny and allow_session decisions", () => {
  const c = collector();
  renderEvent({ ...envelope(1), type: "permission_decision", requestId: "r1", decision: "deny" }, c.stream);
  renderEvent({ ...envelope(2), type: "permission_decision", requestId: "r2", decision: "allow_session" }, c.stream);
  assert.match(c.text(), /已拒绝（deny）/);
  assert.match(c.text(), /已允许（allow_session）/);
});

test("non-TTY approval callback denies with an explicit notice", async () => {
  const output = collector();
  const callback = createApprovalCallback({ isTTY: false, input: new PassThrough(), output: output.stream });
  const decision = await callback(approvalRequest(), new AbortController().signal);
  assert.equal(decision, "deny");
  assert.match(output.text(), /非交互式环境/);
  assert.match(output.text(), /默认拒绝工具 "write_file"/);
});

test("TTY approval callback approves once only on y/yes and denies everything else", async () => {
  for (const [answer, expected] of [
    ["y\n", "allow_once"],
    ["YES\n", "allow_once"],
    ["n\n", "deny"],
    ["\n", "deny"],
    ["maybe\n", "deny"],
  ] as const) {
    const output = collector();
    const input = new PassThrough();
    const callback = createApprovalCallback({ isTTY: true, input, output: output.stream });
    const pending = callback(approvalRequest(), new AbortController().signal);
    input.write(answer);
    assert.equal(await pending, expected, `answer ${JSON.stringify(answer)}`);
    assert.match(output.text(), /允许本次执行？\[y\/N\]/);
  }
});

test("TTY approval callback denies when the signal is already aborted or aborts while waiting", async () => {
  const output = collector();
  const aborted = new AbortController();
  aborted.abort();
  const callback = createApprovalCallback({ isTTY: true, input: new PassThrough(), output: output.stream });
  assert.equal(await callback(approvalRequest(), aborted.signal), "deny");

  const controller = new AbortController();
  const pending = callback(approvalRequest(), controller.signal);
  controller.abort();
  assert.equal(await pending, "deny");
});
