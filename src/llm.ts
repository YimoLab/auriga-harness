import type { ChatRequest, ChatResponse, Message, ToolCall } from "./types.ts";
import type { LlmCallOptions, LlmCapabilities, LlmClient } from "./core/contracts.ts";
import { ProviderError, isRetryableHttpStatus } from "./core/errors.ts";

export interface OpenAiCompatOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  capabilities?: Partial<LlmCapabilities>;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…(${text.length - max} more chars)`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toWireMessage(message: Message): Record<string, unknown> {
  if (message.role === "assistant") {
    const wire: Record<string, unknown> = { role: "assistant", content: message.content ?? "" };
    if (message.toolCalls.length > 0) {
      wire.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    return wire;
  }
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  return { role: message.role, content: message.content };
}

function normalizeToolCall(raw: unknown, index: number): ToolCall {
  if (!isRecord(raw)) throw new Error(`tool_calls[${index}] is not an object`);
  const fn = raw.function;
  if (!isRecord(fn) || typeof fn.name !== "string" || fn.name === "") {
    throw new Error(`tool_calls[${index}].function.name is missing`);
  }
  const args = typeof fn.arguments === "string"
    ? fn.arguments
    : fn.arguments === undefined
      ? ""
      : JSON.stringify(fn.arguments);
  const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : `call_${index}`;
  return { id, name: fn.name, arguments: args };
}

function parseUsage(raw: unknown): ChatResponse["usage"] | undefined {
  if (!isRecord(raw)) return undefined;
  const input = raw.prompt_tokens ?? raw.inputTokens;
  const output = raw.completion_tokens ?? raw.outputTokens;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return undefined;
  return { inputTokens: input, outputTokens: output };
}

function errorName(error: unknown): string {
  return isRecord(error) && typeof error.name === "string" ? error.name : "";
}

export class OpenAiCompatClient implements LlmClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  readonly capabilities: LlmCapabilities;

  constructor(options: OpenAiCompatOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? "";
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.capabilities = {
      supportsTools: true,
      supportsStreaming: false,
      reportsUsage: true,
      ...options.capabilities,
    };
  }

  async chat(request: ChatRequest, options?: LlmCallOptions): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      stream: false,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const callerSignal = options?.signal;
    const signal = callerSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, callerSignal]);
    const transportError = (error: unknown): ProviderError => {
      if (callerSignal?.aborted) {
        return new ProviderError("LLM request was aborted by the caller", {
          kind: "aborted",
          code: "aborted",
          retryable: false,
          cause: error,
        });
      }
      if (timeoutSignal.aborted || errorName(error) === "TimeoutError") {
        return new ProviderError(`LLM request timed out after ${this.timeoutMs}ms`, {
          kind: "timeout",
          code: "timeout",
          retryable: true,
          cause: error,
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      return new ProviderError(`LLM request failed: ${detail}`, {
        kind: "network",
        code: "network_error",
        retryable: true,
        cause: error,
      });
    };

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw transportError(error);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      throw transportError(error);
    }

    if (!response.ok) {
      throw new ProviderError(`LLM request failed with HTTP ${response.status}: ${truncate(rawText, 800)}`, {
        kind: "http",
        code: `http_${response.status}`,
        retryable: isRetryableHttpStatus(response.status),
        status: response.status,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new ProviderError(`LLM returned invalid JSON: ${truncate(rawText, 300)}`, {
        kind: "parse",
        code: "invalid_json",
        retryable: false,
        cause: error,
      });
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
      throw new ProviderError(`LLM response is missing choices[0]: ${truncate(rawText, 300)}`, {
        kind: "parse",
        code: "invalid_response",
        retryable: false,
      });
    }
    const choice = parsed.choices[0];
    const message = isRecord(choice) ? choice.message : undefined;
    if (!isRecord(message)) {
      throw new ProviderError(`LLM response is missing choices[0].message: ${truncate(rawText, 300)}`, {
        kind: "parse",
        code: "invalid_response",
        retryable: false,
      });
    }

    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    let toolCalls: ToolCall[];
    try {
      toolCalls = rawCalls.map(normalizeToolCall);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ProviderError(`LLM response has invalid tool_calls: ${detail}`, {
        kind: "parse",
        code: "invalid_response",
        retryable: false,
        cause: error,
      });
    }
    const content = typeof message.content === "string" ? message.content : "";
    const usage = this.capabilities.reportsUsage ? parseUsage(parsed.usage) : undefined;
    return usage === undefined ? { content, toolCalls } : { content, toolCalls, usage };
  }
}
