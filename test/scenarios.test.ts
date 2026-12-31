import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentEvent,
  ApprovalRequest,
  LlmCallOptions,
  LlmCapabilities,
  LlmClient,
  ToolDefinition,
  ToolResult,
} from "../src/core/contracts.ts";
import { runTurn } from "../src/core/turn.ts";
import { listDirTool, readFileTool, writeFileTool } from "../src/tools.ts";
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
  private readonly script: ScriptItem[];
  private index = 0;

  constructor(script: ScriptItem[], capabilities: LlmCapabilities = DEFAULT_CAPABILITIES) {
    this.script = script;
    this.capabilities = capabilities;
  }

  async chat(request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const item = this.script[this.index++];
    if (item === undefined) throw new Error("scripted client exhausted");
    if (typeof item === "function") return item(request, options?.signal);
    return item;
  }
}

function deterministicIds(): { clock: () => number; idGenerator: () => string } {
  let tick = 0;
  let id = 0;
  return { clock: () => ++tick, idGenerator: () => `id-${++id}` };
}

function echoTool(executed: string[] = []): ToolDefinition {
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
    execute(args) {
      executed.push(String(args.text));
      return { content: `echo:${String(args.text)}`, isError: false };
    },
  };
}

function toolResultEvents(events: AgentEvent[]): Array<Extract<AgentEvent, { type: "tool_result" }>> {
  return events.filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result");
}

async function withTempWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "auriga-scenarios-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

test("scenario: a single model answer completes without any tool call", async () => {
  const client = new ScriptedClient([{ content: "All done.", toolCalls: [] }]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "say hi" }],
    model: "scenario-model",
    client,
    tools: [],
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.runId, "id-1");
  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "All done.");
  assert.deepEqual(result.messages.map((message) => message.role), ["user", "assistant"]);
  assert.deepEqual(events.map((event) => event.type), ["run_start", "text_delta", "run_finish"]);
  assert.equal(client.requests.length, 1);
  assert.equal(client.requests[0].tools, undefined);
});

test("scenario: a multi-step tool loop feeds list_dir and read_file results back to the model", async () => {
  await withTempWorkspace(async (root) => {
    await writeFile(path.join(root, "note.txt"), "line one\nline two\n", "utf8");
    const client = new ScriptedClient([
      { content: "", toolCalls: [{ id: "call_1", name: "list_dir", arguments: "{}" }] },
      { content: "reading", toolCalls: [{ id: "call_2", name: "read_file", arguments: '{"path":"note.txt"}' }] },
      { content: "two lines", toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const result = await runTurn({
      messages: [{ role: "user", content: "inspect the workspace" }],
      model: "scenario-model",
      client,
      tools: [listDirTool, readFileTool],
      workspaceRoot: root,
      emit: (event) => events.push(event),
      ...deterministicIds(),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "two lines");
    assert.equal(client.requests.length, 3);
    assert.deepEqual(result.messages.map((message) => message.role), [
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    const toolMessages = result.messages.filter((message) => message.role === "tool");
    assert.deepEqual(toolMessages.map((message) => message.toolCallId), ["call_1", "call_2"]);
    assert.deepEqual(toolMessages.map((message) => message.content), ["note.txt", "1\tline one\n2\tline two"]);

    assert.deepEqual(events.map((event) => event.type), [
      "run_start",
      "tool_call_start",
      "tool_result",
      "text_delta",
      "tool_call_start",
      "tool_result",
      "text_delta",
      "run_finish",
    ]);
    const results = toolResultEvents(events);
    assert.deepEqual(results.map((event) => event.toolCallId), ["call_1", "call_2"]);
    assert.deepEqual(results.map((event) => event.result.isError), [false, false]);

    const thirdRequest = client.requests[2];
    assert.equal(thirdRequest.messages.length, 5);
    const lastMessage = thirdRequest.messages[4];
    assert.equal(lastMessage.role, "tool");
    assert.equal(lastMessage.toolCallId, "call_2");
    assert.match(lastMessage.content, /line one/);
  });
});

test("scenario: an unknown tool becomes a recoverable error result", async () => {
  const executed: string[] = [];
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "missing", arguments: "{}" }] },
    { content: "Recovered with a known tool.", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "call a missing tool" }],
    model: "scenario-model",
    client,
    tools: [echoTool(executed)],
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "Recovered with a known tool.");
  assert.equal(executed.length, 0);
  const [toolResult] = toolResultEvents(events);
  assert.equal(toolResult.result.isError, true);
  assert.deepEqual(toolResult.result.details, { code: "unknown_tool" });
  assert.equal(toolResult.result.content, 'Error: unknown tool "missing". Available tools: echo.');
  const assistantMessages = result.messages.filter((message) => message.role === "assistant");
  assert.equal(assistantMessages.length, 2);
});

test("scenario: bad arguments become a recoverable error result before approval or execution", async () => {
  const executed: string[] = [];
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "echo", arguments: "{}" }] },
    { content: "Retrying with valid arguments.", toolCalls: [{ id: "call_2", name: "echo", arguments: '{"text":"ok"}' }] },
    { content: "Done.", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "call with bad arguments" }],
    model: "scenario-model",
    client,
    tools: [echoTool(executed)],
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "Done.");
  assert.deepEqual(executed, ["ok"]);
  const results = toolResultEvents(events);
  assert.equal(results.length, 2);
  assert.equal(results[0].result.isError, true);
  assert.match(results[0].result.content, /arguments\.text is required/);
  assert.deepEqual(results[0].result.details, { code: "invalid_arguments" });
  assert.equal(results[1].result.isError, false);
  assert.deepEqual(results[1].result, { content: "echo:ok", isError: false });
});

test("scenario: approval denial blocks write_file and returns a recoverable error result", async () => {
  await withTempWorkspace(async (root) => {
    const requests: ApprovalRequest[] = [];
    const client = new ScriptedClient([
      {
        content: "",
        toolCalls: [{ id: "call_w", name: "write_file", arguments: '{"path":"denied.txt","content":"nope"}' }],
      },
      { content: "Understood; I will not write the file.", toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const result = await runTurn({
      messages: [{ role: "user", content: "write denied.txt" }],
      model: "scenario-model",
      client,
      tools: [writeFileTool],
      workspaceRoot: root,
      approve: async (request) => {
        requests.push(request);
        return "deny";
      },
      emit: (event) => events.push(event),
      ...deterministicIds(),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "Understood; I will not write the file.");
    assert.equal(await fileExists(path.join(root, "denied.txt")), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tool, "write_file");
    assert.equal(requests[0].risk, "write");
    const [toolResult] = toolResultEvents(events);
    assert.equal(toolResult.result.isError, true);
    assert.deepEqual(toolResult.result.details, { code: "approval_denied" });
    const decision = events.find((event) => event.type === "permission_decision") as
      | Extract<AgentEvent, { type: "permission_decision" }>
      | undefined;
    assert.equal(decision?.decision, "deny");
    assert.deepEqual(events.map((event) => event.type), [
      "run_start",
      "tool_call_start",
      "permission_request",
      "permission_decision",
      "tool_result",
      "text_delta",
      "run_finish",
    ]);
  });
});

test("scenario: approval allow_once lets write_file write inside the workspace", async () => {
  await withTempWorkspace(async (root) => {
    const requests: ApprovalRequest[] = [];
    const client = new ScriptedClient([
      {
        content: "",
        toolCalls: [{ id: "call_w", name: "write_file", arguments: '{"path":"allowed.txt","content":"approved"}' }],
      },
      { content: "Wrote allowed.txt.", toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const result = await runTurn({
      messages: [{ role: "user", content: "write allowed.txt" }],
      model: "scenario-model",
      client,
      tools: [writeFileTool],
      workspaceRoot: root,
      approve: async (request) => {
        requests.push(request);
        return "allow_once";
      },
      emit: (event) => events.push(event),
      ...deterministicIds(),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "Wrote allowed.txt.");
    assert.equal(await readFile(path.join(root, "allowed.txt"), "utf8"), "approved");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].args, { path: "allowed.txt", content: "approved" });
    assert.equal(requests[0].summary, 'write_file {"path":"allowed.txt","content":"approved"}');
    const [toolResult] = toolResultEvents(events);
    assert.deepEqual(toolResult.result, {
      content: "wrote 8 byte(s) to allowed.txt",
      isError: false,
      details: { path: "allowed.txt", bytes: 8 },
    });
    const decision = events.find((event) => event.type === "permission_decision") as
      | Extract<AgentEvent, { type: "permission_decision" }>
      | undefined;
    assert.equal(decision?.decision, "allow_once");
    assert.deepEqual(events.map((event) => event.type), [
      "run_start",
      "tool_call_start",
      "permission_request",
      "permission_decision",
      "tool_result",
      "text_delta",
      "run_finish",
    ]);
  });
});

test("scenario: aborting during a tool call stops the run and closes the tool pair", async () => {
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
    model: "scenario-model",
    client,
    tools: [slow],
    signal: controller.signal,
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });
  while (!started) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "aborted");
  assert.equal(client.requests.length, 1);
  assert.deepEqual(events.map((event) => event.type), ["run_start", "tool_call_start", "tool_result", "run_finish"]);
  const [toolResult] = toolResultEvents(events);
  assert.equal(toolResult.result.isError, true);
  assert.deepEqual(toolResult.result.details, { code: "aborted" });
  const finish = events[events.length - 1] as Extract<AgentEvent, { type: "run_finish" }>;
  assert.equal(finish.status, "aborted");
  assert.equal(result.messages.filter((message) => message.role === "tool").length, 1);
});

test("scenario: exhausting the model call budget ends with max_model_calls", async () => {
  const executed: string[] = [];
  const client = new ScriptedClient([
    { content: "", toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"a"}' }] },
    { content: "", toolCalls: [{ id: "call_2", name: "echo", arguments: '{"text":"b"}' }] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "loop until the model budget is gone" }],
    model: "scenario-model",
    client,
    tools: [echoTool(executed)],
    limits: { maxModelCalls: 2 },
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "max_model_calls");
  assert.equal(client.requests.length, 2);
  assert.deepEqual(executed, ["a", "b"]);
  assert.equal(toolResultEvents(events).length, 2);
  const finish = events[events.length - 1] as Extract<AgentEvent, { type: "run_finish" }>;
  assert.equal(finish.type, "run_finish");
  assert.equal(finish.status, "max_model_calls");
});

test("scenario: exhausting the tool call budget closes every requested tool call", async () => {
  const executed: string[] = [];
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
    messages: [{ role: "user", content: "many calls" }],
    model: "scenario-model",
    client,
    tools: [echoTool(executed)],
    limits: { maxToolCalls: 1 },
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "max_tool_calls");
  assert.equal(client.requests.length, 1);
  assert.deepEqual(executed, ["a"]);
  const results = toolResultEvents(events);
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((event) => (event.result.details as { code?: string } | undefined)?.code),
    [undefined, "tool_call_limit", "tool_call_limit"],
  );
  assert.equal(events.filter((event) => event.type === "tool_call_start").length, 3);
  assert.equal(result.messages.filter((message) => message.role === "tool").length, 3);
  const finish = events[events.length - 1] as Extract<AgentEvent, { type: "run_finish" }>;
  assert.equal(finish.type, "run_finish");
  assert.equal(finish.status, "max_tool_calls");
});

test("scenario: a thrown tool error becomes a structured tool_error result and the model recovers", async () => {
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
    { content: "", toolCalls: [{ id: "call_1", name: "boom", arguments: "{}" }] },
    { content: "Recovered after tool failure.", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "boom" }],
    model: "scenario-model",
    client,
    tools: [boom],
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "Recovered after tool failure.");
  const [toolResult] = toolResultEvents(events);
  assert.equal(toolResult.result.isError, true);
  assert.equal(toolResult.result.content, 'Error: tool "boom" failed: kaboom');
  assert.deepEqual(toolResult.result.details, { code: "tool_error" });
});

test("scenario: multiple tool calls in one model reply run sequentially in model order", async () => {
  const executed: string[] = [];
  const client = new ScriptedClient([
    {
      content: "",
      toolCalls: [
        { id: "call_1", name: "echo", arguments: '{"text":"one"}' },
        { id: "call_2", name: "missing", arguments: "{}" },
        { id: "call_3", name: "echo", arguments: '{"text":"three"}' },
      ],
    },
    { content: "All done.", toolCalls: [] },
  ]);
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "call several tools" }],
    model: "scenario-model",
    client,
    tools: [echoTool(executed)],
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "All done.");
  assert.deepEqual(executed, ["one", "three"]);
  const starts = events.filter(
    (event): event is Extract<AgentEvent, { type: "tool_call_start" }> => event.type === "tool_call_start",
  );
  const results = toolResultEvents(events);
  assert.deepEqual(starts.map((event) => event.toolCallId), ["call_1", "call_2", "call_3"]);
  assert.deepEqual(results.map((event) => event.toolCallId), ["call_1", "call_2", "call_3"]);
  assert.deepEqual(results.map((event) => event.result.isError), [false, true, false]);
  assert.deepEqual(
    results.map((event) => (event.result.details as { code?: string } | undefined)?.code),
    [undefined, "unknown_tool", undefined],
  );
  assert.deepEqual(events.map((event) => event.type), [
    "run_start",
    "tool_call_start",
    "tool_result",
    "tool_call_start",
    "tool_result",
    "tool_call_start",
    "tool_result",
    "text_delta",
    "run_finish",
  ]);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.toolCallId), ["call_1", "call_2", "call_3"]);
});
