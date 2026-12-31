/**
 * Tool execution pipeline (WBS 1.4.4).
 *
 * Fixed stage order, matching docs/architecture/contracts.md §5.1:
 *   parse + schema validation -> approval (fail-closed) -> execute -> wrap result.
 *
 * Unknown tools never enter this pipeline (the catalog resolves them first).
 * Every failure becomes an isError ToolResult so the model can recover and
 * the run does not turn into `failed`.
 */
import type { ApprovalCallback, IdGenerator, ToolDefinition, ToolResult } from "./contracts.ts";
import type { ToolCall } from "../types.ts";
import { awaitWithSignal } from "./abort.ts";
import type { RunEventEmitter } from "./events.ts";
import { ApprovalBroker } from "./approval/broker.ts";
import { parseAndValidateToolArguments } from "./validation.ts";

export const MAX_SUMMARY_CHARS = 200;

export interface ToolOutcome {
  readonly result: ToolResult;
  readonly aborted: boolean;
}

export interface ToolPipelineOptions {
  readonly call: ToolCall;
  readonly tool: ToolDefinition;
  /** Absolute workspace root handed to the tool context. */
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly emitter: RunEventEmitter;
  readonly idGenerator: IdGenerator;
  readonly approve?: ApprovalCallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function makeErrorResult(code: string, message: string): ToolResult {
  return { content: `Error: ${message}`, isError: true, details: { code } };
}

export function makeAbortedResult(toolName: string): ToolResult {
  return makeErrorResult("aborted", `run aborted during tool "${toolName}".`);
}

export function makeToolLimitResult(toolName: string): ToolResult {
  return makeErrorResult("tool_call_limit", `tool "${toolName}" was not executed because the tool-call limit was reached.`);
}

/** Model-facing short description of a call for approval cards. */
export function summariseCall(toolName: string, args: Record<string, unknown>): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(args);
  } catch {
    encoded = "{}";
  }
  if (encoded.length > MAX_SUMMARY_CHARS) encoded = `${encoded.slice(0, MAX_SUMMARY_CHARS)}...`;
  return encoded === "{}" ? toolName : `${toolName} ${encoded}`;
}

export function normaliseToolResult(value: unknown): ToolResult | undefined {
  if (typeof value === "string") return { content: value, isError: false };
  if (!isRecord(value) || typeof value.content !== "string" || typeof value.isError !== "boolean") return undefined;
  return value.details === undefined
    ? { content: value.content, isError: value.isError }
    : { content: value.content, isError: value.isError, details: value.details };
}

/** True when the tool must ask the host before running. */
export function requiresApproval(tool: Pick<ToolDefinition, "risk" | "requiresApproval">): boolean {
  return tool.requiresApproval ?? tool.risk !== "read";
}

function abortedOutcome(toolName: string): ToolOutcome {
  return { result: makeAbortedResult(toolName), aborted: true };
}

/** Execute one model-requested tool call through validation, approval and execution. */
export async function executeToolCall(options: ToolPipelineOptions): Promise<ToolOutcome> {
  const { call, tool, workspaceRoot, signal, emitter, idGenerator, approve } = options;
  if (signal.aborted) return abortedOutcome(tool.name);

  const parsed = parseAndValidateToolArguments(tool, call.arguments);
  if (!parsed.ok) {
    return {
      result: makeErrorResult("invalid_arguments", `invalid arguments for tool "${tool.name}": ${parsed.message}`),
      aborted: false,
    };
  }

  if (requiresApproval(tool)) {
    const broker = new ApprovalBroker({ approve, idGenerator, emitter });
    const approval = await broker.requestApproval({
      toolCallId: call.id,
      tool: tool.name,
      risk: tool.risk,
      args: parsed.value,
      summary: summariseCall(tool.name, parsed.value),
      signal,
    });
    if (!approval.allowed) {
      if (approval.aborted) return abortedOutcome(tool.name);
      return {
        result:
          approval.failure ?? makeErrorResult("approval_denied", `tool "${tool.name}" was denied by the approver.`),
        aborted: false,
      };
    }
  }

  if (signal.aborted) return abortedOutcome(tool.name);
  try {
    const raw = await awaitWithSignal(
      Promise.resolve(tool.execute(parsed.value, { workspaceRoot, signal })),
      signal,
    );
    if (signal.aborted) return abortedOutcome(tool.name);
    const result = normaliseToolResult(raw);
    if (result === undefined) {
      return {
        result: makeErrorResult("invalid_tool_result", `tool "${tool.name}" returned an invalid result.`),
        aborted: false,
      };
    }
    return { result, aborted: false };
  } catch (error) {
    if (signal.aborted) return abortedOutcome(tool.name);
    return {
      result: makeErrorResult("tool_error", `tool "${tool.name}" failed: ${errorMessage(error)}`),
      aborted: false,
    };
  }
}
