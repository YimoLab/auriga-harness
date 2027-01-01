/**
 * Session grant table (WBS 2.3).
 *
 * approveSession decisions become in-memory grants keyed by "tool + target
 * scope". A grant lives for the lifetime of one AgentSession instance: it is
 * never persisted through SessionStore, never shared with another session
 * (including a resumed one) and never consulted by the stateless runTurn
 * kernel. The kernel still emits paired permission_request /
 * permission_decision events for calls that a grant auto-allows.
 */
import path from "node:path";

export interface SessionGrant {
  readonly tool: string;
  readonly scope: string;
  readonly grantedAt: number;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

function pathScope(inputPath: string, workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot, inputPath);
  return path.sep === "/" ? resolved : resolved.split(path.sep).join("/");
}

/**
 * Target scope of one tool call inside the workspace:
 * - tools taking a string `path` (and list_dir with its default ".") use the
 *   lexically normalised absolute path;
 * - run_command uses program + args + shell, so a different argv or shell mode
 *   asks again while a different timeout_ms shares the same grant;
 * - every other tool falls back to the canonical JSON of all arguments.
 */
export function approvalScope(tool: string, args: Record<string, unknown>, workspaceRoot: string): string {
  if (typeof args.path === "string") return pathScope(args.path, workspaceRoot);
  if (tool === "list_dir") return pathScope(".", workspaceRoot);
  if (tool === "run_command" && typeof args.program === "string") {
    return canonicalJson({
      program: args.program,
      args: Array.isArray(args.args) ? args.args : [],
      shell: args.shell === true,
    });
  }
  return canonicalJson(args);
}

function grantKey(tool: string, scope: string): string {
  return `${tool}\u0000${scope}`;
}

/** In-memory "tool + target scope" grant table owned by one session instance. */
export class SessionGrantTable {
  private readonly entries = new Map<string, SessionGrant>();

  get size(): number {
    return this.entries.size;
  }

  has(tool: string, scope: string): boolean {
    return this.entries.has(grantKey(tool, scope));
  }

  /** Record a grant; an existing identical grant keeps its original grantedAt. */
  add(tool: string, scope: string, grantedAt: number): SessionGrant {
    const key = grantKey(tool, scope);
    const existing = this.entries.get(key);
    if (existing !== undefined) return { ...existing };
    const grant: SessionGrant = { tool, scope, grantedAt };
    this.entries.set(key, grant);
    return { ...grant };
  }

  /** Deterministic snapshot ordered by grantedAt, then tool, then scope. */
  list(): SessionGrant[] {
    return [...this.entries.values()]
      .sort((a, b) => a.grantedAt - b.grantedAt || a.tool.localeCompare(b.tool) || a.scope.localeCompare(b.scope))
      .map((grant) => ({ ...grant }));
  }

  revoke(tool: string, scope: string): boolean {
    return this.entries.delete(grantKey(tool, scope));
  }
}
