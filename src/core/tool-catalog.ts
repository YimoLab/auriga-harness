/**
 * Tool catalog snapshot (WBS 1.4.5).
 *
 * runTurn builds one catalog at turn start and uses it for the whole turn, so
 * tools registered or mutated by the host afterwards cannot change the model
 * tool specs, the resolved definitions, or the available-tool list.
 */
import type { JsonSchema, ToolSpec } from "../types.ts";
import type { ToolDefinition, ToolResult } from "./contracts.ts";

export class ToolCatalog {
  private readonly snapshot: readonly ToolDefinition[];
  private readonly byName: ReadonlyMap<string, ToolDefinition>;
  private readonly toolSpecs: readonly ToolSpec[];

  constructor(tools: readonly ToolDefinition[]) {
    const seen = new Set<string>();
    for (const tool of tools) {
      if (seen.has(tool.name)) throw new TypeError(`duplicate tool name: ${tool.name}`);
      seen.add(tool.name);
    }
    this.snapshot = Object.freeze([...tools]);
    this.byName = new Map(this.snapshot.map((tool) => [tool.name, tool]));
    this.toolSpecs = Object.freeze(
      this.snapshot.map((tool) => ({
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters as JsonSchema,
        },
      })),
    );
  }

  get size(): number {
    return this.snapshot.length;
  }

  get(name: string): ToolDefinition | undefined {
    return this.byName.get(name);
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  names(): string[] {
    return this.snapshot.map((tool) => tool.name);
  }

  definitions(): ToolDefinition[] {
    return [...this.snapshot];
  }

  /** Fresh copy of the model-facing tool specs for one chat request. */
  specs(): ToolSpec[] {
    return this.toolSpecs.map((spec) => ({ ...spec, function: { ...spec.function } }));
  }

  unknownToolResult(name: string): ToolResult {
    const available = this.names().join(", ") || "(none)";
    return {
      content: `Error: unknown tool "${name}". Available tools: ${available}.`,
      isError: true,
      details: { code: "unknown_tool" },
    };
  }
}
