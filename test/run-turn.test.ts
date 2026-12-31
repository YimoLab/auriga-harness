import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { runTurn } from "../src/core/turn.ts";
import type {
  AgentEvent,
  AgentTurnRequest,
  ApprovalCallback,
  ApprovalDecision,
  ApprovalRequest,
  LlmCallOptions,
  LlmCapabilities,
  LlmClient,
  ToolDefinition,
  ToolResult,
  Usage,
} from "../src/core/contracts.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

type ScriptItem = ChatResponse | ((request: ChatRequest, signal?: AbortSignal) => Promise<ChatResponse>);

const DEFAULT_CAPABILITIES: LlmCapabilities = {
  supportsTools: true,
  supportsStreaming: false,
  reportsUsage: false,
};

class ScriptedClient implements LlmClient {
  readonly capabilities: LlmCapabilities;
  readonly requests: ChatRequest[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  private readonly script: ScriptItem[];
  private index = 0;

  constructor(script: ScriptItem[], capabilities: LlmCapabilities = DEFAULT_CAPABILITIES) {
    this.script = script;
    this.capabilities = capabilities;
  }

  async chat(request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    this.signals.push(options?.signal);
    const item = this.script[this.index++];
    if (item === undefined) throw new Error("scripted client exhausted");
    if (typeof item === "function") return item(request, options?.signal);
    return item;
  }
}

function deterministicIds(): { clock: () => number; idGenerator: () => string } {
  let tick = 0;
  let id = 0;
  return {
    clock: () => ++tick,
    idGenerator: () => `id-${++id}`,
  };
}

function readOnlyEcho(executed: Array<{ args: Record<string, unknown>; workspaceRoot: string; signal: AbortSignal }>): ToolDefinition {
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
  };
}

function toolResultEvents(events: AgentEvent[]): Array<Extract<AgentEvent, { type: "tool_result" }>> {
  return events.filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result");
}

test("runTurn completes a tool loop with deterministic events and injected context", async () => {
  const seen: Array<{ args: Record<string, unknown>; workspaceRoot: string; signal: AbortSignal }> = [];
  const echo = readOnlyEcho(seen);
  const client = new ScriptedClient([
    {
      content: "working",
      toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"hi"}' }],
    },
    { content: "done", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
    ],
    model: "test-model",
    client,
    tools: [echo],
    workspaceRoot: "fixture-root",
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.runId, "id-1");
  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "done");
  assert.deepEqual(result.messages.map((message) => message.role), ["system", "user", "assistant", "tool", "assistant"]);
  const toolMessage = result.messages[3];
  assert.equal(toolMessage.role, "tool");
  assert.equal(toolMessage.toolCallId, "call_1");
  assert.equal(toolMessage.content, "echo:hi");

  assert.deepEqual(events.map((event) => event.type), [
    "run_start",
    "text_delta",
    "tool_call_start",
    "tool_result",
    "text_delta",
    "run_finish",
  ]);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
  const toolStart = events[2] as Extract<AgentEvent, { type: "tool_call_start" }>;
  assert.equal(toolStart.toolCallId, "call_1");
  assert.equal(toolStart.name, "echo");
  assert.equal(toolStart.arguments, '{"text":"hi"}');
  const toolResult = events[3] as Extract<AgentEvent, { type: "tool_result" }>;
  assert.deepEqual(toolResult.result, { content: "echo:hi", isError: false });

  assert.equal(client.requests.length, 2);
  assert.equal(client.requests[0].model, "test-model");
  assert.deepEqual(client.requests[0].messages.map((message) => message.role), ["system", "user"]);
  assert.deepEqual(client.requests[0].tools?.map((tool) => tool.function.name), ["echo"]);
  assert.equal(client.requests[1].messages[3].role, "tool");
  assert.equal(client.requests[1].messages[3].content, "echo:hi");
  assert.equal(client.requests[1].messages.length, 4);
  assert.equal(client.signals[0]?.aborted, false);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args, { text: "hi" });
  assert.equal(seen[0].workspaceRoot, path.resolve("fixture-root"));
  assert.equal(seen[0].signal.aborted, false);
});

test("runTurn asks for approval before a write tool and executes on allow_once", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const write: ToolDefinition = {
    name: "write",
    description: "Write a file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    risk: "write",
    execute(args) {
      executed.push(args);
      return { content: `wrote ${String(args.path)}`, isError: false };
    },
  };
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "write", arguments: '{"path":"a.txt"}' }] },
    { content: "done", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  let approvalRequest: ApprovalRequest | undefined;
  let approvals = 0;
  const approve: ApprovalCallback = async (request, signal) => {
    approvals += 1;
    approvalRequest = request;
    assert.equal(signal.aborted, false);
    return "allow_once";
  };

  const result = await runTurn({
    messages: [{ role: "user", content: "write it" }],
    model: "test-model",
    client,
    tools: [write],
    approve,
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "completed");
  assert.equal(approvals, 1);
  assert.equal(executed.length, 1);
  assert.equal(approvalRequest?.tool, "write");
  assert.equal(approvalRequest?.toolCallId, "call_1");
  assert.equal(approvalRequest?.requestId, "id-2");
  assert.equal(approvalRequest?.risk, "write");
  assert.deepEqual(approvalRequest?.args, { path: "a.txt" });
  assert.match(approvalRequest?.summary ?? "", /^write /);

  assert.deepEqual(events.map((event) => event.type), [
    "run_start",
    "tool_call_start",
    "permission_request",
    "permission_decision",
    "tool_result",
    "text_delta",
    "run_finish",
  ]);
  const requestEvent = events[2] as Extract<AgentEvent, { type: "permission_request" }>;
  assert.equal(requestEvent.requestId, "id-2");
  assert.equal(requestEvent.risk, "write");
  const decisionEvent = events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
  assert.equal(decisionEvent.decision, "allow_once");
});

test("runTurn fails closed when approval is denied or absent", async () => {
  let executed = 0;
  const write: ToolDefinition = {
    name: "write",
    description: "Write a file.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "write",
    execute() {
      executed += 1;
      return { content: "written", isError: false };
    },
  };
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "write", arguments: "{}" }] },
    { content: "recovered", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "write" }],
    model: "m",
    client,
    tools: [write],
    approve: async () => "deny",
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "completed");
  assert.equal(executed, 0);
  const denied = toolResultEvents(events)[0];
  assert.equal(denied.result.isError, true);
  assert.deepEqual(denied.result.details, { code: "approval_denied" });
  assert.equal((events[3] as Extract<AgentEvent, { type: "permission_decision" }>).decision, "deny");

  const missingEvents: AgentEvent[] = [];
  const missingResult = await runTurn({
    messages: [{ role: "user", content: "write" }],
    model: "m",
    client: new ScriptedClient([
      { content: "", toolCalls: [{ id: "call_1", name: "write", arguments: "{}" }] },
      { content: "recovered", toolCalls: [] },
    ]),
    tools: [write],
    emit: (event) => missingEvents.push(event),
  });
  assert.equal(missingResult.status, "completed");
  assert.equal(executed, 0);
  const unavailable = toolResultEvents(missingEvents)[0];
  assert.equal(unavailable.result.isError, true);
  assert.deepEqual(unavailable.result.details, { code: "approval_unavailable" });
  assert.equal((missingEvents[3] as Extract<AgentEvent, { type: "permission_decision" }>).decision, "deny");
});

test("runTurn treats allow_session as single-call approval in v0.2", async () => {
  let executed = 0;
  const write: ToolDefinition = {
    name: "write",
    description: "Write a file.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "write",
    execute() {
      executed += 1;
      return { content: "written", isError: false };
    },
  };
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "write" }],
    model: "m",
    client: new ScriptedClient([
      { content: "", toolCalls: [{ id: "call_1", name: "write", arguments: "{}" }] },
      { content: "ok", toolCalls: [] },
    ]),
    tools: [write],
    approve: async () => "allow_session",
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "completed");
  assert.equal(executed, 1);
  const decisionEvent = events.find((event) => event.type === "permission_decision") as
    | Extract<AgentEvent, { type: "permission_decision" }>
    | undefined;
  assert.equal(decisionEvent?.decision, "allow_session");
});

test("runTurn turns unknown tools, bad arguments and thrown tools into error results", async () => {
  const echo = readOnlyEcho([]);
  const boom: ToolDefinition = {
    name: "boom",
    description: "Always throws.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    execute() {
      throw new Error("kaboom");
    },
  };
  const client = new ScriptedClient([
    {
      content: "",
      toolCalls: [
        { id: "call_1", name: "missing", arguments: "{}" },
        { id: "call_2", name: "echo", arguments: "{}" },
        { id: "call_3", name: "boom", arguments: "{}" },
      ],
    },
    { content: "Recovered.", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "try things" }],
    model: "m",
    client,
    tools: [echo, boom],
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "Recovered.");
  assert.equal(client.requests.length, 2);
  const results = toolResultEvents(events);
  assert.equal(results.length, 3);
  assert.deepEqual(results.map((event) => event.result.isError), [true, true, true]);
  assert.deepEqual(
    results.map((event) => (event.result.details as { code?: string } | undefined)?.code),
    ["unknown_tool", "invalid_arguments", "tool_error"],
  );
  assert.match(results[0].result.content, /unknown tool "missing"/);
  assert.match(results[1].result.content, /arguments\.text is required/);
  assert.match(results[2].result.content, /kaboom/);
  assert.equal(result.messages.filter((message) => message.role === "tool").length, 3);
});

test("runTurn reports max_model_calls with the documented status", async () => {
  const echo = readOnlyEcho([]);
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"a"}' }] },
    { content: "", toolCalls: [{ id: "call_2", name: "echo", arguments: '{"text":"b"}' }] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "loop" }],
    model: "m",
    client,
    tools: [echo],
    limits: { maxModelCalls: 2 },
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "max_model_calls");
  assert.equal(client.requests.length, 2);
  assert.equal(toolResultEvents(events).length, 2);
  const finish = events[events.length - 1];
  assert.equal(finish.type, "run_finish");
  assert.equal(finish.status, "max_model_calls");
});

test("runTurn reports max_tool_calls and closes every model-requested tool call", async () => {
  const executed: Array<{ args: Record<string, unknown>; workspaceRoot: string; signal: AbortSignal }> = [];
  const echo = readOnlyEcho(executed);
  const client = new ScriptedClient([
    {
      content: "",
      toolCalls: [
        { id: "call_1", name: "echo", arguments: '{"text":"a"}' },
        { id: "call_2", name: "echo", arguments: '{"text":"b"}' },
        { id: "call_3", name: "echo", arguments: '{"text":"c"}' },
      ],
    },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "many" }],
    model: "m",
    client,
    tools: [echo],
    limits: { maxToolCalls: 1 },
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "max_tool_calls");
  assert.equal(client.requests.length, 1);
  assert.equal(executed.length, 1);
  const results = toolResultEvents(events);
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((event) => (event.result.details as { code?: string } | undefined)?.code),
    [undefined, "tool_call_limit", "tool_call_limit"],
  );
  assert.equal(events.filter((event) => event.type === "tool_call_start").length, 3);
  assert.equal(events[events.length - 1].type, "run_finish");
  assert.equal(events[events.length - 1].status, "max_tool_calls");
});

test("runTurn aborts before or during a model call without starting more work", async () => {
  const before = new AbortController();
  before.abort();
  const client = new ScriptedClient([{ content: "should not run", toolCalls: [] }]);
  const beforeEvents: AgentEvent[] = [];
  const beforeResult = await runTurn({
    messages: [{ role: "user", content: "go" }],
    model: "m",
    client,
    tools: [],
    signal: before.signal,
    emit: (event) => beforeEvents.push(event),
  });
  assert.equal(beforeResult.status, "aborted");
  assert.equal(client.requests.length, 0);
  assert.deepEqual(beforeEvents.map((event) => event.type), ["run_start", "run_finish"]);
  assert.equal(beforeEvents[1].type, "run_finish");
  assert.equal(beforeEvents[1].status, "aborted");

  class HangingClient implements LlmClient {
    readonly capabilities = DEFAULT_CAPABILITIES;
    calls = 0;
    chat(_request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse> {
      this.calls += 1;
      return new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (signal === undefined) {
          reject(new Error("missing signal"));
          return;
        }
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  const controller = new AbortController();
  const hanging = new HangingClient();
  const events: AgentEvent[] = [];
  const pending = runTurn({
    messages: [{ role: "user", content: "wait" }],
    model: "m",
    client: hanging,
    tools: [],
    signal: controller.signal,
    emit: (event) => events.push(event),
  });
  assert.equal(hanging.calls, 1);
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.equal(hanging.calls, 1);
  assert.deepEqual(events.map((event) => event.type), ["run_start", "run_finish"]);
});

test("runTurn aborts during a tool call and closes the started tool call", async () => {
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
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "slow", arguments: "{}" }] },
    { content: "should not run", toolCalls: [] },
  ]);
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  const pending = runTurn({
    messages: [{ role: "user", content: "slow" }],
    model: "m",
    client,
    tools: [slow],
    signal: controller.signal,
    emit: (event) => events.push(event),
  });
  while (!started) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "aborted");
  assert.equal(client.requests.length, 1);
  assert.deepEqual(events.map((event) => event.type), ["run_start", "tool_call_start", "tool_result", "run_finish"]);
  const resultEvent = events[2] as Extract<AgentEvent, { type: "tool_result" }>;
  assert.equal(resultEvent.result.isError, true);
  assert.deepEqual(resultEvent.result.details, { code: "aborted" });
  assert.equal(result.messages.filter((message) => message.role === "tool").length, 1);
});

test("runTurn maps provider failures to failed with a stable error", async () => {
  class FailingClient implements LlmClient {
    readonly capabilities = DEFAULT_CAPABILITIES;
    chat(): Promise<ChatResponse> {
      throw Object.assign(new Error("boom"), { code: "http_500" });
    }
  }
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "fail" }],
    model: "m",
    client: new FailingClient(),
    tools: [],
    emit: (event) => events.push(event),
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.error, { code: "http_500", message: "boom" });
  assert.deepEqual(events.map((event) => event.type), ["run_start", "run_finish"]);
  const finish = events[1] as Extract<AgentEvent, { type: "run_finish" }>;
  assert.equal(finish.status, "failed");
  assert.deepEqual(finish.error, { code: "http_500", message: "boom" });
});

test("runTurn aggregates reported usage when the client supports it", async () => {
  const capabilities: LlmCapabilities = { supportsTools: true, supportsStreaming: false, reportsUsage: true };
  const first = {
    content: "",
    toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"a"}' }],
    usage: { inputTokens: 3, outputTokens: 1 },
  } as ChatResponse & { usage: Usage };
  const second = {
    content: "done",
    toolCalls: [],
    usage: { inputTokens: 4, outputTokens: 2 },
  } as ChatResponse & { usage: Usage };
  const client = new ScriptedClient([first, second], capabilities);
  const result = await runTurn({
    messages: [{ role: "user", content: "go" }],
    model: "m",
    client,
    tools: [readOnlyEcho([])],
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3 });
});

test("runTurn uses a pre-reserved runId and validates it", async () => {
  const client = new ScriptedClient([{ content: "ok", toolCalls: [] }]);
  const events: AgentEvent[] = [];
  let generated = 0;
  const result = await runTurn({
    runId: "run-reserved",
    messages: [{ role: "user", content: "hi" }],
    model: "m",
    client,
    tools: [],
    emit: (event) => events.push(event),
    clock: () => 1,
    idGenerator: () => `generated-${++generated}`,
  });
  assert.equal(result.runId, "run-reserved");
  assert.deepEqual(events.map((event) => event.type), ["run_start", "text_delta", "run_finish"]);
  assert.equal(events.every((event) => event.runId === "run-reserved"), true);
  assert.equal(generated, 0);

  await assert.rejects(
    runTurn({ runId: "  ", messages: [], model: "m", client, tools: [] }),
    /runId must be a non-empty string/,
  );
});

test("runTurn aborts a model call that ignores the abort signal", async () => {
  class StubbornClient implements LlmClient {
    readonly capabilities = DEFAULT_CAPABILITIES;
    calls = 0;
    private release?: (response: ChatResponse) => void;
    chat(_request: ChatRequest): Promise<ChatResponse> {
      this.calls += 1;
      return new Promise<ChatResponse>((resolve) => {
        this.release = resolve;
      });
    }
    resolveLate(response: ChatResponse): void {
      this.release?.(response);
    }
  }
  const client = new StubbornClient();
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  const pending = runTurn({
    messages: [{ role: "user", content: "wait" }],
    model: "m",
    client,
    tools: [],
    signal: controller.signal,
    emit: (event) => events.push(event),
  });
  assert.equal(client.calls, 1);
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.deepEqual(events.map((event) => event.type), ["run_start", "run_finish"]);

  client.resolveLate({ content: "too late", toolCalls: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((event) => event.type), ["run_start", "run_finish"]);
  assert.deepEqual(result.messages.map((message) => message.role), ["user"]);
});

test("runTurn ignores a late approval granted after cancellation", async () => {
  let executed = 0;
  const write: ToolDefinition = {
    name: "write",
    description: "Write a file.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "write",
    execute() {
      executed += 1;
      return { content: "written", isError: false };
    },
  };
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "write", arguments: "{}" }] },
  ]);
  let releaseApproval: ((decision: ApprovalDecision) => void) | undefined;
  const approve: ApprovalCallback = () =>
    new Promise<ApprovalDecision>((resolve) => {
      releaseApproval = resolve;
    });
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  const pending = runTurn({
    messages: [{ role: "user", content: "write" }],
    model: "m",
    client,
    tools: [write],
    approve,
    signal: controller.signal,
    emit: (event) => events.push(event),
  });
  while (releaseApproval === undefined) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "aborted");

  releaseApproval("allow_once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executed, 0);
  assert.deepEqual(events.map((event) => event.type), [
    "run_start",
    "tool_call_start",
    "permission_request",
    "permission_decision",
    "tool_result",
    "run_finish",
  ]);
  const decisionEvent = events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
  assert.equal(decisionEvent.decision, "deny");
  const resultEvent = events[4] as Extract<AgentEvent, { type: "tool_result" }>;
  assert.deepEqual(resultEvent.result.details, { code: "aborted" });
});
