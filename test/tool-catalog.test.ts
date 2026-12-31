import assert from "node:assert/strict";
import test from "node:test";
import type {
  AgentEvent,
  JsonSchema,
  LlmClient,
  LlmCapabilities,
  ToolDefinition,
} from "../src/core/contracts.ts";
import { runTurn } from "../src/core/turn.ts";
import { ToolCatalog } from "../src/core/tool-catalog.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

function echoTool(executed: string[], name = "echo"): ToolDefinition {
  return {
    name,
    description: "Echo the supplied text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    } as JsonSchema,
    risk: "read",
    execute(args) {
      executed.push(String(args.text));
      return { content: `echo:${String(args.text)}`, isError: false };
    },
  };
}

class HookedClient implements LlmClient {
  readonly capabilities: LlmCapabilities = { supportsTools: true, supportsStreaming: false, reportsUsage: false };
  readonly requests: ChatRequest[] = [];
  private readonly respond: (index: number) => ChatResponse;
  private index = 0;

  constructor(respond: (index: number) => ChatResponse) {
    this.respond = respond;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    return this.respond(this.index++);
  }
}

test("ToolCatalog snapshots definitions, validates duplicates and hands out isolated specs", () => {
  const executed: string[] = [];
  const echo = echoTool(executed);
  const list: ToolDefinition[] = [echo];
  const catalog = new ToolCatalog(list);
  list.push(echoTool(executed, "late"));

  assert.equal(catalog.size, 1);
  assert.deepEqual(catalog.names(), ["echo"]);
  assert.equal(catalog.has("late"), false);
  assert.equal(catalog.get("late"), undefined);
  assert.equal(catalog.get("echo"), echo);

  const definitions = catalog.definitions();
  definitions.pop();
  assert.equal(catalog.definitions().length, 1);

  const specs = catalog.specs();
  assert.deepEqual(specs.map((spec) => spec.function.name), ["echo"]);
  specs[0].function.name = "mutated";
  assert.equal(catalog.specs()[0].function.name, "echo");

  const unknown = catalog.unknownToolResult("missing");
  assert.equal(unknown.isError, true);
  assert.equal(unknown.content, 'Error: unknown tool "missing". Available tools: echo.');
  assert.deepEqual(unknown.details, { code: "unknown_tool" });

  assert.throws(() => new ToolCatalog([echo, echoTool([], "echo")]), /duplicate tool name: echo/);
});

test("runTurn freezes the tool catalog at turn start", async () => {
  const executed: string[] = [];
  const echo = echoTool(executed);
  const tools: ToolDefinition[] = [echo];
  const rogue = echoTool(executed, "rogue");
  const client = new HookedClient((index) => {
    if (index === 0) {
      // Registered after the turn already captured its snapshot.
      tools.push(rogue);
      return { content: "", toolCalls: [{ id: "call_1", name: "rogue", arguments: '{"text":"x"}' }] };
    }
    return { content: "done", toolCalls: [] };
  });
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "go" }],
    model: "m",
    client,
    tools,
    emit: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.finalText, "done");
  assert.equal(executed.length, 0);
  assert.deepEqual(client.requests[0].tools?.map((spec) => spec.function.name), ["echo"]);
  assert.deepEqual(client.requests[1].tools?.map((spec) => spec.function.name), ["echo"]);
  const results = events.filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].result.isError, true);
  assert.match(results[0].result.content, /unknown tool "rogue"\. Available tools: echo\./);
  assert.deepEqual(results[0].result.details, { code: "unknown_tool" });
});

test("runTurn processes multiple tool calls sequentially in model order", async () => {
  const executed: string[] = [];
  const echo = echoTool(executed);
  const client = new HookedClient((index) =>
    index === 0
      ? {
          content: "working",
          toolCalls: [
            { id: "call_1", name: "echo", arguments: '{"text":"one"}' },
            { id: "call_2", name: "missing", arguments: "{}" },
            { id: "call_3", name: "echo", arguments: '{"text":"three"}' },
          ],
        }
      : { content: "done", toolCalls: [] },
  );
  const events: AgentEvent[] = [];
  const result = await runTurn({
    messages: [{ role: "user", content: "go" }],
    model: "m",
    client,
    tools: [echo],
    emit: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(executed, ["one", "three"]);
  assert.deepEqual(events.map((event) => event.type), [
    "run_start",
    "text_delta",
    "tool_call_start",
    "tool_result",
    "tool_call_start",
    "tool_result",
    "tool_call_start",
    "tool_result",
    "text_delta",
    "run_finish",
  ]);
  const starts = events.filter((event): event is Extract<AgentEvent, { type: "tool_call_start" }> => event.type === "tool_call_start");
  const results = events.filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result");
  assert.deepEqual(starts.map((event) => event.toolCallId), ["call_1", "call_2", "call_3"]);
  assert.deepEqual(results.map((event) => event.toolCallId), ["call_1", "call_2", "call_3"]);
  assert.deepEqual(results.map((event) => event.result.isError), [false, true, false]);
  assert.deepEqual(
    results.map((event) => (event.result.details as { code?: string } | undefined)?.code),
    [undefined, "unknown_tool", undefined],
  );
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.toolCallId), ["call_1", "call_2", "call_3"]);
});
