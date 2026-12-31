import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MaxStepsExceededError, runAgent } from "../src/loop.ts";
import { ToolRegistry, builtinTools, readFileTool } from "../src/tools.ts";
import type { AgentEvent } from "../src/loop.ts";
import type { ChatRequest, ChatResponse, LlmClient } from "../src/types.ts";

class ScriptedClient implements LlmClient {
  requests: ChatRequest[] = [];
  private readonly script: ChatResponse[];
  private index = 0;

  constructor(script: ChatResponse[]) {
    this.script = script;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    return this.script[this.index++] ?? { content: "", toolCalls: [] };
  }
}

async function withTempWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "auriga-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("runAgent executes a read_file tool call and returns the final answer", async () => {
  await withTempWorkspace(async (root) => {
    await writeFile(path.join(root, "hello.txt"), "alpha\nbeta\ngamma\n", "utf8");
    const client = new ScriptedClient([
      {
        content: "",
        toolCalls: [{ id: "call_1", name: "read_file", arguments: '{"path":"hello.txt","start_line":2,"end_line":3}' }],
      },
      { content: "The file says beta and gamma.", toolCalls: [] },
    ]);
    const events: AgentEvent[] = [];
    const answer = await runAgent(
      {
        client,
        model: "test-model",
        tools: builtinTools(),
        systemPrompt: "You are a test agent.",
        workspaceRoot: root,
        maxSteps: 5,
        emit: (event) => events.push(event),
      },
      "What does hello.txt say?",
    );

    assert.equal(answer, "The file says beta and gamma.");
    assert.equal(client.requests.length, 2);
    assert.deepEqual(client.requests[0].messages.map((message) => message.role), ["system", "user"]);
    assert.equal(client.requests[0].model, "test-model");
    assert.deepEqual(client.requests[0].tools?.map((tool) => tool.function.name), ["read_file", "list_dir"]);

    const secondMessages = client.requests[1].messages;
    assert.deepEqual(secondMessages.map((message) => message.role), ["system", "user", "assistant", "tool"]);
    const assistant = secondMessages[2];
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.toolCalls[0].name, "read_file");
    const toolMessage = secondMessages[3];
    assert.equal(toolMessage.role, "tool");
    assert.equal(toolMessage.toolCallId, "call_1");
    assert.equal(toolMessage.content, "2\tbeta\n3\tgamma");
    assert.deepEqual(events.map((event) => event.type), ["assistant", "tool_result", "final"]);
  });
});

test("unknown tools and bad arguments become error results the model can recover from", async () => {
  await withTempWorkspace(async (root) => {
    const tools = builtinTools();
    const unknown = await tools.execute("delete_everything", "{}", { workspaceRoot: root });
    assert.match(unknown, /unknown tool "delete_everything"/);
    const badJson = await tools.execute("read_file", "{not json", { workspaceRoot: root });
    assert.match(badJson, /not valid JSON/);
    const badType = await tools.execute("read_file", '{"path":42}', { workspaceRoot: root });
    assert.match(badType, /argument "path" must be a string/);

    const client = new ScriptedClient([
      { content: "", toolCalls: [{ id: "call_bad", name: "no_such_tool", arguments: "{}" }] },
      { content: "Recovered.", toolCalls: [] },
    ]);
    const answer = await runAgent(
      {
        client,
        model: "test-model",
        tools,
        systemPrompt: "test",
        workspaceRoot: root,
        maxSteps: 4,
      },
      "try something",
    );
    assert.equal(answer, "Recovered.");
    const toolMessage = client.requests[1].messages[3];
    assert.equal(toolMessage.role, "tool");
    assert.match(toolMessage.content, /unknown tool/);
  });
});

test("read_file and list_dir refuse to escape the workspace", async () => {
  await withTempWorkspace(async (root) => {
    const tools = new ToolRegistry([readFileTool]);
    const escaped = await tools.execute("read_file", '{"path":"../outside.txt"}', { workspaceRoot: root });
    assert.match(escaped, /escapes the workspace|ENOENT/);
    const absolute = await tools.execute("read_file", JSON.stringify({ path: path.join(root, "..", "outside.txt") }), { workspaceRoot: root });
    assert.match(absolute, /escapes the workspace|ENOENT/);

    const builtin = builtinTools();
    const listing = await builtin.execute("list_dir", "{}", { workspaceRoot: root });
    assert.equal(listing, "(empty directory)");
  });
});

test("runAgent stops with MaxStepsExceededError when the model keeps calling tools", async () => {
  await withTempWorkspace(async (root) => {
    const client = new ScriptedClient([
      { content: "", toolCalls: [{ id: "call_1", name: "list_dir", arguments: "{}" }] },
      { content: "", toolCalls: [{ id: "call_2", name: "list_dir", arguments: "{}" }] },
      { content: "too late", toolCalls: [] },
    ]);
    await assert.rejects(
      runAgent({ client, model: "test-model", tools: builtinTools(), systemPrompt: "test", workspaceRoot: root, maxSteps: 2 }, "loop"),
      MaxStepsExceededError,
    );
    assert.equal(client.requests.length, 2);
  });
});

test("runAgent forwards kernel-capable clients and builtin tools expose the v0.2 contract", async () => {
  await withTempWorkspace(async (root) => {
    assert.equal(readFileTool.risk, "read");
    const signals: Array<AbortSignal | undefined> = [];
    const client: LlmClient & {
      capabilities: { supportsTools: boolean; supportsStreaming: boolean; reportsUsage: boolean };
    } = {
      capabilities: { supportsTools: true, supportsStreaming: false, reportsUsage: true },
      async chat(_request: ChatRequest, options?: { signal?: AbortSignal }) {
        signals.push(options?.signal);
        return { content: "kernel answer", toolCalls: [], usage: { inputTokens: 1, outputTokens: 2 } };
      },
    };
    const answer = await runAgent(
      { client, model: "test-model", tools: builtinTools(), systemPrompt: "test", workspaceRoot: root, maxSteps: 2 },
      "hello",
    );
    assert.equal(answer, "kernel answer");
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, false);

    const registry = new ToolRegistry([readFileTool]);
    assert.equal(await registry.execute("read_file", "{}", { workspaceRoot: root }), 'Error: argument "path" must be a string');
  });
});
