/**
 * Session storage contract (WBS 2.1).
 *
 * AgentSession owns history and delegates persistence to a replaceable
 * SessionStore. This module defines the store interface plus a reference
 * in-memory implementation; WBS 2.4 adds the append-only JSONL store.
 */
import type { Message, Usage } from "../core/contracts.ts";

export const SESSION_SCHEMA_VERSION = 1;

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
}

/** Replaceable persistence boundary for AgentSession. */
export interface SessionStore {
  load(sessionId: string): Promise<StoredSession | undefined>;
  save(session: StoredSession): Promise<void>;
}

export class SessionStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionStoreError";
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
