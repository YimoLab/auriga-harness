export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string;
  toolCalls: ToolCall[];
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  content: string;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: ToolSpec[];
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  /** Token usage reported by the provider; present only when the provider returns it. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

/** v0.1 client shape kept for runAgent compatibility; new code uses the kernel LlmClient. */
export interface LlmClient {
  chat(request: ChatRequest): Promise<ChatResponse>;
}
