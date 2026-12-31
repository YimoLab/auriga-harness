import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEvent, ApprovalCallback, ToolDefinition, ToolResult } from "../src/core/contracts.ts";
import { RunEventEmitter } from "../src/core/events.ts";
import {
  MAX_SUMMARY_CHARS,
  executeToolCall,
  makeAbortedResult,
  makeErrorResult,
  makeToolLimitResult,
  normaliseToolResult,
  requiresApproval,
  summariseCall,
} from "../src/core/pipeline.ts";

interface Harness {
  readonly events: AgentEvent[];
  readonly emitter: RunEventEmitter;
  readonly idGenerator: () => string;
}

function harness(): Harness {
  const events: AgentEvent[] = [];
  const emitter = new RunEventEmitter({ runId: "run-1", emit: (event) => events.push(event), clock: () => 1 });
  emitter.emit("run_start", { model: "m" });
  emitter.emit("tool_call_start", { toolCallId: "call-1", name: "tool", arguments: "{}" });
  let id = 0;
  return { events, emitter, idGenerator: () => `req-${++id}` };
}

interface ExecutedCall {
  args: Record<string, unknown>;
  workspaceRoot: string;
  signal: AbortSignal;
}

function echoTool(executed: ExecutedCall[], overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "Echo the supplied text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    risk: "read",
    execute(args, ctx) {
      executed.push({ args, workspaceRoot: ctx.workspaceRoot, signal: ctx.signal });
      return { content: `echo:${String(args.text)}`, isError: false };
    },
    ...overrides,
  };
}

test("pipeline rejects malformed JSON and schema violations before approval or execution", async () => {
  const executed: ExecutedCall[] = [];
  let approvals = 0;
  const tool = echoTool(executed, { risk: "write" });
  const approve: ApprovalCallback = async () => {
    approvals += 1;
    return "allow_once";
  };
  const signal = new AbortController().signal;

  const malformed = harness();
  const badJson = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: "{not json" },
    tool,
    workspaceRoot: "/ws",
    signal,
    emitter: malformed.emitter,
    idGenerator: malformed.idGenerator,
    approve,
  });
  assert.equal(badJson.aborted, false);
  assert.equal(badJson.result.isError, true);
  assert.deepEqual(badJson.result.details, { code: "invalid_arguments" });
  assert.match(badJson.result.content, /arguments are not valid JSON/);

  const missing = harness();
  const wrongSchema = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: "{}" },
    tool,
    workspaceRoot: "/ws",
    signal,
    emitter: missing.emitter,
    idGenerator: missing.idGenerator,
    approve,
  });
  assert.equal(wrongSchema.result.isError, true);
  assert.deepEqual(wrongSchema.result.details, { code: "invalid_arguments" });
  assert.match(wrongSchema.result.content, /arguments\.text is required/);

  assert.equal(approvals, 0);
  assert.equal(executed.length, 0);
  assert.equal(malformed.events.some((event) => event.type === "permission_request"), false);
  assert.equal(missing.events.some((event) => event.type === "permission_request"), false);
});

test("pipeline asks approval for write tools and executes once on allow_once", async () => {
  const executed: ExecutedCall[] = [];
  const tool = echoTool(executed, { risk: "write" });
  const h = harness();
  let approvals = 0;
  const approve: ApprovalCallback = async (request, signal) => {
    approvals += 1;
    assert.equal(request.tool, "echo");
    assert.equal(request.toolCallId, "call-1");
    assert.deepEqual(request.args, { text: "hi" });
    assert.equal(request.summary, 'echo {"text":"hi"}');
    assert.equal(signal.aborted, false);
    return "allow_once";
  };
  const outcome = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: '{"text":"hi"}' },
    tool,
    workspaceRoot: "/ws",
    signal: new AbortController().signal,
    emitter: h.emitter,
    idGenerator: h.idGenerator,
    approve,
  });

  assert.equal(outcome.aborted, false);
  assert.deepEqual(outcome.result, { content: "echo:hi", isError: false });
  assert.equal(approvals, 1);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].workspaceRoot, "/ws");
  assert.deepEqual(h.events.map((event) => event.type), [
    "run_start",
    "tool_call_start",
    "permission_request",
    "permission_decision",
  ]);
  const decision = h.events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
  assert.equal(decision.decision, "allow_once");
});

test("pipeline never executes a denied tool or a tool with no approver", async () => {
  const executed: ExecutedCall[] = [];
  const tool = echoTool(executed, { risk: "write" });
  const signal = new AbortController().signal;

  const deniedHarness = harness();
  const denied = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: '{"text":"hi"}' },
    tool,
    workspaceRoot: "/ws",
    signal,
    emitter: deniedHarness.emitter,
    idGenerator: deniedHarness.idGenerator,
    approve: async () => "deny",
  });
  assert.equal(denied.result.isError, true);
  assert.deepEqual(denied.result.details, { code: "approval_denied" });
  assert.equal(
    (deniedHarness.events[3] as Extract<AgentEvent, { type: "permission_decision" }>).decision,
    "deny",
  );

  const missingHarness = harness();
  const unavailable = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: '{"text":"hi"}' },
    tool,
    workspaceRoot: "/ws",
    signal,
    emitter: missingHarness.emitter,
    idGenerator: missingHarness.idGenerator,
  });
  assert.equal(unavailable.result.isError, true);
  assert.deepEqual(unavailable.result.details, { code: "approval_unavailable" });

  assert.equal(executed.length, 0);
});

test("pipeline runs read tools and explicit requiresApproval:false tools without approval", async () => {
  const executed: ExecutedCall[] = [];
  const signal = new AbortController().signal;
  for (const tool of [echoTool(executed), echoTool(executed, { risk: "exec", requiresApproval: false })]) {
    const h = harness();
    const outcome = await executeToolCall({
      call: { id: "call-1", name: "echo", arguments: '{"text":"ok"}' },
      tool,
      workspaceRoot: "/ws",
      signal,
      emitter: h.emitter,
      idGenerator: h.idGenerator,
    });
    assert.equal(outcome.result.isError, false);
    assert.equal(h.events.some((event) => event.type === "permission_request"), false);
  }
  assert.equal(executed.length, 2);
});

test("pipeline turns thrown tools and invalid tool results into structured errors", async () => {
  const signal = new AbortController().signal;

  const boom: ToolDefinition = {
    name: "boom",
    description: "Always throws.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute() {
      throw new Error("kaboom");
    },
  };
  const thrownHarness = harness();
  const thrown = await executeToolCall({
    call: { id: "call-1", name: "boom", arguments: "{}" },
    tool: boom,
    workspaceRoot: "/ws",
    signal,
    emitter: thrownHarness.emitter,
    idGenerator: thrownHarness.idGenerator,
  });
  assert.equal(thrown.result.isError, true);
  assert.deepEqual(thrown.result.details, { code: "tool_error" });
  assert.match(thrown.result.content, /kaboom/);

  const invalid: ToolDefinition = {
    name: "invalid",
    description: "Returns a bad shape.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute() {
      return null as unknown as ToolResult;
    },
  };
  const invalidHarness = harness();
  const invalidOutcome = await executeToolCall({
    call: { id: "call-1", name: "invalid", arguments: "{}" },
    tool: invalid,
    workspaceRoot: "/ws",
    signal,
    emitter: invalidHarness.emitter,
    idGenerator: invalidHarness.idGenerator,
  });
  assert.equal(invalidOutcome.result.isError, true);
  assert.deepEqual(invalidOutcome.result.details, { code: "invalid_tool_result" });
});

test("pipeline normalises legacy string results", async () => {
  const legacy: ToolDefinition = {
    name: "legacy",
    description: "Returns a string.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute() {
      return "plain text" as unknown as ToolResult;
    },
  };
  const h = harness();
  const outcome = await executeToolCall({
    call: { id: "call-1", name: "legacy", arguments: "{}" },
    tool: legacy,
    workspaceRoot: "/ws",
    signal: new AbortController().signal,
    emitter: h.emitter,
    idGenerator: h.idGenerator,
  });
  assert.deepEqual(outcome.result, { content: "plain text", isError: false });
});

test("pipeline respects an abort before the call starts", async () => {
  const executed: ExecutedCall[] = [];
  let approvals = 0;
  const tool = echoTool(executed, { risk: "write" });
  const controller = new AbortController();
  controller.abort();
  const h = harness();
  const outcome = await executeToolCall({
    call: { id: "call-1", name: "echo", arguments: '{"text":"hi"}' },
    tool,
    workspaceRoot: "/ws",
    signal: controller.signal,
    emitter: h.emitter,
    idGenerator: h.idGenerator,
    approve: async () => {
      approvals += 1;
      return "allow_once";
    },
  });
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.result.isError, true);
  assert.deepEqual(outcome.result.details, { code: "aborted" });
  assert.equal(approvals, 0);
  assert.equal(executed.length, 0);
});

test("pipeline reports abort during execution and preserves tool pairing", async () => {
  let started = false;
  const slow: ToolDefinition = {
    name: "slow",
    description: "Waits until aborted.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute(_args, ctx) {
      started = true;
      return new Promise<ToolResult>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error("tool aborted"), { name: "AbortError" }));
        if (ctx.signal.aborted) abort();
        else ctx.signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
  const controller = new AbortController();
  const h = harness();
  const pending = executeToolCall({
    call: { id: "call-1", name: "slow", arguments: "{}" },
    tool: slow,
    workspaceRoot: "/ws",
    signal: controller.signal,
    emitter: h.emitter,
    idGenerator: h.idGenerator,
  });
  while (!started) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.result.isError, true);
  assert.deepEqual(outcome.result.details, { code: "aborted" });
});

test("pipeline helpers build summaries and structured results", () => {
  assert.equal(summariseCall("list_dir", {}), "list_dir");
  assert.equal(summariseCall("echo", { text: "hi" }), 'echo {"text":"hi"}');
  const long = summariseCall("echo", { text: "x".repeat(MAX_SUMMARY_CHARS + 50) });
  assert.equal(long.endsWith("..."), true);
  assert.equal(long.length, "echo ".length + MAX_SUMMARY_CHARS + 3);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(summariseCall("echo", circular), "echo");

  assert.deepEqual(makeErrorResult("bad", "nope"), {
    content: "Error: nope",
    isError: true,
    details: { code: "bad" },
  });
  assert.deepEqual(makeAbortedResult("echo").details, { code: "aborted" });
  assert.deepEqual(makeToolLimitResult("echo").details, { code: "tool_call_limit" });
});

test("pipeline helpers normalise results and decide approval from risk", () => {
  assert.deepEqual(normaliseToolResult("text"), { content: "text", isError: false });
  assert.deepEqual(normaliseToolResult({ content: "x", isError: true, details: { code: "c" } }), {
    content: "x",
    isError: true,
    details: { code: "c" },
  });
  assert.equal(normaliseToolResult({ content: "x" }), undefined);
  assert.equal(normaliseToolResult(null), undefined);

  assert.equal(requiresApproval({ risk: "read" }), false);
  assert.equal(requiresApproval({ risk: "write" }), true);
  assert.equal(requiresApproval({ risk: "exec" }), true);
  assert.equal(requiresApproval({ risk: "read", requiresApproval: true }), true);
  assert.equal(requiresApproval({ risk: "exec", requiresApproval: false }), false);
});

test("pipeline aborts a tool that ignores the abort signal and ignores its late result", async () => {
  let release: ((result: ToolResult) => void) | undefined;
  const stubborn: ToolDefinition = {
    name: "stubborn",
    description: "Never settles until released.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute() {
      return new Promise<ToolResult>((resolve) => {
        release = resolve;
      });
    },
  };
  const controller = new AbortController();
  const h = harness();
  const pending = executeToolCall({
    call: { id: "call-1", name: "stubborn", arguments: "{}" },
    tool: stubborn,
    workspaceRoot: "/ws",
    signal: controller.signal,
    emitter: h.emitter,
    idGenerator: h.idGenerator,
  });
  assert.ok(release !== undefined);
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.aborted, true);
  assert.deepEqual(outcome.result.details, { code: "aborted" });

  release({ content: "late", isError: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.events.filter((event) => event.type === "tool_result").length, 0);
});
