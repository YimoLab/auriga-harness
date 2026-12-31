import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker } from "../src/core/approval/broker.ts";
import { makeApprovalFailure } from "../src/core/approval/types.ts";
import type { ApprovalInput, ApprovalOutcome } from "../src/core/approval/types.ts";
import type { AgentEvent, ApprovalCallback, ApprovalDecision } from "../src/core/contracts.ts";
import { RunEventEmitter } from "../src/core/events.ts";

interface Harness {
  readonly events: AgentEvent[];
  readonly broker: ApprovalBroker;
  readonly input: ApprovalInput;
}

function setup(approve?: ApprovalCallback, signal?: AbortSignal): Harness {
  const events: AgentEvent[] = [];
  const emitter = new RunEventEmitter({ runId: "run-1", emit: (event) => events.push(event), clock: () => 1 });
  emitter.emit("run_start", { model: "m" });
  emitter.emit("tool_call_start", { toolCallId: "call-1", name: "write_file", arguments: '{"path":"a.txt"}' });
  let id = 0;
  const broker = new ApprovalBroker({
    ...(approve === undefined ? {} : { approve }),
    idGenerator: () => `req-${++id}`,
    emitter,
  });
  const input: ApprovalInput = {
    toolCallId: "call-1",
    tool: "write_file",
    risk: "write",
    args: { path: "a.txt" },
    summary: 'write_file {"path":"a.txt"}',
    signal: signal ?? new AbortController().signal,
  };
  return { events, broker, input };
}

function approvalEvents(events: AgentEvent[]): AgentEvent[] {
  return events.filter((event) => event.type === "permission_request" || event.type === "permission_decision");
}

test("ApprovalBroker emits request and decision and allows on allow_once", async () => {
  const requests: Array<{ tool: string; requestId: string }> = [];
  const h = setup(async (request) => {
    requests.push({ tool: request.tool, requestId: request.requestId });
    return "allow_once";
  });
  const outcome = await h.broker.requestApproval(h.input);

  assert.deepEqual(outcome, { allowed: true, decision: "allow_once", requestId: "req-1" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tool, "write_file");
  assert.equal(requests[0].requestId, "req-1");
  assert.deepEqual(approvalEvents(h.events).map((event) => event.type), ["permission_request", "permission_decision"]);
  const requestEvent = h.events[2] as Extract<AgentEvent, { type: "permission_request" }>;
  assert.equal(requestEvent.requestId, "req-1");
  assert.equal(requestEvent.toolCallId, "call-1");
  assert.equal(requestEvent.risk, "write");
  assert.equal(requestEvent.summary, 'write_file {"path":"a.txt"}');
  const decisionEvent = h.events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
  assert.equal(decisionEvent.decision, "allow_once");
});

test("ApprovalBroker preserves allow_session as a single-call decision in v0.2", async () => {
  let calls = 0;
  let seen: ApprovalDecision | undefined;
  const h = setup(async () => {
    calls += 1;
    seen = "allow_session";
    return "allow_session";
  });
  const first = await h.broker.requestApproval(h.input);
  const second = await h.broker.requestApproval(h.input);

  assert.equal(calls, 2);
  assert.equal(seen, "allow_session");
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  if (first.allowed) assert.equal(first.decision, "allow_session");
  assert.equal(first.requestId, "req-1");
  assert.equal(second.requestId, "req-2");
  const decisions = h.events.filter((event) => event.type === "permission_decision");
  assert.deepEqual(
    decisions.map((event) => (event as Extract<AgentEvent, { type: "permission_decision" }>).decision),
    ["allow_session", "allow_session"],
  );
});

test("ApprovalBroker fails closed when the callback is absent, denies, throws or returns an invalid value", async () => {
  const cases: Array<{
    name: string;
    approve?: ApprovalCallback;
    code: string;
  }> = [
    { name: "absent", code: "approval_unavailable" },
    { name: "deny", approve: async () => "deny", code: "approval_denied" },
    {
      name: "throws",
      approve: async () => {
        throw new Error("ui crashed");
      },
      code: "approval_error",
    },
    {
      name: "invalid",
      approve: (async () => "maybe") as unknown as ApprovalCallback,
      code: "invalid_approval_decision",
    },
  ];

  for (const item of cases) {
    const h = setup(item.approve);
    const outcome = await h.broker.requestApproval(h.input);
    assert.equal(outcome.allowed, false, item.name);
    assert.equal(outcome.decision, "deny", item.name);
    assert.equal(outcome.requestId, "req-1", item.name);
    const failure = outcome.failure;
    assert.equal(failure?.isError, true, item.name);
    assert.equal((failure?.details as { code?: string } | undefined)?.code, item.code, item.name);
    assert.deepEqual(approvalEvents(h.events).map((event) => event.type), ["permission_request", "permission_decision"]);
    const decisionEvent = h.events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
    assert.equal(decisionEvent.decision, "deny", item.name);
  }
});

test("ApprovalBroker includes the callback failure reason in approval_error", async () => {
  const h = setup(async () => {
    throw new Error("approval window closed");
  });
  const outcome = await h.broker.requestApproval(h.input);
  assert.equal(outcome.allowed, false);
  assert.match(outcome.failure?.content ?? "", /approval window closed/);
});

test("ApprovalBroker returns aborted without emitting events when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const h = setup(async () => {
    calls += 1;
    return "allow_once";
  }, controller.signal);
  const outcome: ApprovalOutcome = await h.broker.requestApproval(h.input);
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.decision, "deny");
  assert.equal(outcome.aborted, true);
  assert.equal(calls, 0);
  assert.equal(approvalEvents(h.events).length, 0);
});

test("ApprovalBroker reports abort that happens while the callback is pending", async () => {
  const controller = new AbortController();
  const h = setup(async () => {
    controller.abort();
    return "allow_once";
  }, controller.signal);
  const outcome = await h.broker.requestApproval(h.input);
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.decision, "deny");
  assert.equal(outcome.aborted, true);
  assert.deepEqual(approvalEvents(h.events).map((event) => event.type), ["permission_request", "permission_decision"]);
});

test("makeApprovalFailure builds a structured error ToolResult", () => {
  const failure = makeApprovalFailure("approval_denied", 'tool "write" was denied.');
  assert.equal(failure.isError, true);
  assert.equal(failure.content, 'Error: tool "write" was denied.');
  assert.deepEqual(failure.details, { code: "approval_denied" });
});

test("ApprovalBroker aborts a pending callback that ignores the signal and ignores its late decision", async () => {
  const controller = new AbortController();
  let release: ((decision: ApprovalDecision) => void) | undefined;
  const h = setup(
    () =>
      new Promise<ApprovalDecision>((resolve) => {
        release = resolve;
      }),
    controller.signal,
  );
  const pending = h.broker.requestApproval(h.input);
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.decision, "deny");
  assert.equal(outcome.aborted, true);

  release?.("allow_once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(approvalEvents(h.events).map((event) => event.type), [
    "permission_request",
    "permission_decision",
  ]);
  const decisionEvent = h.events[3] as Extract<AgentEvent, { type: "permission_decision" }>;
  assert.equal(decisionEvent.decision, "deny");
});
