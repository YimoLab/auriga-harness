/**
 * Session storage contract (WBS 2.1).
 *
 * AgentSession owns history and delegates persistence to a replaceable
 * SessionStore. This module defines the store interface plus a reference
 * in-memory implementation; WBS 2.4 adds the append-only JSONL store.
 */
import type { ApprovalDecision, Message, ToolRisk, Usage } from "../core/contracts.ts";

export const SESSION_SCHEMA_VERSION = 1;

/** Permission decision persisted as a key session event (WBS 2.3 / 2.4). */
export interface PermissionDecisionEvent {
  readonly type: "permission_decision";
  readonly ts: number;
  readonly runId?: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly risk: ToolRisk;
  readonly summary: string;
  readonly decision: ApprovalDecision;
}

/** Compaction record reserved for layer 1 / layer 2 compression (WBS 3.5). */
export interface CompactionEvent {
  readonly type: "compaction";
  readonly ts: number;
  readonly runId?: string;
  readonly layer?: 1 | 2;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly summary?: string;
  readonly details?: unknown;
}

export type SessionEventRecord = PermissionDecisionEvent | CompactionEvent;

/** Full session snapshot persisted between turns. */
export interface StoredSession {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly systemPrompt: string;
  readonly model: string;
  /** Conversation history without the system message. */
  readonly messages: readonly Message[];
  readonly usage?: Usage;
  /** Key events (permission decisions, compactions) in append order. */
  readonly events?: readonly SessionEventRecord[];
}

/** Replaceable persistence boundary for AgentSession. */
export interface SessionStore {
  load(sessionId: string): Promise<StoredSession | undefined>;
  save(session: StoredSession): Promise<void>;
}

export class SessionStoreError extends Error {
  /** Optional machine-readable marker for fatal file-level errors. */
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "SessionStoreError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isUsage(value: unknown): value is Usage {
  return (
    isRecord(value) &&
    isFiniteNumber(value.inputTokens) &&
    isFiniteNumber(value.outputTokens) &&
    value.inputTokens >= 0 &&
    value.outputTokens >= 0
  );
}

export function isStoredMessage(value: unknown): value is Message {
  if (!isRecord(value) || typeof value.role !== "string") return false;
  switch (value.role) {
    case "system":
    case "user":
      return typeof value.content === "string";
    case "assistant":
      return (
        typeof value.content === "string" &&
        Array.isArray(value.toolCalls) &&
        value.toolCalls.every(
          (call) =>
            isRecord(call) &&
            typeof call.id === "string" &&
            typeof call.name === "string" &&
            typeof call.arguments === "string",
        )
      );
    case "tool":
      return typeof value.toolCallId === "string" && typeof value.content === "string";
    default:
      return false;
  }
}

export function isSessionEventRecord(value: unknown): value is SessionEventRecord {
  if (!isRecord(value) || typeof value.type !== "string" || !isFiniteNumber(value.ts)) return false;
  if (value.runId !== undefined && typeof value.runId !== "string") return false;
  if (value.type === "permission_decision") {
    return (
      typeof value.requestId === "string" &&
      typeof value.toolCallId === "string" &&
      typeof value.tool === "string" &&
      (value.risk === "read" || value.risk === "write" || value.risk === "exec") &&
      typeof value.summary === "string" &&
      (value.decision === "deny" || value.decision === "allow_once" || value.decision === "allow_session")
    );
  }
  if (value.type === "compaction") {
    if (value.layer !== undefined && value.layer !== 1 && value.layer !== 2) return false;
    if (value.beforeTokens !== undefined && !isFiniteNumber(value.beforeTokens)) return false;
    if (value.afterTokens !== undefined && !isFiniteNumber(value.afterTokens)) return false;
    if (value.summary !== undefined && typeof value.summary !== "string") return false;
    return true;
  }
  return false;
}

export function validateStoredSession(stored: StoredSession, requestedId: string): void {
  if (!isRecord(stored)) {
    throw new SessionStoreError(`stored session "${requestedId}" is not an object`);
  }
  if (stored.sessionId !== requestedId) {
    throw new SessionStoreError(`stored session "${requestedId}" has a mismatched sessionId`);
  }
  if (typeof stored.model !== "string" || stored.model.trim() === "") {
    throw new SessionStoreError(`stored session "${requestedId}" has no model`);
  }
  if (typeof stored.systemPrompt !== "string") {
    throw new SessionStoreError(`stored session "${requestedId}" has a malformed system prompt`);
  }
  if (!Array.isArray(stored.messages)) {
    throw new SessionStoreError(`stored session "${requestedId}" has malformed messages`);
  }
  for (const message of stored.messages) {
    if (!isStoredMessage(message)) {
      throw new SessionStoreError(`stored session "${requestedId}" contains a malformed message`);
    }
  }
  if (stored.usage !== undefined && !isUsage(stored.usage)) {
    throw new SessionStoreError(`stored session "${requestedId}" has a malformed usage`);
  }
  if (stored.events !== undefined) {
    if (!Array.isArray(stored.events)) {
      throw new SessionStoreError(`stored session "${requestedId}" has malformed events`);
    }
    for (const event of stored.events) {
      if (!isSessionEventRecord(event)) {
        throw new SessionStoreError(`stored session "${requestedId}" contains a malformed event`);
      }
    }
  }
}

/** Reference store: deep-copies on save and load so stored state cannot be mutated. */
export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, StoredSession>();

  async load(sessionId: string): Promise<StoredSession | undefined> {
    const stored = this.sessions.get(sessionId);
    return stored === undefined ? undefined : structuredClone(stored);
  }

  async save(session: StoredSession): Promise<void> {
    this.sessions.set(session.sessionId, structuredClone(session));
  }
}
