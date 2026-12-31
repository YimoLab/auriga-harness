import { runTurn } from "./core/turn.ts";
import type { AgentEvent as KernelEvent, LlmCapabilities, LlmClient as KernelLlmClient } from "./core/contracts.ts";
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

const LEGACY_CAPABILITIES: LlmCapabilities = {
  supportsTools: true,
  supportsStreaming: false,
  reportsUsage: false,
};

function isKernelClient(client: LlmClient): client is LlmClient & KernelLlmClient {
  const capabilities = (client as Partial<KernelLlmClient>).capabilities;
  return typeof capabilities === "object" && capabilities !== null;
}

function capabilitiesOf(client: LlmClient): LlmCapabilities {
  return isKernelClient(client) ? client.capabilities : LEGACY_CAPABILITIES;
}

/**
 * v0.1 convenience entry. Thin wrapper over runTurn(): it assembles the
 * initial messages, adapts the legacy client / ToolRegistry, maps kernel events
 * back to the old AgentEvent shape and turns budget exhaustion into
 * MaxStepsExceededError. New code should call runTurn() directly.
 */
export async function runAgent(options: AgentOptions, userInput: string): Promise<string> {
  const { client, model, tools, systemPrompt, workspaceRoot } = options;
  const maxSteps = options.maxSteps ?? 12;
  const emit = options.emit ?? (() => {});
  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userInput },
  ];

  let modelCalls = 0;
  const step = (): number => Math.max(1, modelCalls);
  const kernelClient: KernelLlmClient = {
    capabilities: capabilitiesOf(client),
    chat(request, callOptions) {
      modelCalls += 1;
      return isKernelClient(client) ? client.chat(request, callOptions) : client.chat(request);
    },
  };

  const pendingCalls = new Map<string, ToolCall>();
  let assistantText = "";
  const onKernelEvent = (event: KernelEvent): void => {
    if (event.type === "text_delta") {
      assistantText = event.text;
    } else if (event.type === "tool_call_start") {
      const call: ToolCall = { id: event.toolCallId, name: event.name, arguments: event.arguments };
      pendingCalls.set(call.id, call);
      emit({ type: "assistant", step: step(), content: assistantText, toolCalls: [call] });
      assistantText = "";
    } else if (event.type === "tool_result") {
      const call = pendingCalls.get(event.toolCallId) ?? { id: event.toolCallId, name: "unknown", arguments: "" };
      pendingCalls.delete(event.toolCallId);
      emit({ type: "tool_result", step: step(), call, result: event.result.content });
    }
  };

  const result = await runTurn({
    messages,
    model,
    client: kernelClient,
    tools: tools.definitions(),
    workspaceRoot,
    limits: { maxModelCalls: maxSteps },
    emit: onKernelEvent,
  });

  if (result.status === "completed") {
    emit({ type: "final", step: step(), content: result.finalText });
    return result.finalText;
  }
  if (result.status === "max_model_calls") {
    throw new MaxStepsExceededError(`agent did not finish within ${maxSteps} step(s)`);
  }
  if (result.status === "aborted") {
    throw new Error("agent run was aborted");
  }
  throw new Error(result.error?.message ?? `agent run failed with status ${result.status}`);
}
