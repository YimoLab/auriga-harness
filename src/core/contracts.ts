/**
 * Auriga v0.2 core contracts — frozen 2026-12-31.
 *
 * Source of truth for the turn kernel, event protocol, tool pipeline,
 * approval flow and provider capability description. See
 * docs/architecture/contracts.md and docs/adr/0001-turn-kernel-boundary.md.
 *
 * These types are declarative only. The v0.1 implementations in src/types.ts,
 * src/loop.ts and src/tools.ts stay in place until their v0.2 migrations
 * (WBS 1.2.x, 1.3, 1.4.x) land.
 */
import type { ChatRequest, ChatResponse, JsonSchema, Message } from "../types.ts";

export type { ChatRequest, ChatResponse, JsonSchema, Message, ToolCall } from "../types.ts";

// ---------------------------------------------------------------------------
// Run result and terminal status
// ---------------------------------------------------------------------------

/**
 * Terminal status of one run. A run always ends with exactly one of these.
 *
 * - completed: the model produced a final assistant message without tool calls.
 * - max_model_calls: the model-call budget was exhausted before a final answer.
 * - max_tool_calls: the tool-call budget was exhausted.
 * - aborted: the caller's AbortSignal was aborted.
 * - failed: an unexpected kernel/provider error ended the run.
 */
export type RunStatus =
  | "completed"
  | "max_model_calls"
  | "max_tool_calls"
  | "aborted"
  | "failed";

/** Stable machine-readable error code plus a human-readable message. */
export interface RunError {
  readonly code: string;
  readonly message: string;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

// ---------------------------------------------------------------------------
// Event protocol
// ---------------------------------------------------------------------------

/**
 * Common envelope for every event. `seq` starts at 1 and increases by 1
 * within one run; `ts` comes from the injected clock. `sessionId` is copied
 * from the request when the host supplies one.
 */
export interface EventEnvelope {
  readonly runId: string;
  readonly sessionId?: string;
  readonly seq: number;
  readonly ts: number;
}

/**
 * Discriminated union of all events emitted by runTurn.
 *
 * Invariants (see docs/architecture/contracts.md):
 * - run_start is first and appears exactly once.
 * - run_finish is last and appears exactly once; no event may follow it.
 * - every tool_call_start is followed by exactly one tool_result with the
 *   same toolCallId, including validation failures, denials and exceptions.
 * - permission_request and permission_decision pair by requestId.
 */
export type AgentEvent =
  | (EventEnvelope & { readonly type: "run_start"; readonly model: string })
  | (EventEnvelope & { readonly type: "text_delta"; readonly text: string })
  | (EventEnvelope & {
      readonly type: "tool_call_start";
      readonly toolCallId: string;
      readonly name: string;
      readonly arguments: string;
    })
  | (EventEnvelope & {
      readonly type: "tool_result";
      readonly toolCallId: string;
      readonly result: ToolResult;
    })
  | (EventEnvelope & {
      readonly type: "permission_request";
      readonly requestId: string;
      readonly toolCallId: string;
      readonly tool: string;
      readonly summary: string;
      readonly risk: ToolRisk;
    })
  | (EventEnvelope & {
      readonly type: "permission_decision";
      readonly requestId: string;
      readonly decision: ApprovalDecision;
    })
  | (EventEnvelope & { readonly type: "retry"; readonly attempt: number; readonly reason: string })
  | (EventEnvelope & {
      readonly type: "run_finish";
      readonly status: RunStatus;
      readonly error?: RunError;
    });

export type AgentEventType = AgentEvent["type"];

/** Event sink supplied by the host. It must be synchronous and must not throw. */
export type EventSink = (event: AgentEvent) => void;

/** Result of one completed turn. `messages` is the full transcript after the turn. */
export interface AgentRunResult {
  readonly runId: string;
  readonly status: RunStatus;
  readonly finalText: string;
  readonly messages: Message[];
  readonly usage?: Usage;
  readonly error?: RunError;
}

// ---------------------------------------------------------------------------
// Turn request and dependency injection
// ---------------------------------------------------------------------------

export interface RunLimits {
  /** Maximum number of client.chat calls. v0.2 default: 12 (v0.1 maxSteps). */
  readonly maxModelCalls?: number;
  /** Maximum number of model-requested tool calls entering the pipeline. v0.2 default: 50. */
  readonly maxToolCalls?: number;
  /** Relative deadline in milliseconds. v0.2 accepts and validates it but defers enforcement to v0.3. */
  readonly deadlineMs?: number;
}

export type Clock = () => number;
export type IdGenerator = () => string;

/**
 * Stateless single-turn request. The kernel treats `messages` and `tools` as
 * an immutable snapshot: it never reads session/storage modules and never
 * mutates the caller's objects.
 */
export interface AgentTurnRequest {
  readonly sessionId?: string;
  /** Pre-reserved run id (WBS 2.2). Generated through idGenerator() when omitted. */
  readonly runId?: string;
  readonly messages: readonly Message[];
  readonly model: string;
  readonly client: LlmClient;
  readonly tools: readonly ToolDefinition[];
  /** Absolute workspace root handed to tools. Defaults to process.cwd(). */
  readonly workspaceRoot?: string;
  readonly approve?: ApprovalCallback;
  readonly emit?: EventSink;
  readonly signal?: AbortSignal;
  readonly limits?: RunLimits;
  /** Defaults to Date.now. Injected for deterministic tests. */
  readonly clock?: Clock;
  /** Used for runId and approval requestId. Defaults to crypto.randomUUID. */
  readonly idGenerator?: IdGenerator;
}

// ---------------------------------------------------------------------------
// Tools and approval
// ---------------------------------------------------------------------------

/**
 * Structured tool result returned to the kernel and forwarded to the model.
 * `content` is the model-facing text. `details` carries optional structured
 * data (for example stdout/stderr/exitCode for run_command).
 */
export interface ToolResult {
  readonly content: string;
  readonly isError: boolean;
  readonly details?: unknown;
}

export type ToolRisk = "read" | "write" | "exec";

/** Execution context handed to every tool. `workspaceRoot` is absolute. */
export interface ToolExecutionContext {
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

/**
 * Tool definition used by the v0.2 pipeline. `risk` drives approval policy;
 * `requiresApproval` defaults to `risk !== "read"` when omitted.
 */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly risk: ToolRisk;
  readonly requiresApproval?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult> | ToolResult;
}

export interface ApprovalRequest {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly summary: string;
  readonly risk: ToolRisk;
}

/**
 * allow_once approves only this call. allow_session is reserved for session
 * grants: the stateless runTurn kernel treats it as a single-call approval,
 * while AgentSession (WBS 2.3) records a grant for the tool + target scope
 * and auto-allows later calls in the same scope. The CLI card still offers
 * only deny / allow_once.
 */
export type ApprovalDecision = "deny" | "allow_once" | "allow_session";

export type ApprovalCallback = (
  request: ApprovalRequest,
  signal: AbortSignal,
) => Promise<ApprovalDecision>;

// ---------------------------------------------------------------------------
// Provider adapter
// ---------------------------------------------------------------------------

export interface LlmCapabilities {
  readonly supportsTools: boolean;
  readonly supportsStreaming: boolean;
  /** True only when responses report token usage in a provider-specific way. */
  readonly reportsUsage: boolean;
}

export interface LlmCallOptions {
  readonly signal?: AbortSignal;
}

/**
 * Target provider contract. It supersedes the minimal LlmClient in
 * src/types.ts; OpenAiCompatClient migrates to it in WBS 1.3.
 */
export interface LlmClient {
  readonly capabilities: LlmCapabilities;
  chat(request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse>;
}
