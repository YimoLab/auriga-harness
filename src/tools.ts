import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { JsonSchema, ToolSpec } from "./types.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./core/contracts.ts";

export type { ToolDefinition, ToolExecutionContext, ToolResult, ToolRisk } from "./core/contracts.ts";

const MAX_READ_BYTES = 512 * 1024;
const MAX_READ_LINES = 500;
const MAX_DIR_ENTRIES = 200;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

async function resolveExisting(ctx: Pick<ToolExecutionContext, "workspaceRoot">, inputPath: string): Promise<string> {
  if (inputPath.trim() === "") throw new Error("path must not be empty");
  const root = await realpath(path.resolve(ctx.workspaceRoot));
  const target = await realpath(path.resolve(root, inputPath));
  if (!isInside(root, target)) throw new Error(`path escapes the workspace: ${inputPath}`);
  return target;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`argument "${key}" must be a string`);
  return value;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`argument "${key}" must be a positive integer`);
  }
  return value;
}

export const readFileTool: ToolDefinition = {
  name: "read_file",
  description:
    "Read a UTF-8 text file inside the workspace and return it with 1-based line numbers. " +
    "Use start_line/end_line to page through large files (at most 500 lines per call).",
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      start_line: { type: "integer", minimum: 1, description: "First line to return (1-based, default 1)." },
      end_line: { type: "integer", minimum: 1, description: "Last line to return, inclusive (default start_line + 199)." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolResult> {
    const relativePath = requireString(args, "path");
    const startLine = optionalPositiveInt(args, "start_line", 1);
    const requestedEnd = optionalPositiveInt(args, "end_line", startLine + 199);
    if (requestedEnd < startLine) throw new Error("end_line must be greater than or equal to start_line");
    const endLine = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

    const file = await resolveExisting(ctx, relativePath);
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`not a regular file: ${relativePath}`);
    if (info.size > MAX_READ_BYTES) {
      throw new Error(`file is too large (${info.size} bytes, limit ${MAX_READ_BYTES} bytes): ${relativePath}`);
    }

    const text = await readFile(file, "utf8");
    if (text === "") return { content: "[empty file]", isError: false };
    const lines = text.split(/\r?\n/);
    // A trailing newline terminates the last line; it does not start an extra empty line.
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    if (startLine > total) return { content: `[no content: file has ${total} line(s)]`, isError: false };

    const lastLine = Math.min(endLine, total);
    const slice = lines.slice(startLine - 1, lastLine);
    const body = slice.map((line, index) => `${startLine + index}\t${line}`).join("\n");
    const notes: string[] = [];
    if (lastLine < total) notes.push(`showing lines ${startLine}-${lastLine} of ${total}`);
    if (endLine < requestedEnd) notes.push(`window capped at ${MAX_READ_LINES} lines; request the next start_line`);
    return { content: notes.length > 0 ? `${body}\n[truncated: ${notes.join("; ")}]` : body, isError: false };
  },
};

export const listDirTool: ToolDefinition = {
  name: "list_dir",
  description: "List files and subdirectories of a directory inside the workspace (at most 200 entries).",
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory path relative to the workspace root (default \".\")." },
    },
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolResult> {
    const relativePath = args.path === undefined ? "." : requireString(args, "path");
    const dir = await resolveExisting(ctx, relativePath);
    const info = await stat(dir);
    if (!info.isDirectory()) throw new Error(`not a directory: ${relativePath}`);

    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length === 0) return { content: "(empty directory)", isError: false };
    const shown = entries.slice(0, MAX_DIR_ENTRIES).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    const suffix = entries.length > shown.length ? `\n[truncated: showing ${shown.length} of ${entries.length} entries]` : "";
    return { content: shown.join("\n") + suffix, isError: false };
  },
};

/** Legacy ToolContext shape accepted by ToolRegistry.execute(). */
export interface LegacyToolContext {
  workspaceRoot: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(tools: ToolDefinition[] = []) {
    for (const tool of tools) this.register(tool);
  }

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Fixed snapshot of the registered tools for one turn. */
  definitions(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as JsonSchema,
      },
    }));
  }

  /**
   * v0.1 string-returning facade used by runAgent compatibility tests and
   * existing embedders. New code should call ToolDefinition.execute() or go
   * through runTurn().
   */
  async execute(name: string, argumentsJson: string, ctx: LegacyToolContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `Error: unknown tool "${name}". Available tools: ${this.names().join(", ") || "(none)"}`;
    }
    let parsed: unknown;
    try {
      parsed = argumentsJson.trim() === "" ? {} : JSON.parse(argumentsJson);
    } catch (error) {
      return `Error: arguments for "${name}" are not valid JSON: ${errorMessage(error)}`;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return `Error: arguments for "${name}" must be a JSON object`;
    }
    const executionContext: ToolExecutionContext = {
      workspaceRoot: ctx.workspaceRoot,
      signal: ctx.signal ?? new AbortController().signal,
      ...(ctx.onProgress === undefined ? {} : { onProgress: ctx.onProgress }),
    };
    try {
      const result = await tool.execute(parsed as Record<string, unknown>, executionContext);
      return result.content;
    } catch (error) {
      return `Error: ${errorMessage(error)}`;
    }
  }
}

export function builtinTools(): ToolRegistry {
  return new ToolRegistry([readFileTool, listDirTool]);
}
