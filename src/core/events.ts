import type {
  AgentEvent,
  AgentEventType,
  ApprovalDecision,
  Clock,
  EventSink,
  RunError,
  RunStatus,
  ToolResult,
  ToolRisk,
} from "./contracts.ts";

/**
 * Payloads that belong to each event type. The envelope (runId, optional
 * sessionId, seq, ts) is added by RunEventEmitter.
 */
export interface EventPayloads {
  readonly run_start: { readonly model: string };
  readonly text_delta: { readonly text: string };
  readonly tool_call_start: {
    readonly toolCallId: string;
    readonly name: string;
    readonly arguments: string;
  };
  readonly tool_result: {
    readonly toolCallId: string;
    readonly result: ToolResult;
  };
  readonly permission_request: {
    readonly requestId: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly summary: string;
    readonly risk: ToolRisk;
  };
  readonly permission_decision: {
    readonly requestId: string;
    readonly decision: ApprovalDecision;
  };
  readonly retry: { readonly attempt: number; readonly reason: string };
  readonly run_finish: { readonly status: RunStatus; readonly error?: RunError };
}

export interface RunEventEmitterOptions {
  readonly runId: string;
  readonly sessionId?: string;
  readonly emit?: EventSink;
  readonly clock?: Clock;
}

/**
 * Single-run event emitter. It owns the envelope and enforces the ordering
 * invariants from docs/architecture/contracts.md:
 *
 * - run_start is first and appears once;
 * - run_finish is last and appears once, with no event allowed afterwards;
 * - tool_call_start / tool_result pair by toolCallId;
 * - permission_request / permission_decision pair by requestId.
 *
 * Misuse is a programming error and throws. The host-provided sink is called
 * synchronously and is expected to follow its own no-throw contract.
 */
export class RunEventEmitter {
  readonly runId: string;
  private readonly sessionId?: string;
  private readonly sink?: EventSink;
  private readonly clock: Clock;
  private seq = 0;
  private started = false;
  private finished = false;
  private readonly pendingTools = new Set<string>();
  private readonly pendingPermissions = new Set<string>();

  constructor(options: RunEventEmitterOptions) {
    this.runId = options.runId;
    this.sessionId = options.sessionId;
    this.sink = options.emit;
    this.clock = options.clock ?? Date.now;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** Emit a non-terminal event. Use finish() for run_finish. */
  emit<K extends AgentEventType>(type: K, payload: EventPayloads[K]): void {
    if (type === "run_finish") throw new Error("run_finish must be emitted through finish()");
    this.push(type, payload);
  }

  /** Emit the one and only run_finish event. */
  finish(status: RunStatus, error?: RunError): void {
    if (this.finished) throw new Error("run_finish has already been emitted");
    if (!this.started) throw new Error("run_start must be emitted before run_finish");
    if (this.pendingTools.size > 0) {
      throw new Error(`cannot finish with pending tool_result for: ${[...this.pendingTools].join(", ")}`);
    }
    if (this.pendingPermissions.size > 0) {
      throw new Error(`cannot finish with pending permission_decision for: ${[...this.pendingPermissions].join(", ")}`);
    }
    const payload: EventPayloads["run_finish"] = error === undefined ? { status } : { status, error };
    this.push("run_finish", payload, true);
  }

  private push<K extends AgentEventType>(type: K, payload: EventPayloads[K], terminal = false): void {
    if (this.finished && !terminal) throw new Error("cannot emit an event after run_finish");

    if (type === "run_start") {
      if (this.started) throw new Error("run_start has already been emitted");
      this.started = true;
    } else if (!this.started) {
      throw new Error("run_start must be the first event");
    }

    switch (type) {
      case "tool_call_start": {
        const start = payload as EventPayloads["tool_call_start"];
        if (this.pendingTools.has(start.toolCallId)) {
          throw new Error(`duplicate tool_call_start for ${start.toolCallId}`);
        }
        this.pendingTools.add(start.toolCallId);
        break;
      }
      case "tool_result": {
        const result = payload as EventPayloads["tool_result"];
        if (!this.pendingTools.has(result.toolCallId)) {
          throw new Error(`tool_result without matching tool_call_start: ${result.toolCallId}`);
        }
        this.pendingTools.delete(result.toolCallId);
        break;
      }
      case "permission_request": {
        const request = payload as EventPayloads["permission_request"];
        if (!this.pendingTools.has(request.toolCallId)) {
          throw new Error(`permission_request without active tool call: ${request.toolCallId}`);
        }
        if (this.pendingPermissions.has(request.requestId)) {
          throw new Error(`duplicate permission_request for ${request.requestId}`);
        }
        this.pendingPermissions.add(request.requestId);
        break;
      }
      case "permission_decision": {
        const decision = payload as EventPayloads["permission_decision"];
        if (!this.pendingPermissions.has(decision.requestId)) {
          throw new Error(`permission_decision without matching permission_request: ${decision.requestId}`);
        }
        this.pendingPermissions.delete(decision.requestId);
        break;
      }
      default:
        break;
    }

    this.seq += 1;
    const event = Object.freeze({
      runId: this.runId,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      seq: this.seq,
      ts: this.clock(),
      type,
      ...payload,
    }) as unknown as AgentEvent;

    if (terminal) this.finished = true;
    this.sink?.(event);
  }
}
