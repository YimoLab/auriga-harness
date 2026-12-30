import type { ChatRequest, ChatResponse, LlmClient, Message, ToolCall } from "./types.ts";
import { errorMessage } from "./tools.ts";

export interface OpenAiCompatOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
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

export class OpenAiCompatClient implements LlmClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? "";
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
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

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`LLM request failed: ${errorMessage(error)}`);
    }

    const rawText = await response.text();
    if (!response.ok) {
      throw new Error(`LLM request failed with HTTP ${response.status}: ${truncate(rawText, 800)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`LLM returned invalid JSON: ${truncate(rawText, 300)}`);
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
      throw new Error(`LLM response is missing choices[0]: ${truncate(rawText, 300)}`);
    }
    const choice = parsed.choices[0];
    const message = isRecord(choice) ? choice.message : undefined;
    if (!isRecord(message)) throw new Error(`LLM response is missing choices[0].message: ${truncate(rawText, 300)}`);

    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls = rawCalls.map(normalizeToolCall);
    const content = typeof message.content === "string" ? message.content : "";
    return { content, toolCalls };
  }
}
