import assert from "node:assert/strict";
import test from "node:test";
import { RunEventEmitter } from "../src/core/events.ts";
import type { AgentEvent } from "../src/core/contracts.ts";

test("RunEventEmitter builds envelopes and enforces run_start/run_finish ordering", () => {
  let now = 100;
  const events: AgentEvent[] = [];
  const emitter = new RunEventEmitter({
    runId: "run-1",
    sessionId: "session-1",
    clock: () => ++now,
    emit: (event) => events.push(event),
  });

  emitter.emit("run_start", { model: "test-model" });
  emitter.emit("text_delta", { text: "hello" });
  emitter.finish("completed");

  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
  assert.deepEqual(events.map((event) => event.ts), [101, 102, 103]);
  assert.equal(events[0].runId, "run-1");
  assert.equal(events[0].sessionId, "session-1");
  assert.equal(events[0].type, "run_start");
  assert.equal(events[0].model, "test-model");
  assert.equal(events[2].type, "run_finish");
  assert.equal(events[2].status, "completed");
  assert.equal(emitter.lastSeq, 3);
  assert.equal(emitter.isFinished, true);

  assert.throws(() => emitter.emit("text_delta", { text: "late" }), /after run_finish/);
  assert.throws(() => emitter.finish("completed"), /already/);
});

test("RunEventEmitter rejects events before run_start and enforces event pairing", () => {
  const emitter = new RunEventEmitter({ runId: "run-2" });
  assert.throws(() => emitter.emit("text_delta", { text: "too early" }), /run_start must be the first event/);
  assert.throws(() => emitter.finish("completed"), /run_start must be emitted/);

  emitter.emit("run_start", { model: "m" });
  assert.throws(() => emitter.emit("run_start", { model: "m" }), /already/);
  assert.throws(
    () => emitter.emit("tool_result", { toolCallId: "c1", result: { content: "x", isError: false } }),
    /without matching tool_call_start/,
  );

  emitter.emit("tool_call_start", { toolCallId: "c1", name: "echo", arguments: "{}" });
  assert.throws(
    () => emitter.emit("tool_call_start", { toolCallId: "c1", name: "echo", arguments: "{}" }),
    /duplicate tool_call_start/,
  );
  assert.throws(() => emitter.finish("completed"), /pending tool_result/);

  emitter.emit("permission_request", {
    requestId: "p1",
    toolCallId: "c1",
    tool: "echo",
    summary: "echo {}",
    risk: "write",
  });
  assert.throws(() => emitter.finish("completed"), /pending tool_result|pending permission_decision/);
  emitter.emit("permission_decision", { requestId: "p1", decision: "allow_once" });
  emitter.emit("tool_result", { toolCallId: "c1", result: { content: "ok", isError: false } });
  emitter.finish("completed");

  assert.equal(emitter.lastSeq, 6);
  assert.throws(
    () => emitter.emit("permission_decision", { requestId: "p1", decision: "allow_once" }),
    /after run_finish/,
  );
});
