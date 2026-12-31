import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalRequest,
  JsonSchema,
  LlmCapabilities,
  LlmClient,
  ToolDefinition,
} from "../src/core/contracts.ts";
import { runTurn } from "../src/core/turn.ts";
import { writeFileTool } from "../src/tools.ts";
import type { ChatRequest, ChatResponse } from "../src/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

interface GoldenFixture {
  readonly name: string;
  readonly description: string;
  readonly model: string;
  readonly script: ChatResponse[];
  readonly approval?: ApprovalDecision;
  readonly limits?: { readonly maxModelCalls?: number; readonly maxToolCalls?: number };
  readonly abortBeforeStart?: boolean;
  readonly expected: AgentEvent[];
}

function loadFixtures(): GoldenFixture[] {
  const directory = path.join(HERE, "fixtures", "golden");
  return readdirSync(directory)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(path.join(directory, file), "utf8")) as GoldenFixture);
}

const FIXTURES = loadFixtures();

class GoldenClient implements LlmClient {
  readonly capabilities: LlmCapabilities = { supportsTools: true, supportsStreaming: false, reportsUsage: false };
  readonly requests: ChatRequest[] = [];
  private readonly script: ChatResponse[];
  private index = 0;

  constructor(script: ChatResponse[]) {
    this.script = script;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request));
    const item = this.script[this.index++];
    if (item === undefined) throw new Error("golden script exhausted");
    return structuredClone(item);
  }
}

function echoTool(): ToolDefinition {
  return {
    name: "echo",
    description: "Echo the supplied text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    } as JsonSchema,
    risk: "read",
    execute(args) {
      return { content: `echo:${String(args.text)}`, isError: false };
    },
  };
}

/** Deterministic clock (1001, 1002, ...) and ids (run id + request ids). */
function goldenIds(): { clock: () => number; idGenerator: () => string } {
  let tick = 1000;
  let next = 0;
  return {
    clock: () => (tick += 1),
    idGenerator: () => {
      next += 1;
      return next === 1 ? "golden-run" : `golden-req-${next - 1}`;
    },
  };
}

function assertGoldenInvariants(events: AgentEvent[]): void {
  assert.ok(events.length >= 2, "a run emits at least run_start and run_finish");

  for (const [index, event] of events.entries()) {
    assert.equal(event.runId, "golden-run");
    assert.equal(event.seq, index + 1, `seq must be monotonic at index ${index}`);
  }

  const finishes = events.filter((event) => event.type === "run_finish");
  assert.equal(finishes.length, 1, "exactly one run_finish");
  assert.equal(events[events.length - 1].type, "run_finish", "run_finish must be the last event");
  const finishIndex = events.findIndex((event) => event.type === "run_finish");
  assert.equal(events.slice(finishIndex + 1).length, 0, "no event may follow run_finish");

  const pendingTools = new Map<string, number>();
  const pendingRequests = new Map<string, string>();
  for (const [index, event] of events.entries()) {
    if (event.type === "tool_call_start") {
      assert.equal(pendingTools.has(event.toolCallId), false, `duplicate tool_call_start ${event.toolCallId}`);
      pendingTools.set(event.toolCallId, index);
    } else if (event.type === "tool_result") {
      const startIndex = pendingTools.get(event.toolCallId);
      assert.ok(startIndex !== undefined, `tool_result without tool_call_start: ${event.toolCallId}`);
      assert.ok(startIndex < index, `tool_result must follow its tool_call_start: ${event.toolCallId}`);
      assert.equal(
        [...pendingRequests.values()].includes(event.toolCallId),
        false,
        `tool_result emitted before permission_decision: ${event.toolCallId}`,
      );
      pendingTools.delete(event.toolCallId);
    } else if (event.type === "permission_request") {
      assert.ok(pendingTools.has(event.toolCallId), `permission_request for inactive tool call: ${event.toolCallId}`);
      assert.equal(pendingRequests.has(event.requestId), false, `duplicate requestId ${event.requestId}`);
      pendingRequests.set(event.requestId, event.toolCallId);
    } else if (event.type === "permission_decision") {
      assert.ok(pendingRequests.has(event.requestId), `permission_decision without request: ${event.requestId}`);
      pendingRequests.delete(event.requestId);
    }
  }

  assert.equal(pendingTools.size, 0, "every tool_call_start must have a matching tool_result");
  assert.equal(pendingRequests.size, 0, "every permission_request must have a matching permission_decision");
}

async function withTempWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "auriga-golden-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("golden fixtures cover the core event scenarios", () => {
  const names = FIXTURES.map((fixture) => fixture.name);
  assert.deepEqual(names, [
    "completed",
    "tool-loop",
    "approval-allowed",
    "approval-denied",
    "max-tool-calls",
    "aborted",
  ]);
});

for (const fixture of FIXTURES) {
  test(`golden event sequence: ${fixture.name}`, async () => {
    await withTempWorkspace(async (root) => {
      if (fixture.approval !== undefined) await mkdir(path.join(root, "notes"), { recursive: true });
      const client = new GoldenClient(fixture.script);
      const events: AgentEvent[] = [];
      const approvals: ApprovalRequest[] = [];
      const controller = new AbortController();
      if (fixture.abortBeforeStart === true) controller.abort();

      const result = await runTurn({
        messages: [{ role: "user", content: "golden task" }],
        model: fixture.model,
        client,
        tools: [echoTool(), writeFileTool],
        workspaceRoot: root,
        ...(fixture.approval === undefined
          ? {}
          : {
              approve: async (request: ApprovalRequest): Promise<ApprovalDecision> => {
                approvals.push(request);
                return fixture.approval as ApprovalDecision;
              },
            }),
        ...(fixture.limits === undefined ? {} : { limits: fixture.limits }),
        signal: controller.signal,
        emit: (event) => events.push(event),
        ...goldenIds(),
      });

      assert.deepEqual(events, fixture.expected, fixture.description);
      assertGoldenInvariants(events);

      const finish = events[events.length - 1] as Extract<AgentEvent, { type: "run_finish" }>;
      assert.equal(result.runId, "golden-run");
      assert.equal(result.status, finish.status);
      if (fixture.approval !== undefined) {
        assert.equal(approvals.length, 1);
        assert.equal(approvals[0].toolCallId, "call_w1");
      }
      if (fixture.abortBeforeStart === true) assert.equal(client.requests.length, 0);
    });
  });
}
