import type { LlmClient, Message, ToolCall } from "./types.ts";
import type { ToolRegistry } from "./tools.ts";

export interface AgentOptions {
  client: LlmClient;
  model: string;
  tools: ToolRegistry;
  systemPrompt: string;
  workspaceRoot: string;
  maxSteps?: number;
  emit?: (event: AgentEvent) => void;
}

export type AgentEvent =
  | { type: "assistant"; step: number; content: string; toolCalls: ToolCall[] }
  | { type: "tool_result"; step: number; call: ToolCall; result: string }
  | { type: "final"; step: number; content: string };

export class MaxStepsExceededError extends Error {}

export async function runAgent(options: AgentOptions, userInput: string): Promise<string> {
  const { client, model, tools, systemPrompt, workspaceRoot } = options;
  const maxSteps = options.maxSteps ?? 12;
  const emit = options.emit ?? (() => {});
  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userInput },
  ];
  const specs = tools.specs();

  for (let step = 1; step <= maxSteps; step += 1) {
    const response = await client.chat({ model, messages, tools: specs.length > 0 ? specs : undefined });
    const assistant: Message = { role: "assistant", content: response.content, toolCalls: response.toolCalls };
    messages.push(assistant);

    if (response.toolCalls.length === 0) {
      emit({ type: "final", step, content: response.content });
      return response.content;
    }

    emit({ type: "assistant", step, content: response.content, toolCalls: response.toolCalls });
    for (const call of response.toolCalls) {
      const result = await tools.execute(call.name, call.arguments, { workspaceRoot });
      emit({ type: "tool_result", step, call, result });
      messages.push({ role: "tool", toolCallId: call.id, content: result });
    }
  }

  throw new MaxStepsExceededError(`agent did not finish within ${maxSteps} step(s)`);
}
