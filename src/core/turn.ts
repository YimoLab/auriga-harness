import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AgentRunResult,
  AgentTurnRequest,
  LlmClient,
  Message,
  RunError,
  RunStatus,
  Usage,
} from "./contracts.ts";
import type { ChatRequest, ToolCall } from "../types.ts";
import { awaitWithSignal } from "./abort.ts";
import { RunEventEmitter } from "./events.ts";
import { executeToolCall, makeToolLimitResult } from "./pipeline.ts";
import type { ToolOutcome } from "./pipeline.ts";
import { ToolCatalog } from "./tool-catalog.ts";

export const DEFAULT_MAX_MODEL_CALLS = 12;
export const DEFAULT_MAX_TOOL_CALLS = 50;

interface TurnState {
  readonly messages: Message[];
  lastAssistantText: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === "string" && error.code.length > 0) return error.code;
  return "provider_error";
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && (error.name === "AbortError" || error.code === "ABORT_ERR");
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function validateRequest(request: AgentTurnRequest): void {
  if (request.runId !== undefined && (typeof request.runId !== "string" || request.runId.trim() === "")) {
    throw new TypeError("runId must be a non-empty string when provided");
  }
  if (typeof request.model !== "string" || request.model.trim() === "") {
    throw new TypeError("model must be a non-empty string");
  }
  if (!request.client || typeof request.client.chat !== "function") {
    throw new TypeError("client must provide chat()");
  }
  if (!Array.isArray(request.messages)) throw new TypeError("messages must be an array");
  if (!Array.isArray(request.tools)) throw new TypeError("tools must be an array");
  const names = new Set<string>();
  for (const tool of request.tools) {
    if (names.has(tool.name)) throw new TypeError(`duplicate tool name: ${tool.name}`);
    names.add(tool.name);
  }
  if (request.workspaceRoot !== undefined && request.workspaceRoot.trim() === "") {
    throw new TypeError("workspaceRoot must be a non-empty path");
  }
  positiveInt(request.limits?.maxModelCalls, DEFAULT_MAX_MODEL_CALLS, "maxModelCalls");
  positiveInt(request.limits?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, "maxToolCalls");
  const deadlineMs = request.limits?.deadlineMs;
  if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs < 1)) {
    throw new RangeError("deadlineMs must be a positive number");
  }
}

function cloneMessage(message: Message): Message {
  switch (message.role) {
    case "assistant":
      return { role: "assistant", content: message.content, toolCalls: message.toolCalls.map((call) => ({ ...call })) };
    case "tool":
      return { role: "tool", toolCallId: message.toolCallId, content: message.content };
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    default:
      throw new TypeError("unsupported message role");
  }
}

function cloneMessages(messages: readonly Message[]): Message[] {
  return messages.map(cloneMessage);
}

function addUsage(current: Usage | undefined, raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return current;
  const input = raw.inputTokens;
  const output = raw.outputTokens;
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    !Number.isFinite(input) ||
    !Number.isFinite(output) ||
    input < 0 ||
    output < 0
  ) {
    return current;
  }
  return {
    inputTokens: (current?.inputTokens ?? 0) + input,
    outputTokens: (current?.outputTokens ?? 0) + output,
  };
}

/**
 * Run one stateless turn. Every external dependency is supplied in the
 * request; this module imports no session, storage, config or CLI code.
 *
 * The turn owns orchestration only: argument validation lives in
 * validation.ts, approval in approval/broker.ts, per-call execution in
 * pipeline.ts and the immutable tool snapshot in tool-catalog.ts.
 */
export async function runTurn(request: AgentTurnRequest): Promise<AgentRunResult> {
  validateRequest(request);

  const clock = request.clock ?? Date.now;
  const idGenerator = request.idGenerator ?? randomUUID;
  const runId = request.runId ?? idGenerator();
  const emitter = new RunEventEmitter({
    runId,
    sessionId: request.sessionId,
    emit: request.emit,
    clock,
  });

  const state: TurnState = {
    messages: cloneMessages(request.messages),
    lastAssistantText: "",
  };
  const signal = request.signal ?? new AbortController().signal;
  // Fixed tool snapshot for the whole turn (WBS 1.4.5).
  const catalog = new ToolCatalog(request.tools);
  const maxModelCalls = positiveInt(request.limits?.maxModelCalls, DEFAULT_MAX_MODEL_CALLS, "maxModelCalls");
  const maxToolCalls = positiveInt(request.limits?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, "maxToolCalls");
  const workspaceRoot = path.resolve(request.workspaceRoot ?? process.cwd());
  const client: LlmClient = request.client;
  const supportsTools = client.capabilities?.supportsTools !== false;
  let usage: Usage | undefined;

  const finish = (status: RunStatus, error?: RunError): AgentRunResult => {
    emitter.finish(status, error);
    return {
      runId,
      status,
      finalText: state.lastAssistantText,
      messages: state.messages,
      ...(usage === undefined ? {} : { usage }),
      ...(error === undefined ? {} : { error }),
    };
  };

  emitter.emit("run_start", { model: request.model });
  if (signal.aborted) return finish("aborted");

  try {
    let modelCalls = 0;
    let toolCalls = 0;
    for (;;) {
      if (signal.aborted) return finish("aborted");
      if (modelCalls >= maxModelCalls) return finish("max_model_calls");
      modelCalls += 1;

      const chatRequest: ChatRequest = {
        model: request.model,
        messages: cloneMessages(state.messages),
        ...(supportsTools && catalog.size > 0 ? { tools: catalog.specs() } : {}),
      };
      const response = await awaitWithSignal(client.chat(chatRequest, { signal }), signal);
      if (signal.aborted) return finish("aborted");

      const content = typeof response.content === "string" ? response.content : "";
      const calls: ToolCall[] = Array.isArray(response.toolCalls) ? response.toolCalls.map((call) => ({ ...call })) : [];
      const seenCallIds = new Set<string>();
      for (const call of calls) {
        if (typeof call.id !== "string" || call.id.length === 0) {
          return finish("failed", { code: "invalid_tool_call", message: "model returned a tool call without an id" });
        }
        if (seenCallIds.has(call.id)) {
          return finish("failed", {
            code: "invalid_tool_call",
            message: `model returned duplicate tool call id "${call.id}"`,
          });
        }
        seenCallIds.add(call.id);
        if (typeof call.name !== "string" || typeof call.arguments !== "string") {
          return finish("failed", {
            code: "invalid_tool_call",
            message: `tool call "${call.id}" must have string name and arguments`,
          });
        }
      }
      state.messages.push({ role: "assistant", content, toolCalls: calls });
      state.lastAssistantText = content;
      if (client.capabilities?.reportsUsage) {
        usage = addUsage(usage, response.usage);
      }
      if (content !== "") emitter.emit("text_delta", { text: content });
      if (calls.length === 0) return finish("completed");

      for (let index = 0; index < calls.length; index += 1) {
        if (signal.aborted) return finish("aborted");
        const call = calls[index];
        emitter.emit("tool_call_start", { toolCallId: call.id, name: call.name, arguments: call.arguments });

        if (toolCalls >= maxToolCalls) {
          for (let rest = index; rest < calls.length; rest += 1) {
            if (rest > index) {
              const remaining = calls[rest];
              emitter.emit("tool_call_start", { toolCallId: remaining.id, name: remaining.name, arguments: remaining.arguments });
            }
            const limitResult = makeToolLimitResult(calls[rest].name);
            emitter.emit("tool_result", { toolCallId: calls[rest].id, result: limitResult });
            state.messages.push({ role: "tool", toolCallId: calls[rest].id, content: limitResult.content });
          }
          return finish("max_tool_calls");
        }
        toolCalls += 1;

        const tool = catalog.get(call.name);
        const outcome: ToolOutcome =
          tool === undefined
            ? { result: catalog.unknownToolResult(call.name), aborted: false }
            : await executeToolCall({
                call,
                tool,
                workspaceRoot,
                signal,
                emitter,
                idGenerator,
                approve: request.approve,
              });

        emitter.emit("tool_result", { toolCallId: call.id, result: outcome.result });
        state.messages.push({ role: "tool", toolCallId: call.id, content: outcome.result.content });
        if (outcome.aborted || signal.aborted) return finish("aborted");
      }
    }
  } catch (error) {
    if (signal.aborted) return finish("aborted");
    return finish("failed", {
      code: isAbortError(error) ? "aborted" : errorCode(error),
      message: errorMessage(error),
    });
  }
}
