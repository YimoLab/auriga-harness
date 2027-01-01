import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type {
  ApprovalCallback,
  ApprovalDecision,
  LlmCallOptions,
  LlmCapabilities,
  LlmClient,
  ToolDefinition,
} from "../src/core/contracts.ts";
import { SessionGrantTable, approvalScope } from "../src/session/grants.ts";
import { AgentSession } from "../src/session/session.ts";
import { InMemorySessionStore } from "../src/session/store.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

const DEFAULT_CAPABILITIES: LlmCapabilities = {
  supportsTools: true,
  supportsStreaming: false,
  reportsUsage: false,
};

class ScriptedClient implements LlmClient {
  readonly capabilities: LlmCapabilities = DEFAULT_CAPABILITIES;
  readonly requests: ChatRequest[] = [];
  private readonly script: ChatResponse[];
  private index = 0;

  constructor(script: ChatResponse[]) {
    this.script = script;
  }

  async chat(request: ChatRequest, _options?: LlmCallOptions): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const item = this.script[this.index++];
    if (item === undefined) throw new Error("scripted client exhausted");
    return item;
  }
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ChatResponse {
  return { content: "", toolCalls: [{ id, name, arguments: JSON.stringify(args) }] };
}

function answer(text: string): ChatResponse {
  return { content: text, toolCalls: [] };
}

function writeTool(executed: Array<Record<string, unknown>>, name = "write_file"): ToolDefinition {
  return {
    name,
    description: "Write a file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    risk: "write",
    execute(args) {
      executed.push(args);
      return { content: `wrote ${String(args.path)}`, isError: false };
    },
  };
}

const ROOT = path.resolve("fixture-root");

test("approvalScope normalises paths and ignores unrelated arguments", () => {
  const a = approvalScope("write_file", { path: "notes/../a.txt", content: "one" }, ROOT);
  const b = approvalScope("write_file", { path: "./a.txt", content: "two" }, ROOT);
  assert.equal(a, b);
  assert.equal(a, path.resolve(ROOT, "a.txt").split(path.sep).join("/"));
  assert.notEqual(a, approvalScope("write_file", { path: "sub/a.txt", content: "one" }, ROOT));

  const dot = approvalScope("list_dir", {}, ROOT);
  assert.equal(dot, approvalScope("list_dir", { path: "." }, ROOT));
  assert.equal(dot, ROOT.split(path.sep).join("/"));
});

test("approvalScope keys run_command on program, argv and shell only", () => {
  const base = approvalScope("run_command", { program: "npm", args: ["test"], timeout_ms: 1000 }, ROOT);
  const sameCommand = approvalScope(
    "run_command",
    { program: "npm", args: ["test"], shell: false, timeout_ms: 9000 },
    ROOT,
  );
  const noArgs = approvalScope("run_command", { program: "npm" }, ROOT);
  assert.equal(base, sameCommand);
  assert.notEqual(base, noArgs);
  assert.notEqual(base, approvalScope("run_command", { program: "npm", args: ["run", "build"] }, ROOT));
  assert.notEqual(base, approvalScope("run_command", { program: "npm", args: ["test"], shell: true }, ROOT));
  assert.notEqual(base, approvalScope("run_command", { program: "node", args: ["test"] }, ROOT));
});

test("approvalScope falls back to canonical JSON for other tools", () => {
  const first = approvalScope("echo", { b: 1, a: { y: 2, x: 1 } }, ROOT);
  const second = approvalScope("echo", { a: { x: 1, y: 2 }, b: 1, c: undefined }, ROOT);
  assert.equal(first, second);
  assert.equal(first, '{"a":{"x":1,"y":2},"b":1}');
  assert.notEqual(first, approvalScope("echo", { a: { x: 1, y: 3 }, b: 1 }, ROOT));
  assert.notEqual(first, approvalScope("echo", { a: { x: 1, y: 2 }, b: 2 }, ROOT));
});

test("SessionGrantTable records, lists and revokes tool + scope grants", () => {
  const table = new SessionGrantTable();
  const added = table.add("write_file", "/ws/a.txt", 5);
  assert.deepEqual(added, { tool: "write_file", scope: "/ws/a.txt", grantedAt: 5 });
  assert.equal(table.size, 1);
  assert.equal(table.has("write_file", "/ws/a.txt"), true);
  assert.equal(table.has("edit_file", "/ws/a.txt"), false);
  assert.equal(table.has("write_file", "/ws/b.txt"), false);
  // An existing identical grant keeps its original grantedAt.
  assert.deepEqual(table.add("write_file", "/ws/a.txt", 99), added);

  table.add("write_file", "/ws/b.txt", 6);
  table.add("edit_file", "/ws/a.txt", 4);
  assert.equal(table.size, 3);
  const listed = table.list();
  assert.deepEqual(
    listed.map((grant) => `${grant.tool}|${grant.scope}|${grant.grantedAt}`),
    ["edit_file|/ws/a.txt|4", "write_file|/ws/a.txt|5", "write_file|/ws/b.txt|6"],
  );
  (listed[0] as { grantedAt: number }).grantedAt = 100;
  assert.equal(table.list()[0]?.grantedAt, 4);

  assert.equal(table.revoke("write_file", "/ws/a.txt"), true);
  assert.equal(table.revoke("write_file", "/ws/a.txt"), false);
  assert.equal(table.size, 2);
  assert.equal(table.has("write_file", "/ws/a.txt"), false);
  assert.equal(table.has("edit_file", "/ws/a.txt"), true);
});

test("AgentSession remembers allow_session for the same tool and path", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const client = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "one" }),
    answer("first done"),
    toolCall("c2", "write_file", { path: "a.txt", content: "two" }),
    answer("second done"),
  ]);
  let approvals = 0;
  const approve: ApprovalCallback = async () => {
    approvals += 1;
    return "allow_session";
  };
  const session = AgentSession.create({
    client,
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    approve,
  });

  const first = await session.send("write a");
  assert.equal(first.status, "completed");
  assert.equal(executed.length, 1);
  assert.equal(approvals, 1);
  assert.equal(session.grants.length, 1);
  assert.equal(session.grants[0]?.tool, "write_file");
  assert.equal(session.grants[0]?.scope, approvalScope("write_file", { path: "a.txt" }, ROOT));

  const second = await session.send("write a again");
  assert.equal(second.status, "completed");
  assert.equal(executed.length, 2);
  assert.equal(executed[1]?.content, "two");
  // The second call reused the grant: no new approval prompt and no new entry.
  assert.equal(approvals, 1);
  assert.equal(session.grants.length, 1);
});

test("AgentSession asks again for different path or tool and allow_once does not grant", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const client = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "1" }),
    answer("one"),
    toolCall("c2", "write_file", { path: "b.txt", content: "2" }),
    answer("two"),
    toolCall("c3", "edit_file", { path: "a.txt", content: "3" }),
    answer("three"),
    toolCall("c4", "write_file", { path: "c.txt", content: "4" }),
    answer("four"),
    toolCall("c5", "write_file", { path: "c.txt", content: "5" }),
    answer("five"),
  ]);
  const decisions: ApprovalDecision[] = [
    "allow_session",
    "allow_session",
    "allow_session",
    "allow_once",
    "allow_once",
  ];
  let approvals = 0;
  const approve: ApprovalCallback = async () => {
    const decision = decisions[approvals];
    approvals += 1;
    assert.ok(decision !== undefined);
    return decision;
  };
  const session = AgentSession.create({
    client,
    tools: [writeTool(executed, "write_file"), writeTool(executed, "edit_file")],
    model: "m",
    workspaceRoot: ROOT,
    approve,
  });

  await session.send("one");
  await session.send("two");
  await session.send("three");
  assert.equal(approvals, 3);
  assert.equal(session.grants.length, 3);

  await session.send("four");
  assert.equal(approvals, 4);
  assert.equal(session.grants.length, 3, "allow_once must not add a grant");

  // c.txt was only allowed once, so the same path asks again.
  await session.send("five");
  assert.equal(approvals, 5);
  assert.equal(session.grants.length, 3);
  assert.deepEqual(
    session.grants.map((grant) => `${grant.tool}|${grant.scope}`).sort(),
    [
      `edit_file|${approvalScope("edit_file", { path: "a.txt" }, ROOT)}`,
      `write_file|${approvalScope("write_file", { path: "a.txt" }, ROOT)}`,
      `write_file|${approvalScope("write_file", { path: "b.txt" }, ROOT)}`,
    ].sort(),
  );
  assert.equal(executed.length, 5);
});

test("AgentSession.revokeGrant makes the next matching call ask again", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const client = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "1" }),
    answer("one"),
    toolCall("c2", "write_file", { path: "a.txt", content: "2" }),
    answer("two"),
  ]);
  let approvals = 0;
  const approve: ApprovalCallback = async () => {
    approvals += 1;
    return "allow_session";
  };
  const session = AgentSession.create({
    client,
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    approve,
  });

  await session.send("write");
  assert.equal(approvals, 1);
  assert.equal(session.grants.length, 1);
  const scope = session.grants[0]?.scope ?? "";

  assert.equal(session.revokeGrant("write_file", `${scope}-other`), false);
  assert.equal(session.revokeGrant("edit_file", scope), false);
  assert.equal(session.grants.length, 1);
  assert.equal(session.revokeGrant("write_file", scope), true);
  assert.equal(session.revokeGrant("write_file", scope), false);
  assert.equal(session.grants.length, 0);

  await session.send("write again");
  assert.equal(approvals, 2);
  assert.equal(executed.length, 2);
  assert.equal(session.grants.length, 1);
});

test("grants returned by AgentSession.grants are snapshots", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const client = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "1" }),
    answer("one"),
  ]);
  const session = AgentSession.create({
    client,
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    approve: async () => "allow_session",
  });
  await session.send("write");
  const snapshot = session.grants as Array<{ tool: string; scope: string; grantedAt: number }>;
  snapshot[0].tool = "mutated";
  snapshot.push({ tool: "fake", scope: "/x", grantedAt: 0 });
  assert.equal(session.grants.length, 1);
  assert.equal(session.grants[0]?.tool, "write_file");
});

test("session grants are not persisted and do not leak to a new or resumed session", async () => {
  const store = new InMemorySessionStore();
  const executed: Array<Record<string, unknown>> = [];
  const firstClient = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "1" }),
    answer("done"),
  ]);
  const first = AgentSession.create({
    client: firstClient,
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    store,
    approve: async () => "allow_session",
  });
  await first.send("write");
  assert.equal(first.grants.length, 1);

  const stored = await store.load(first.sessionId);
  assert.ok(stored !== undefined);
  assert.equal("grants" in stored, false);
  assert.equal(JSON.stringify(stored).includes("grantedAt"), false);

  // A brand-new session starts with an empty table even with the same configuration.
  let freshApprovals = 0;
  const fresh = AgentSession.create({
    client: new ScriptedClient([
      toolCall("c1", "write_file", { path: "a.txt", content: "2" }),
      answer("fresh"),
    ]),
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    approve: async () => {
      freshApprovals += 1;
      return "allow_once";
    },
  });
  assert.equal(fresh.grants.length, 0);
  await fresh.send("write");
  assert.equal(freshApprovals, 1);
  assert.equal(fresh.grants.length, 0);

  // Resuming the stored session does not restore grants either: the host is asked again.
  let resumedApprovals = 0;
  const resumed = await AgentSession.resume(first.sessionId, {
    client: new ScriptedClient([
      toolCall("c1", "write_file", { path: "a.txt", content: "3" }),
      answer("resumed"),
    ]),
    tools: [writeTool(executed)],
    workspaceRoot: ROOT,
    store,
    approve: async () => {
      resumedApprovals += 1;
      return "allow_once";
    },
  });
  assert.equal(resumed.grants.length, 0);
  await resumed.send("write again");
  assert.equal(resumedApprovals, 1);
  assert.equal(resumed.grants.length, 0);
});

test("a late allow_session after cancellation does not record a grant", async () => {
  const executed: Array<Record<string, unknown>> = [];
  const client = new ScriptedClient([
    toolCall("c1", "write_file", { path: "a.txt", content: "x" }),
    answer("unused"),
  ]);
  let release: ((decision: ApprovalDecision) => void) | undefined;
  const approve: ApprovalCallback = () =>
    new Promise<ApprovalDecision>((resolve) => {
      release = resolve;
    });
  const session = AgentSession.create({
    client,
    tools: [writeTool(executed)],
    model: "m",
    workspaceRoot: ROOT,
    approve,
  });

  const pending = session.send("write");
  while (release === undefined) await new Promise((resolve) => setImmediate(resolve));
  session.cancel();
  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.equal(executed.length, 0);

  release("allow_session");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.grants.length, 0);
});
