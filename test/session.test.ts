import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { AgentSession, SessionNotFoundError } from "../src/session/session.ts";
import {
  InMemorySessionStore,
  SESSION_SCHEMA_VERSION,
  SessionStoreError,
} from "../src/session/store.ts";
import type { SessionStore, StoredSession } from "../src/session/store.ts";
import type {
  AgentEvent,
  LlmCallOptions,
  LlmCapabilities,
  LlmClient,
  Usage,
} from "../src/core/contracts.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

const DEFAULT_CAPABILITIES: LlmCapabilities = {
  supportsTools: true,
  supportsStreaming: false,
  reportsUsage: false,
};

type ScriptItem = ChatResponse | ((request: ChatRequest, signal?: AbortSignal) => Promise<ChatResponse>);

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

/** Client whose responses are released manually, for queue and cancel tests. */
class DeferredClient implements LlmClient {
  readonly capabilities: LlmCapabilities = DEFAULT_CAPABILITIES;
  readonly requests: ChatRequest[] = [];
  private readonly resolvers: Array<(response: ChatResponse) => void> = [];
  private readonly waiters: Array<() => void> = [];

  chat(request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    return new Promise<ChatResponse>((resolve, reject) => {
      const pendingResolve: (response: ChatResponse) => void = (response) => resolve(response);
      this.resolvers.push(pendingResolve);
      const signal = options?.signal;
      if (signal !== undefined) {
        const abort = () => {
          const index = this.resolvers.indexOf(pendingResolve);
          if (index !== -1) this.resolvers.splice(index, 1);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
      for (const waiter of this.waiters.splice(0)) waiter();
    });
  }

  async waitForRequests(count: number): Promise<void> {
    while (this.requests.length < count) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  resolveNext(response: ChatResponse): void {
    const resolver = this.resolvers.shift();
    if (resolver === undefined) throw new Error("no pending request");
    resolver(response);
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

test("AgentSession.create applies the system prompt and keeps history without it", async () => {
  const client = new ScriptedClient([
    { content: "hi there", toolCalls: [] },
    { content: "second reply", toolCalls: [] },
  ]);
  const session = AgentSession.create({
    client,
    tools: [],
    model: "test-model",
    systemPrompt: "sys",
    workspaceRoot: path.resolve("fixture-root"),
    ...deterministicIds(),
  });

  assert.equal(session.sessionId, "id-1");
  assert.equal(session.model, "test-model");
  assert.equal(session.systemPrompt, "sys");
  assert.deepEqual(session.messages, []);

  const first = await session.send("hello");
  assert.equal(first.status, "completed");
  assert.equal(first.finalText, "hi there");
  assert.equal(client.requests[0]?.messages.map((message) => message.role).join(","), "system,user");
  assert.equal(client.requests[0]?.messages[0]?.content, "sys");
  assert.deepEqual(session.messages.map((message) => message.role), ["user", "assistant"]);
  assert.equal(session.messages[0]?.content, "hello");

  const second = await session.send("again");
  assert.equal(second.status, "completed");
  assert.equal(
    client.requests[1]?.messages.map((message) => message.role).join(","),
    "system,user,assistant,user",
  );
  assert.equal(client.requests[1]?.messages[3]?.content, "again");
  assert.deepEqual(session.messages.map((message) => message.role), [
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
});

test("AgentSession omits the system message when no prompt is configured", async () => {
  const client = new ScriptedClient([{ content: "ok", toolCalls: [] }]);
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });
  await session.send("hello");
  assert.deepEqual(client.requests[0]?.messages.map((message) => message.role), ["user"]);
  assert.equal(session.systemPrompt, "");
});

test("AgentSession.create validates its inputs", () => {
  const client = new ScriptedClient([]);
  assert.throws(() => AgentSession.create({ client, tools: [], model: "  " }), /non-empty string/);
  assert.throws(
    () => AgentSession.create({ client, tools: [], model: "m", sessionId: " " }),
    /sessionId must be a non-empty string/,
  );
  assert.throws(
    () => AgentSession.create({ client: {} as LlmClient, tools: [], model: "m" }),
    /client must provide chat\(\)/,
  );
  assert.throws(
    () => AgentSession.create({ client, tools: "nope" as never, model: "m" }),
    /tools must be an array/,
  );
});

test("AgentSession.send rejects empty content without touching the queue", async () => {
  const client = new ScriptedClient([]);
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });
  assert.throws(() => session.send(""), /non-empty string/);
  assert.throws(() => session.send("   "), /non-empty string/);
  assert.equal(session.pendingCount, 0);
  assert.equal(session.isRunning, false);
});

test("AgentSession accumulates usage across turns when the client reports it", async () => {
  const capabilities: LlmCapabilities = { supportsTools: true, supportsStreaming: false, reportsUsage: true };
  const first = {
    content: "one",
    toolCalls: [],
    usage: { inputTokens: 3, outputTokens: 1 },
  } as ChatResponse & { usage: Usage };
  const second = {
    content: "two",
    toolCalls: [],
    usage: { inputTokens: 4, outputTokens: 2 },
  } as ChatResponse & { usage: Usage };
  const client = new ScriptedClient([first, second], capabilities);
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });

  const r1 = await session.send("a");
  assert.deepEqual(r1.usage, { inputTokens: 3, outputTokens: 1 });
  assert.deepEqual(session.usage, { inputTokens: 3, outputTokens: 1 });

  await session.send("b");
  assert.deepEqual(session.usage, { inputTokens: 7, outputTokens: 3 });
});

test("AgentSession.save snapshots to the store and resume rehydrates history", async () => {
  const store = new InMemorySessionStore();
  const firstClient = new ScriptedClient([{ content: "first answer", toolCalls: [] }]);
  const clock = () => 100;
  let id = 0;
  const session = AgentSession.create({
    client: firstClient,
    tools: [],
    model: "test-model",
    systemPrompt: "sys",
    store,
    clock,
    idGenerator: () => `id-${++id}`,
  });
  await session.send("remember my name");

  const stored = await store.load(session.sessionId);
  assert.ok(stored !== undefined);
  assert.equal(stored.schemaVersion, SESSION_SCHEMA_VERSION);
  assert.equal(stored.model, "test-model");
  assert.equal(stored.systemPrompt, "sys");
  assert.equal(stored.createdAt, 100);
  assert.equal(stored.updatedAt, 100);
  assert.deepEqual(stored.messages.map((message) => message.role), ["user", "assistant"]);

  const secondClient = new ScriptedClient([{ content: "your name is Ada", toolCalls: [] }]);
  const resumed = await AgentSession.resume(session.sessionId, {
    client: secondClient,
    tools: [],
    store,
    clock,
    idGenerator: () => `resume-${++id}`,
  });
  assert.equal(resumed.sessionId, session.sessionId);
  assert.equal(resumed.model, "test-model");
  assert.equal(resumed.systemPrompt, "sys");
  assert.deepEqual(resumed.messages, session.messages);

  const reply = await resumed.send("what is my name?");
  assert.equal(reply.finalText, "your name is Ada");
  assert.equal(
    secondClient.requests[0]?.messages.map((message) => message.role).join(","),
    "system,user,assistant,user",
  );
  assert.equal(secondClient.requests[0]?.messages[1]?.content, "remember my name");
  assert.equal(secondClient.requests[0]?.messages[3]?.content, "what is my name?");
});

test("AgentSession.resume reports missing, incompatible and malformed sessions", async () => {
  const client = new ScriptedClient([]);
  const empty = new InMemorySessionStore();
  await assert.rejects(
    AgentSession.resume("missing", { client, tools: [], store: empty }),
    (error: unknown) => error instanceof SessionNotFoundError && /missing/.test(error.message),
  );
  await assert.rejects(
    AgentSession.resume("", { client, tools: [], store: empty }),
    /non-empty string/,
  );

  const sessionId = "s-1";
  const base: StoredSession = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId,
    createdAt: 1,
    updatedAt: 2,
    systemPrompt: "",
    model: "m",
    messages: [],
  };
  const badVersion = new InMemorySessionStore();
  await badVersion.save({ ...base, schemaVersion: 99 });
  await assert.rejects(
    AgentSession.resume(sessionId, { client, tools: [], store: badVersion }),
    (error: unknown) => error instanceof SessionStoreError && /unsupported schemaVersion 99/.test(error.message),
  );

  const mismatched: SessionStore = {
    async load(id) {
      return id === sessionId ? { ...base, sessionId: "other" } : undefined;
    },
    async save() {},
  };
  await assert.rejects(
    AgentSession.resume(sessionId, { client, tools: [], store: mismatched }),
    (error: unknown) => error instanceof SessionStoreError && /mismatched sessionId/.test(error.message),
  );

  const malformed = new InMemorySessionStore();
  await malformed.save({
    ...base,
    messages: [{ role: "bogus", content: "x" }] as unknown as StoredSession["messages"],
  });
  await assert.rejects(
    AgentSession.resume(sessionId, { client, tools: [], store: malformed }),
    (error: unknown) => error instanceof SessionStoreError && /malformed message/.test(error.message),
  );

  const missingModel = new InMemorySessionStore();
  await missingModel.save({ ...base, model: " " });
  await assert.rejects(
    AgentSession.resume(sessionId, { client, tools: [], store: missingModel }),
    (error: unknown) => error instanceof SessionStoreError && /has no model/.test(error.message),
  );
});

test("AgentSession serializes concurrent sends and queues them in submission order", async () => {
  const client = new DeferredClient();
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });

  const first = session.send("one");
  await client.waitForRequests(1);
  assert.equal(session.isRunning, true);
  assert.equal(session.pendingCount, 0);

  const second = session.send("two");
  assert.equal(session.pendingCount, 1);
  assert.equal(client.requests.length, 1);

  client.resolveNext({ content: "answer one", toolCalls: [] });
  const firstResult = await first;
  assert.equal(firstResult.finalText, "answer one");
  assert.equal(session.pendingCount, 0);

  await client.waitForRequests(2);
  assert.equal(
    client.requests[1]?.messages.map((message) => message.role).join(","),
    "user,assistant,user",
  );
  assert.equal(client.requests[1]?.messages[2]?.content, "two");
  client.resolveNext({ content: "answer two", toolCalls: [] });
  const secondResult = await second;
  assert.equal(secondResult.finalText, "answer two");
  assert.equal(session.isRunning, false);
  assert.deepEqual(session.messages.map((message) => message.role), [
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
});

test("AgentSession.cancel aborts the active run and queued messages still run", async () => {
  const client = new DeferredClient();
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });

  const first = session.send("one");
  await client.waitForRequests(1);
  const second = session.send("two");
  session.cancel();

  const firstResult = await first;
  assert.equal(firstResult.status, "aborted");

  await client.waitForRequests(2);
  assert.equal(client.requests[1]?.messages[0]?.content, "one");
  assert.equal(client.requests[1]?.messages[1]?.content, "two");
  client.resolveNext({ content: "recovered", toolCalls: [] });
  const secondResult = await second;
  assert.equal(secondResult.status, "completed");
  assert.equal(secondResult.finalText, "recovered");
  assert.equal(session.isRunning, false);
  // The aborted run left only its user message; the queued turn ran with it in history.
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "user", "assistant"],
  );
  assert.equal(session.messages[0]?.content, "one");
  assert.equal(session.messages[1]?.content, "two");
});

test("AgentSession.cancel with no active run is a no-op", () => {
  const session = AgentSession.create({
    client: new ScriptedClient([]),
    tools: [],
    model: "m",
    ...deterministicIds(),
  });
  assert.doesNotThrow(() => session.cancel());
  assert.equal(session.isRunning, false);
});

test("AgentSession rejects the turn and keeps history when the store fails", async () => {
  const failing: SessionStore = {
    async load() {
      return undefined;
    },
    async save() {
      throw new SessionStoreError("disk full");
    },
  };
  const client = new ScriptedClient([{ content: "never persisted", toolCalls: [] }]);
  const session = AgentSession.create({
    client,
    tools: [],
    model: "m",
    store: failing,
    ...deterministicIds(),
  });
  await assert.rejects(session.send("hello"), /disk full/);
  assert.deepEqual(session.messages, []);
  assert.equal(session.isRunning, false);
});

test("AgentSession.messages returns snapshots that cannot mutate session state", async () => {
  const client = new ScriptedClient([{ content: "hi", toolCalls: [] }]);
  const session = AgentSession.create({ client, tools: [], model: "m", ...deterministicIds() });
  await session.send("hello");
  const snapshot = session.messages as Array<{ role: string; content: string }>;
  snapshot.push({ role: "user", content: "injected" });
  snapshot[0].content = "mutated";
  assert.equal(session.messages.length, 2);
  assert.equal(session.messages[0]?.content, "hello");
});

/** Client that ignores the abort signal; responses resolve only when released. */
class StubbornClient implements LlmClient {
  readonly capabilities: LlmCapabilities = DEFAULT_CAPABILITIES;
  readonly requests: ChatRequest[] = [];
  private readonly resolvers: Array<(response: ChatResponse) => void> = [];

  chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    return new Promise<ChatResponse>((resolve) => {
      this.resolvers.push(resolve);
    });
  }

  release(index: number, response: ChatResponse): void {
    this.resolvers[index]?.(response);
  }

  async waitForRequests(count: number): Promise<void> {
    while (this.requests.length < count) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

test("AgentSession reserves the run id up front and drops late results from a cancelled run", async () => {
  const client = new StubbornClient();
  const events: AgentEvent[] = [];
  const session = AgentSession.create({
    client,
    tools: [],
    model: "m",
    emit: (event) => events.push(event),
    ...deterministicIds(),
  });

  const first = session.send("one");
  await client.waitForRequests(1);
  const firstRunId = session.activeRunId;
  assert.equal(firstRunId, "id-2");
  assert.equal(events[0]?.type, "run_start");
  assert.equal(events[0]?.runId, firstRunId);

  const second = session.send("two");
  session.cancel();
  const firstResult = await first;
  assert.equal(firstResult.status, "aborted");
  assert.equal(firstResult.runId, firstRunId);

  await client.waitForRequests(2);
  const secondRunId = session.activeRunId;
  assert.notEqual(secondRunId, undefined);
  assert.notEqual(secondRunId, firstRunId);
  assert.equal(events[events.length - 1]?.runId, secondRunId);
  const eventsBeforeLate = events.length;

  // The cancelled run's model call settles late; its answer is ignored.
  client.release(0, { content: "stale answer", toolCalls: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, eventsBeforeLate);
  assert.deepEqual(session.messages.map((message) => message.role), ["user"]);

  client.release(1, { content: "answer two", toolCalls: [] });
  const secondResult = await second;
  assert.equal(secondResult.status, "completed");
  assert.equal(secondResult.finalText, "answer two");
  assert.equal(secondResult.runId, secondRunId);
  assert.deepEqual(session.messages.map((message) => message.role), ["user", "user", "assistant"]);
  assert.equal(session.messages[2]?.content, "answer two");
  const secondRunEvents = events.filter((event) => event.runId === secondRunId);
  assert.deepEqual(secondRunEvents.map((event) => event.type), ["run_start", "text_delta", "run_finish"]);
});
