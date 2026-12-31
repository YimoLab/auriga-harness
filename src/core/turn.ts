import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AgentRunResult,
  AgentTurnRequest,
  ApprovalDecision,
  ApprovalRequest,
  IdGenerator,
  LlmClient,
  Message,
  RunError,
  RunStatus,
  ToolDefinition,
  ToolResult,
  Usage,
} from "./contracts.ts";
import type { ChatRequest, ChatResponse, JsonSchema, ToolCall, ToolSpec } from "../types.ts";
import { RunEventEmitter } from "./events.ts";

export const DEFAULT_MAX_MODEL_CALLS = 12;
export const DEFAULT_MAX_TOOL_CALLS = 50;

const MAX_SUMMARY_CHARS = 200;

interface TurnState {
  readonly messages: Message[];
  lastAssistantText: string;
}

interface ToolOutcome {
  readonly result: ToolResult;
  readonly aborted: boolean;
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

function toToolSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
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

function makeErrorResult(code: string, message: string): ToolResult {
  return { content: `Error: ${message}`, isError: true, details: { code } };
}

function makeAbortedResult(toolName: string): ToolResult {
  return makeErrorResult("aborted", `run aborted during tool "${toolName}".`);
}

function makeToolLimitResult(toolName: string): ToolResult {
  return makeErrorResult("tool_call_limit", `tool "${toolName}" was not executed because the tool-call limit was reached.`);
}

function normaliseToolResult(value: unknown): ToolResult | undefined {
  if (typeof value === "string") return { content: value, isError: false };
  if (!isRecord(value) || typeof value.content !== "string" || typeof value.isError !== "boolean") return undefined;
  return value.details === undefined
    ? { content: value.content, isError: value.isError }
    : { content: value.content, isError: value.isError, details: value.details };
}

function parseArguments(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch (error) {
    return { ok: false, message: `arguments are not valid JSON: ${errorMessage(error)}` };
  }
  if (!isRecord(parsed)) return { ok: false, message: "arguments must be a JSON object" };
  return { ok: true, value: parsed };
}

function validateValue(schema: unknown, value: unknown, label: string): string | undefined {
  if (!isRecord(schema)) return undefined;
  const type = schema.type;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${label} must be one of the allowed values`;
  }
  if (type === "object") {
    if (!isRecord(value)) return `${label} must be an object`;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [];
    for (const key of required) {
      if (!(key in value)) return `${label}.${key} is required`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) return `${label}.${key} is not allowed`;
        continue;
      }
      const problem = validateValue(properties[key], child, `${label}.${key}`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (type === "string") {
    if (typeof value !== "string") return `${label} must be a string`;
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${label} must have at least ${schema.minLength} character(s)`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${label} must have at most ${schema.maxLength} character(s)`;
    }
    return undefined;
  }
  if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return `${label} must be an integer`;
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${label} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${label} must be <= ${schema.maximum}`;
    return undefined;
  }
  if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${label} must be a number`;
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${label} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${label} must be <= ${schema.maximum}`;
    return undefined;
  }
  if (type === "boolean") {
    return typeof value === "boolean" ? undefined : `${label} must be a boolean`;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return `${label} must be an array`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${label} must have at least ${schema.minItems} item(s)`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${label} must have at most ${schema.maxItems} item(s)`;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = validateValue(schema.items, value[index], `${label}[${index}]`);
        if (problem !== undefined) return problem;
      }
    }
    return undefined;
  }
  if (type === "null") {
    return value === null ? undefined : `${label} must be null`;
  }
  return undefined;
}

function validateArguments(tool: ToolDefinition, args: Record<string, unknown>): string | undefined {
  return validateValue(tool.parameters as JsonSchema, args, "arguments");
}

function summariseCall(tool: ToolDefinition, args: Record<string, unknown>): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(args);
  } catch {
    encoded = "{}";
  }
  if (encoded.length > MAX_SUMMARY_CHARS) encoded = `${encoded.slice(0, MAX_SUMMARY_CHARS)}...`;
  return encoded === "{}" ? tool.name : `${tool.name} ${encoded}`;
}

function readDecision(value: unknown): { decision: ApprovalDecision; invalid: boolean } {
  if (value === "deny" || value === "allow_once" || value === "allow_session") {
    return { decision: value, invalid: false };
  }
  return { decision: "deny", invalid: true };
}

async function executeTool(
  tool: ToolDefinition,
  call: ToolCall,
  request: AgentTurnRequest,
  signal: AbortSignal,
  idGenerator: IdGenerator,
  emitter: RunEventEmitter,
  workspaceRoot: string,
): Promise<ToolOutcome> {
  if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };

  const parsed = parseArguments(call.arguments);
  if (!parsed.ok) {
    return {
      result: makeErrorResult("invalid_arguments", `invalid arguments for tool "${tool.name}": ${parsed.message}`),
      aborted: false,
    };
  }
  const schemaProblem = validateArguments(tool, parsed.value);
  if (schemaProblem !== undefined) {
    return {
      result: makeErrorResult("invalid_arguments", `invalid arguments for tool "${tool.name}": ${schemaProblem}`),
      aborted: false,
    };
  }

  const requiresApproval = tool.requiresApproval ?? tool.risk !== "read";
  if (requiresApproval) {
    if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };
    const requestId = idGenerator();
    const approvalRequest: ApprovalRequest = {
      requestId,
      toolCallId: call.id,
      tool: tool.name,
      args: parsed.value,
      summary: summariseCall(tool, parsed.value),
      risk: tool.risk,
    };
    emitter.emit("permission_request", {
      requestId,
      toolCallId: call.id,
      tool: tool.name,
      summary: approvalRequest.summary,
      risk: tool.risk,
    });

    let decision: ApprovalDecision = "deny";
    let outcome: "allow" | "deny" | "unavailable" | "error" | "invalid" = "allow";
    let failure: string | undefined;
    if (request.approve === undefined) {
      outcome = "unavailable";
    } else {
      try {
        const read = readDecision(await request.approve(approvalRequest, signal));
        if (read.invalid) {
          outcome = "invalid";
          decision = "deny";
        } else {
          decision = read.decision;
          outcome = decision === "deny" ? "deny" : "allow";
        }
      } catch (error) {
        outcome = "error";
        decision = "deny";
        failure = errorMessage(error);
      }
    }

    emitter.emit("permission_decision", { requestId, decision });
    if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };

    if (outcome === "deny") {
      return { result: makeErrorResult("approval_denied", `tool "${tool.name}" was denied by the approver.`), aborted: false };
    }
    if (outcome === "unavailable") {
      return {
        result: makeErrorResult("approval_unavailable", `tool "${tool.name}" requires approval, but no approval callback is configured.`),
        aborted: false,
      };
    }
    if (outcome === "error") {
      return {
        result: makeErrorResult("approval_error", `tool "${tool.name}" was denied because the approval callback failed: ${failure}`),
        aborted: false,
      };
    }
    if (outcome === "invalid") {
      return {
        result: makeErrorResult("invalid_approval_decision", `tool "${tool.name}" was denied because the approval callback returned an invalid decision.`),
        aborted: false,
      };
    }
  }

  if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };
  try {
    const raw = await tool.execute(parsed.value, { workspaceRoot, signal });
    if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };
    const result = normaliseToolResult(raw);
    if (result === undefined) {
      return {
        result: makeErrorResult("invalid_tool_result", `tool "${tool.name}" returned an invalid result.`),
        aborted: false,
      };
    }
    return { result, aborted: false };
  } catch (error) {
    if (signal.aborted) return { result: makeAbortedResult(tool.name), aborted: true };
    return {
      result: makeErrorResult("tool_error", `tool "${tool.name}" failed: ${errorMessage(error)}`),
      aborted: false,
    };
  }
}

/**
 * Run one stateless turn. Every external dependency is supplied in the
 * request; this module imports no session, storage, config or CLI code.
 */
export async function runTurn(request: AgentTurnRequest): Promise<AgentRunResult> {
  validateRequest(request);

  const clock = request.clock ?? Date.now;
  const idGenerator = request.idGenerator ?? randomUUID;
  const runId = idGenerator();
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
  const tools = [...request.tools];
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const specs = toToolSpecs(tools);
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
        ...(supportsTools && specs.length > 0 ? { tools: specs } : {}),
      };
      const response = await client.chat(chatRequest, { signal });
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
        usage = addUsage(usage, (response as ChatResponse & { usage?: unknown }).usage);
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

        const tool = toolMap.get(call.name);
        const outcome: ToolOutcome =
          tool === undefined
            ? {
                result: makeErrorResult(
                  "unknown_tool",
                  `unknown tool "${call.name}". Available tools: ${tools.map((item) => item.name).join(", ") || "(none)"}.`,
                ),
                aborted: false,
              }
            : await executeTool(tool, call, request, signal, idGenerator, emitter, workspaceRoot);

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
