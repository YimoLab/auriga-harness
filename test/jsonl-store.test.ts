import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  LlmCallOptions,
  LlmCapabilities,
  LlmClient,
  ToolDefinition,
  Usage,
} from "../src/core/contracts.ts";
import { JsonlSessionStore } from "../src/session/jsonl-store.ts";
import { AgentSession } from "../src/session/session.ts";
import { SESSION_SCHEMA_VERSION, SessionStoreError } from "../src/session/store.ts";
import type { StoredSession } from "../src/session/store.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

const DEFAULT_CAPABILITIES: LlmCapabilities = {
  supportsTools: true,
  supportsStreaming: false,
  reportsUsage: false,
};

class ScriptedClient implements LlmClient {
  readonly capabilities: LlmCapabilities;
  readonly requests: ChatRequest[] = [];
  private readonly script: ChatResponse[];
  private index = 0;

  constructor(script: ChatResponse[], capabilities: LlmCapabilities = DEFAULT_CAPABILITIES) {
    this.script = script;
    this.capabilities = capabilities;
  }

  async chat(request: ChatRequest, _options?: LlmCallOptions): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const item = this.script[this.index++];
    if (item === undefined) throw new Error("scripted client exhausted");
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

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "auriga-jsonl-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function snapshot(overrides: Partial<StoredSession> = {}): StoredSession {
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId: "s-1",
    createdAt: 1,
    updatedAt: 2,
    systemPrompt: "sys",
    model: "m",
    messages: [],
    ...overrides,
  };
}

async function readRecords(file: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(file, "utf8");
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writeTool(): ToolDefinition {
  return {
    name: "write_file",
    description: "Write a file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    risk: "write",
    execute(args) {
      return { content: `wrote ${String(args.path)}`, isError: false };
    },
  };
}

test("JsonlSessionStore writes a header and appends message records without rewriting", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const client = new ScriptedClient([
      { content: "first answer", toolCalls: [] },
      { content: "second answer", toolCalls: [] },
    ]);
    const session = AgentSession.create({
      client,
      tools: [],
      model: "test-model",
      systemPrompt: "sys",
      store,
      ...deterministicIds(),
    });
    assert.equal(session.sessionId, "id-1");
    const first = await session.send("first question");
    assert.equal(first.status, "completed");

    const file = path.join(dir, "id-1.jsonl");
    const firstRaw = await readFile(file, "utf8");
    const firstRecords = await readRecords(file);
    assert.equal(firstRecords[0]?.type, "header");
    assert.equal(firstRecords[0]?.schemaVersion, SESSION_SCHEMA_VERSION);
    assert.equal(firstRecords[0]?.sessionId, "id-1");
    assert.equal(firstRecords[0]?.model, "test-model");
    assert.equal(firstRecords[0]?.systemPrompt, "sys");
    assert.deepEqual(firstRecords.slice(1).map((record) => record.type), ["message", "message"]);
    const assistantRecord = firstRecords[2] as { message: { role: string; content: string } };
    assert.equal(assistantRecord.message.role, "assistant");
    assert.equal(assistantRecord.message.content, "first answer");

    const second = await session.send("second question");
    assert.equal(second.status, "completed");
    const secondRaw = await readFile(file, "utf8");
    assert.equal(secondRaw.startsWith(firstRaw), true, "the second save appends to the existing file");
    const secondRecords = await readRecords(file);
    assert.equal(secondRecords.filter((record) => record.type === "header").length, 1);
    assert.equal(secondRecords.filter((record) => record.type === "message").length, 4);

    const reopened = new JsonlSessionStore({ directory: dir });
    const loaded = await reopened.load("id-1");
    assert.ok(loaded);
    assert.equal(loaded.sessionId, "id-1");
    assert.equal(loaded.model, "test-model");
    assert.equal(loaded.systemPrompt, "sys");
    assert.deepEqual(loaded.messages, session.messages);
    assert.equal(loaded.messages[2]?.content, "second question");
    assert.equal(loaded.messages[3]?.content, "second answer");
    assert.equal(reopened.repairFor("id-1"), undefined);
  });
});

test("AgentSession.resume from a fresh JsonlSessionStore carries history into the next request", async () => {
  await withTempDir(async (dir) => {
    const writer = new JsonlSessionStore({ directory: dir });
    const firstClient = new ScriptedClient([{ content: "first answer", toolCalls: [] }]);
    const created = AgentSession.create({
      client: firstClient,
      tools: [],
      model: "test-model",
      systemPrompt: "sys",
      store: writer,
      ...deterministicIds(),
    });
    await created.send("remember my name is Ada");

    const reader = new JsonlSessionStore({ directory: dir });
    const secondClient = new ScriptedClient([{ content: "your name is Ada", toolCalls: [] }]);
    const resumed = await AgentSession.resume(created.sessionId, {
      client: secondClient,
      tools: [],
      store: reader,
      ...deterministicIds(),
    });
    assert.deepEqual(resumed.messages, created.messages);
    assert.equal(resumed.model, "test-model");
    assert.equal(resumed.systemPrompt, "sys");
    assert.equal(resumed.sessionId, created.sessionId);

    const result = await resumed.send("what is my name?");
    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "your name is Ada");
    const request = secondClient.requests[0];
    assert.ok(request);
    assert.deepEqual(request.messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
    assert.equal(request.messages[1]?.content, "remember my name is Ada");
    assert.equal(request.messages[2]?.content, "first answer");
    assert.equal(request.messages[3]?.content, "what is my name?");

    const final = await new JsonlSessionStore({ directory: dir }).load(created.sessionId);
    assert.equal(final?.messages.length, 4);
    assert.equal(final?.messages[3]?.content, "your name is Ada");
  });
});

test("usage records are appended when totals change and restored after reload", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const capabilities: LlmCapabilities = {
      supportsTools: true,
      supportsStreaming: false,
      reportsUsage: true,
    };
    const responses: Array<ChatResponse & { usage?: Usage }> = [
      { content: "one", toolCalls: [], usage: { inputTokens: 3, outputTokens: 1 } },
      { content: "two", toolCalls: [], usage: { inputTokens: 4, outputTokens: 2 } },
    ];
    const client = new ScriptedClient(responses, capabilities);
    const session = AgentSession.create({
      client,
      tools: [],
      model: "m",
      store,
      ...deterministicIds(),
    });
    await session.send("a");
    await session.send("b");
    assert.deepEqual(session.usage, { inputTokens: 7, outputTokens: 3 });

    const loaded = await new JsonlSessionStore({ directory: dir }).load(session.sessionId);
    assert.deepEqual(loaded?.usage, { inputTokens: 7, outputTokens: 3 });
    const records = await readRecords(path.join(dir, `${session.sessionId}.jsonl`));
    assert.deepEqual(
      records.filter((record) => record.type === "usage").map((record) => record.usage),
      [
        { inputTokens: 3, outputTokens: 1 },
        { inputTokens: 7, outputTokens: 3 },
      ],
    );
  });
});

test("permission decisions are persisted as key events and restored with the session", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const client = new ScriptedClient([
      {
        content: "",
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: JSON.stringify({ path: "a.txt", content: "x" }),
          },
        ],
      },
      { content: "done", toolCalls: [] },
    ]);
    const session = AgentSession.create({
      client,
      tools: [writeTool()],
      model: "test-model",
      workspaceRoot: path.resolve("fixture-root"),
      approve: async () => "allow_once",
      store,
      ...deterministicIds(),
    });
    const result = await session.send("write a");
    assert.equal(result.status, "completed");
    assert.equal(session.events.length, 1);
    const event = session.events[0];
    assert.equal(event?.type, "permission_decision");
    if (event?.type === "permission_decision") {
      assert.equal(event.tool, "write_file");
      assert.equal(event.toolCallId, "call_1");
      assert.equal(event.risk, "write");
      assert.equal(event.decision, "allow_once");
      assert.match(event.summary, /^write_file /);
    }

    const records = await readRecords(path.join(dir, `${session.sessionId}.jsonl`));
    const eventRecords = records.filter((record) => record.type === "event");
    assert.equal(eventRecords.length, 1);
    assert.equal((eventRecords[0]?.event as { type?: string } | undefined)?.type, "permission_decision");

    const loaded = await new JsonlSessionStore({ directory: dir }).load(session.sessionId);
    assert.deepEqual(loaded?.events, session.events);

    const resumed = await AgentSession.resume(session.sessionId, {
      client: new ScriptedClient([]),
      tools: [],
      store: new JsonlSessionStore({ directory: dir }),
      ...deterministicIds(),
    });
    assert.deepEqual(resumed.events, session.events);
  });
});

test("JsonlSessionStore round-trips compaction events and usage in order", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const input: StoredSession = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      sessionId: "s-events",
      createdAt: 10,
      updatedAt: 20,
      systemPrompt: "sys",
      model: "m",
      messages: [{ role: "user", content: "hello" }],
      usage: { inputTokens: 5, outputTokens: 2 },
      events: [
        {
          type: "permission_decision",
          ts: 15,
          runId: "r1",
          requestId: "q1",
          toolCallId: "c1",
          tool: "write_file",
          risk: "write",
          summary: "write_file a.txt",
          decision: "allow_once",
        },
        {
          type: "compaction",
          ts: 18,
          layer: 2,
          beforeTokens: 100,
          afterTokens: 20,
          summary: "compacted 4 messages",
        },
      ],
    };
    await store.save(input);
    const records = await readRecords(path.join(dir, "s-events.jsonl"));
    assert.deepEqual(records.map((record) => record.type), ["header", "message", "event", "event", "usage"]);
    const loaded = await new JsonlSessionStore({ directory: dir }).load("s-events");
    assert.deepEqual(loaded, input);
  });
});

test("load drops a partial trailing line, repairs the file and accepts later appends", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const base = snapshot({
      sessionId: "s-tail",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi", toolCalls: [] },
      ],
    });
    await store.save(base);
    const file = path.join(dir, "s-tail.jsonl");
    const complete = await readFile(file, "utf8");
    const partial = '{"type":"message","ts":3,"message":{"role":"user","content":"cut';
    await writeFile(file, complete + partial, "utf8");

    const reopened = new JsonlSessionStore({ directory: dir });
    const loaded = await reopened.load("s-tail");
    assert.deepEqual(loaded, base);
    assert.deepEqual(reopened.repairFor("s-tail"), {
      sessionId: "s-tail",
      droppedBytes: Buffer.byteLength(partial, "utf8"),
    });
    assert.equal(await readFile(file, "utf8"), complete);

    const extended: StoredSession = {
      ...base,
      updatedAt: 4,
      messages: [...base.messages, { role: "user", content: "recovered" }],
    };
    await reopened.save(extended);
    const loadedAgain = await new JsonlSessionStore({ directory: dir }).load("s-tail");
    assert.equal(loadedAgain?.messages.length, 3);
    assert.deepEqual(loadedAgain, extended);
  });
});

test("load drops a corrupt final record line and repairs the file", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const base = snapshot({
      sessionId: "s-corrupt-tail",
      messages: [{ role: "user", content: "hello" }],
    });
    await store.save(base);
    const file = path.join(dir, "s-corrupt-tail.jsonl");
    const complete = await readFile(file, "utf8");
    const corrupt = '{"type":"message","ts":9,"message":{"role":"bogus","content":"x"}}\n';
    await writeFile(file, complete + corrupt, "utf8");

    const reopened = new JsonlSessionStore({ directory: dir });
    const loaded = await reopened.load("s-corrupt-tail");
    assert.deepEqual(loaded, base);
    assert.deepEqual(reopened.repairFor("s-corrupt-tail"), {
      sessionId: "s-corrupt-tail",
      droppedBytes: Buffer.byteLength(corrupt, "utf8"),
    });
    assert.equal(await readFile(file, "utf8"), complete);
  });
});

test("load keeps a valid final record without a trailing newline and terminates it", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const base = snapshot({
      sessionId: "s-unterminated",
      messages: [{ role: "user", content: "hello" }],
    });
    await store.save(base);
    const file = path.join(dir, "s-unterminated.jsonl");
    const complete = await readFile(file, "utf8");
    const extra = JSON.stringify({
      type: "message",
      ts: 3,
      message: { role: "assistant", content: "hi", toolCalls: [] },
    });
    await writeFile(file, complete + extra, "utf8");

    const reopened = new JsonlSessionStore({ directory: dir });
    const loaded = await reopened.load("s-unterminated");
    assert.equal(loaded?.messages.length, 2);
    assert.equal(loaded?.messages[1]?.content, "hi");
    assert.equal(loaded?.updatedAt, 3);
    assert.deepEqual(reopened.repairFor("s-unterminated"), {
      sessionId: "s-unterminated",
      droppedBytes: 0,
    });
    assert.equal(await readFile(file, "utf8"), `${complete}${extra}\n`);
  });
});

test("corruption before the final line is fatal and leaves the file untouched", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const base = snapshot({
      sessionId: "s-mid",
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "two", toolCalls: [] },
      ],
    });
    await store.save(base);
    const file = path.join(dir, "s-mid.jsonl");
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const broken = [lines[0], "not-json", ...lines.slice(1)].join("\n") + "\n";
    await writeFile(file, broken, "utf8");

    const reopened = new JsonlSessionStore({ directory: dir });
    await assert.rejects(
      reopened.load("s-mid"),
      (error: unknown) =>
        error instanceof SessionStoreError && error.message.includes("corrupted at line 2: invalid JSON"),
    );
    assert.equal(await readFile(file, "utf8"), broken);
  });
});

test("header, schemaVersion and sessionId validation reject malformed sessions", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    await writeFile(path.join(dir, "empty.jsonl"), "", "utf8");
    await assert.rejects(store.load("empty"), /is empty/);

    await writeFile(
      path.join(dir, "no-header.jsonl"),
      JSON.stringify({ type: "message", ts: 1, message: { role: "user", content: "x" } }) + "\n",
      "utf8",
    );
    await assert.rejects(store.load("no-header"), /does not start with a valid header record/);

    const header = {
      type: "header",
      schemaVersion: 99,
      sessionId: "future",
      createdAt: 1,
      updatedAt: 1,
      systemPrompt: "",
      model: "m",
    };
    await writeFile(path.join(dir, "future.jsonl"), JSON.stringify(header) + "\n", "utf8");
    await assert.rejects(store.load("future"), /unsupported schemaVersion 99/);

    await writeFile(
      path.join(dir, "s-mismatch.jsonl"),
      JSON.stringify({ ...header, schemaVersion: SESSION_SCHEMA_VERSION, sessionId: "other" }) + "\n",
      "utf8",
    );
    await assert.rejects(store.load("s-mismatch"), /mismatched sessionId/);

    await assert.rejects(store.load("../escape"), /invalid session id/);
    await assert.rejects(store.load("a/b"), /invalid session id/);
    await assert.rejects(store.load(""), /non-empty string/);

    const valid = snapshot({ sessionId: "valid" });
    await assert.rejects(store.save({ ...valid, sessionId: "a/b" }), /invalid session id/);
    await assert.rejects(store.save({ ...valid, schemaVersion: 99 }), /unsupported schemaVersion 99/);
    await assert.rejects(
      store.save({ ...valid, messages: [{ role: "bogus", content: "x" } as never] }),
      /malformed message/,
    );
    await assert.rejects(
      store.save({ ...valid, events: [{ type: "compaction", ts: 1, layer: 3 } as never] }),
      /malformed event/,
    );
    assert.equal(await store.load("missing"), undefined);
  });
});

test("save atomically rewrites the file when history is not a prefix extension", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonlSessionStore({ directory: dir });
    const base = snapshot({
      sessionId: "s-rewrite",
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "two", toolCalls: [] },
      ],
    });
    await store.save(base);
    const file = path.join(dir, "s-rewrite.jsonl");
    assert.equal((await readFile(file, "utf8")).includes('"one"'), true);

    const compacted: StoredSession = {
      ...base,
      updatedAt: 5,
      messages: [{ role: "user", content: "summary" }],
    };
    await store.save(compacted);
    const raw = await readFile(file, "utf8");
    assert.equal(raw.includes('"one"'), false);
    assert.equal(raw.includes('"summary"'), true);
    const records = await readRecords(file);
    assert.deepEqual(records.map((record) => record.type), ["header", "message"]);
    assert.deepEqual(await new JsonlSessionStore({ directory: dir }).load("s-rewrite"), compacted);
    assert.deepEqual(await readdir(dir), ["s-rewrite.jsonl"]);
  });
});

test("a failed JSONL write rejects the turn without changing session memory state", async () => {
  await withTempDir(async (dir) => {
    const blocked = path.join(dir, "blocked");
    await writeFile(blocked, "not a directory", "utf8");
    const store = new JsonlSessionStore({ directory: blocked });
    const client = new ScriptedClient([{ content: "never persisted", toolCalls: [] }]);
    const session = AgentSession.create({
      client,
      tools: [],
      model: "m",
      store,
      ...deterministicIds(),
    });
    await assert.rejects(
      session.send("hello"),
      (error: unknown) =>
        error instanceof SessionStoreError && /failed to (read|write) session file/.test(error.message),
    );
    assert.deepEqual(session.messages, []);
    assert.equal(session.usage, undefined);
    assert.deepEqual(session.events, []);
    assert.equal(session.isRunning, false);
  });
});
