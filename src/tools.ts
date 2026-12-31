import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile, readdir, realpath, stat, lstat, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import type { JsonSchema, ToolSpec } from "./types.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./core/contracts.ts";

export type { ToolDefinition, ToolExecutionContext, ToolResult, ToolRisk } from "./core/contracts.ts";

const MAX_READ_BYTES = 512 * 1024;
const MAX_READ_LINES = 500;
const MAX_DIR_ENTRIES = 200;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_COMMAND_OUTPUT_CHARS = 20_000;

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

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function requireBoolean(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`argument "${key}" must be a boolean`);
  return value;
}

/**
 * Resolve a write target inside the workspace. The parent directory goes
 * through realpath so a symlinked directory cannot escape the workspace, and
 * the final component itself must not be a symbolic link.
 */
async function resolveWritablePath(
  ctx: Pick<ToolExecutionContext, "workspaceRoot">,
  inputPath: string,
): Promise<string> {
  if (inputPath.trim() === "") throw new Error("path must not be empty");
  const root = await realpath(path.resolve(ctx.workspaceRoot));
  const candidate = path.resolve(root, inputPath);
  if (!isInside(root, candidate)) throw new Error(`path escapes the workspace: ${inputPath}`);
  const parent = path.dirname(candidate);
  if (!isInside(root, parent)) throw new Error(`path escapes the workspace: ${inputPath}`);
  let resolvedParent: string;
  try {
    resolvedParent = await realpath(parent);
  } catch (error) {
    if (isNotFoundError(error)) throw new Error(`parent directory does not exist: ${inputPath}`);
    throw error;
  }
  if (!isInside(root, resolvedParent)) throw new Error(`path escapes the workspace: ${inputPath}`);
  const target = path.join(resolvedParent, path.basename(candidate));
  let info: Stats | undefined;
  try {
    info = await lstat(target);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
  if (info !== undefined) {
    if (info.isSymbolicLink()) throw new Error(`refusing to write through symbolic link: ${inputPath}`);
    if (!info.isFile()) throw new Error(`not a regular file: ${inputPath}`);
  }
  return target;
}

export const writeFileTool: ToolDefinition = {
  name: "write_file",
  description:
    "Create or overwrite a UTF-8 text file inside the workspace. Requires approval. " +
    "Returns the number of bytes written.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      content: { type: "string", description: "Full file content to write." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolResult> {
    const relativePath = requireString(args, "path");
    const content = requireString(args, "content");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_WRITE_BYTES) {
      throw new Error(`content is too large (${bytes} bytes, limit ${MAX_WRITE_BYTES} bytes): ${relativePath}`);
    }
    const file = await resolveWritablePath(ctx, relativePath);
    await writeFile(file, content, "utf8");
    return {
      content: `wrote ${bytes} byte(s) to ${relativePath}`,
      isError: false,
      details: { path: relativePath, bytes },
    };
  },
};

export const editFileTool: ToolDefinition = {
  name: "edit_file",
  description:
    "Replace text inside a UTF-8 file in the workspace. Requires approval. By default old_string " +
    "must match exactly once; zero or multiple matches are errors. Pass replace_all: true to replace every match.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      old_string: { type: "string", minLength: 1, description: "Exact text to replace (must be non-empty)." },
      new_string: { type: "string", description: "Replacement text." },
      replace_all: {
        type: "boolean",
        description: "Replace every occurrence instead of requiring a unique match (default false).",
      },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolResult> {
    const relativePath = requireString(args, "path");
    const oldString = requireString(args, "old_string");
    const newString = requireString(args, "new_string");
    const replaceAll = requireBoolean(args, "replace_all", false);
    if (oldString === "") throw new Error('argument "old_string" must not be empty');

    const file = await resolveWritablePath(ctx, relativePath);
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`not a regular file: ${relativePath}`);
    if (info.size > MAX_WRITE_BYTES) {
      throw new Error(`file is too large (${info.size} bytes, limit ${MAX_WRITE_BYTES} bytes): ${relativePath}`);
    }
    const text = await readFile(file, "utf8");
    const occurrences = text.split(oldString).length - 1;
    if (occurrences === 0) throw new Error(`old_string was not found in ${relativePath}`);
    if (occurrences > 1 && !replaceAll) {
      throw new Error(
        `old_string matched ${occurrences} times in ${relativePath}; ` +
        "provide more context or pass replace_all: true to replace every match",
      );
    }
    const next = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString);
    const bytes = Buffer.byteLength(next, "utf8");
    if (bytes > MAX_WRITE_BYTES) {
      throw new Error(`edited file would be too large (${bytes} bytes, limit ${MAX_WRITE_BYTES} bytes): ${relativePath}`);
    }
    await writeFile(file, next, "utf8");
    const replacements = replaceAll ? occurrences : 1;
    return {
      content: `replaced ${replacements} occurrence(s) in ${relativePath}`,
      isError: false,
      details: { path: relativePath, replacements, bytes },
    };
  },
};

function appendOutput(state: { text: string; truncated: boolean }, chunk: string, maxChars: number): void {
  if (state.truncated) return;
  const remaining = maxChars - state.text.length;
  if (chunk.length <= remaining) {
    state.text += chunk;
    return;
  }
  if (remaining > 0) state.text += chunk.slice(0, remaining);
  state.truncated = true;
}

/** Kill a child process together with its descendants (Windows job via taskkill). */
function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export interface RunCommandToolOptions {
  /** Default timeout when the model does not pass timeout_ms (default 60 000 ms). */
  readonly defaultTimeoutMs?: number;
  /** Maximum characters kept for stdout and for stderr separately (default 20 000). */
  readonly maxOutputChars?: number;
}

export function createRunCommandTool(options: RunCommandToolOptions = {}): ToolDefinition {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxOutputChars = options.maxOutputChars ?? MAX_COMMAND_OUTPUT_CHARS;
  return {
    name: "run_command",
    description:
      "Run a program inside the workspace directory. This is a model-facing tool (not the auriga CLI). " +
      "By default the program is spawned directly without a shell (spawn(program, args)); set shell: true " +
      `only when pipes or redirection are needed. Requires approval. Timeout defaults to ${defaultTimeoutMs} ms ` +
      "(override with timeout_ms); stdout/stderr are truncated; returns exit code and both streams.",
    risk: "exec",
    parameters: {
      type: "object",
      properties: {
        program: { type: "string", description: "Executable to run (name on PATH or absolute path)." },
        args: { type: "array", items: { type: "string" }, description: "Argument vector (default [])." },
        shell: { type: "boolean", description: "Run through the platform shell for pipes/redirection (default false)." },
        timeout_ms: { type: "integer", minimum: 1, description: `Timeout in milliseconds (default ${defaultTimeoutMs}).` },
      },
      required: ["program"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<ToolResult> {
      const program = requireString(args, "program");
      if (program.trim() === "") throw new Error('argument "program" must not be empty');
      let commandArgs: string[] = [];
      if (args.args !== undefined) {
        if (!Array.isArray(args.args) || args.args.some((item) => typeof item !== "string")) {
          throw new Error('argument "args" must be an array of strings');
        }
        commandArgs = [...(args.args as string[])];
      }
      const useShell = requireBoolean(args, "shell", false);
      const timeoutMs = optionalPositiveInt(args, "timeout_ms", defaultTimeoutMs);
      const root = await realpath(path.resolve(ctx.workspaceRoot));

      return await new Promise<ToolResult>((resolve) => {
        let settled = false;
        let timedOut = false;
        const stdout = { text: "", truncated: false };
        const stderr = { text: "", truncated: false };

        const child = spawn(program, commandArgs, {
          cwd: root,
          shell: useShell,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);

        const onAbort = (): void => {
          killProcessTree(child);
        };
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });

        const cleanup = (): void => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
        };

        const finish = (exitCode: number | null, spawnError?: string): void => {
          if (settled) return;
          settled = true;
          cleanup();
          const truncated = stdout.truncated || stderr.truncated;
          const isError = spawnError !== undefined || timedOut || exitCode !== 0;
          const outSuffix = stdout.truncated ? `\n[truncated at ${maxOutputChars} characters]` : "";
          const errSuffix = stderr.truncated ? `\n[truncated at ${maxOutputChars} characters]` : "";
          const lines: string[] = [];
          if (spawnError !== undefined) lines.push(`failed to start command: ${spawnError}`);
          lines.push(`exit code: ${exitCode === null ? "(none)" : exitCode}${timedOut ? " (timed out)" : ""}`);
          lines.push(`stdout:\n${stdout.text}${outSuffix}`);
          lines.push(`stderr:\n${stderr.text}${errSuffix}`);
          resolve({
            content: lines.join("\n"),
            isError,
            details: {
              program,
              args: commandArgs,
              shell: useShell,
              exitCode,
              stdout: stdout.text,
              stderr: stderr.text,
              timedOut,
              truncated,
              ...(spawnError === undefined ? {} : { spawnError }),
            },
          });
        };

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => appendOutput(stdout, chunk, maxOutputChars));
        child.stderr?.on("data", (chunk: string) => appendOutput(stderr, chunk, maxOutputChars));
        child.on("error", (error) => finish(null, errorMessage(error)));
        child.on("close", (code) => finish(code));
      });
    },
  };
}

export const runCommandTool: ToolDefinition = createRunCommandTool();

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

/** All v0.2 built-in tools, including write / edit / exec tools that require approval. */
export function allBuiltinTools(options: RunCommandToolOptions = {}): ToolRegistry {
  return new ToolRegistry([readFileTool, listDirTool, writeFileTool, editFileTool, createRunCommandTool(options)]);
}
