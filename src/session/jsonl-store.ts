/**
 * Append-only JSONL SessionStore (WBS 2.4).
 *
 * One session is one file: <directory>/<sessionId>.jsonl. The first line is a
 * header record carrying schemaVersion and sessionId; afterwards message
 * records, key event records (permission decisions, compactions) and usage
 * records are appended. A save that only extends the stored history appends
 * new lines; a save that rewrites or shortens history (for example after a
 * compaction) atomically replaces the file through a temp file + rename.
 *
 * Load policy:
 * - a partial or corrupt trailing line is dropped and the file is repaired
 *   (truncated back to the last valid record, or terminated with a newline);
 * - corruption before the last line, a missing/invalid header or an
 *   unsupported schemaVersion is fatal and raises SessionStoreError.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message, Usage } from "../core/contracts.ts";
import {
  SESSION_SCHEMA_VERSION,
  SessionStoreError,
  isSessionEventRecord,
  isStoredMessage,
  isUsage,
  validateStoredSession,
} from "./store.ts";
import type { SessionEventRecord, SessionStore, StoredSession } from "./store.ts";

export interface JsonlSessionStoreOptions {
  /** Directory that holds one <sessionId>.jsonl file per session. */
  readonly directory: string;
}

/** Diagnostic recorded when load() repaired a corrupt or partial tail. */
export interface JsonlTailRepair {
  readonly sessionId: string;
  readonly droppedBytes: number;
}

interface HeaderRecord {
  readonly type: "header";
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly systemPrompt: string;
  readonly model: string;
}

interface MessageRecord {
  readonly type: "message";
  readonly ts: number;
  readonly message: Message;
}

interface EventRecord {
  readonly type: "event";
  readonly ts: number;
  readonly event: SessionEventRecord;
}

interface UsageRecord {
  readonly type: "usage";
  readonly ts: number;
  readonly usage: Usage;
}

type JsonlRecord = HeaderRecord | MessageRecord | EventRecord | UsageRecord;

interface PersistedState {
  readonly header: HeaderRecord;
  messages: Message[];
  events: SessionEventRecord[];
  usage?: Usage;
  updatedAt: number;
}

interface NormalizedSnapshot {
  readonly sessionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly systemPrompt: string;
  readonly model: string;
  readonly messages: readonly Message[];
  readonly events: readonly SessionEventRecord[];
  readonly usage?: Usage;
}

interface ParsedJsonl {
  readonly state: PersistedState;
  readonly keptChars: number;
  readonly needsNewline: boolean;
  readonly repaired: boolean;
  readonly droppedBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertSessionId(sessionId: string): void {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string");
  }
  if (
    sessionId !== sessionId.trim() ||
    /[\\/:\u0000-\u001f<>"/|?*]/.test(sessionId) ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("..")
  ) {
    throw new SessionStoreError(`invalid session id "${sessionId}" for the JSONL store`);
  }
}

function cloneMessage(message: Message): Message {
  switch (message.role) {
    case "assistant":
      return { role: "assistant", content: message.content, toolCalls: message.toolCalls.map((call) => ({ ...call })) };
    case "tool":
      return { role: "tool", toolCallId: message.toolCallId, content: message.content };
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    default:
      throw new TypeError("unsupported message role");
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameUsage(a: Usage | undefined, b: Usage | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens;
}

function parseHeader(value: unknown, filePath: string): HeaderRecord {
  if (!isRecord(value) || value.type !== "header") {
    throw new SessionStoreError(`JSONL session file "${filePath}" does not start with a valid header record`);
  }
  if (typeof value.schemaVersion !== "number" || !Number.isFinite(value.schemaVersion)) {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header schemaVersion`);
  }
  if (value.schemaVersion !== SESSION_SCHEMA_VERSION) {
    throw new SessionStoreError(
      `session file "${filePath}" uses unsupported schemaVersion ${String(value.schemaVersion)}; ` +
        `expected ${SESSION_SCHEMA_VERSION}`,
    );
  }
  if (typeof value.sessionId !== "string" || value.sessionId === "") {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header sessionId`);
  }
  if (!isFiniteNumber(value.createdAt)) {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header createdAt`);
  }
  const updatedAt = value.updatedAt === undefined ? value.createdAt : value.updatedAt;
  if (!isFiniteNumber(updatedAt)) {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header updatedAt`);
  }
  if (typeof value.systemPrompt !== "string") {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header systemPrompt`);
  }
  if (typeof value.model !== "string" || value.model.trim() === "") {
    throw new SessionStoreError(`JSONL session file "${filePath}" has a malformed header model`);
  }
  return {
    type: "header",
    schemaVersion: value.schemaVersion,
    sessionId: value.sessionId,
    createdAt: value.createdAt,
    updatedAt,
    systemPrompt: value.systemPrompt,
    model: value.model,
  };
}

function parseRecord(value: unknown): MessageRecord | EventRecord | UsageRecord | undefined {
  if (!isRecord(value) || typeof value.type !== "string" || !isFiniteNumber(value.ts)) return undefined;
  switch (value.type) {
    case "message":
      return isStoredMessage(value.message) ? { type: "message", ts: value.ts, message: value.message } : undefined;
    case "event":
      return isSessionEventRecord(value.event) ? { type: "event", ts: value.ts, event: value.event } : undefined;
    case "usage":
      return isUsage(value.usage) ? { type: "usage", ts: value.ts, usage: value.usage } : undefined;
    default:
      return undefined;
  }
}

function applyRecord(state: PersistedState, record: MessageRecord | EventRecord | UsageRecord): void {
  if (record.ts > state.updatedAt) state.updatedAt = record.ts;
  switch (record.type) {
    case "message":
      state.messages.push(cloneMessage(record.message));
      return;
    case "event":
      state.events.push(structuredClone(record.event));
      return;
    case "usage":
      state.usage = { ...record.usage };
      return;
  }
}

function parseJsonl(raw: string, filePath: string, expectedSessionId: string): ParsedJsonl {
  if (raw.length === 0) {
    throw new SessionStoreError(`JSONL session file "${filePath}" is empty`);
  }
  const lines: Array<{ text: string; start: number; end: number; hasNewline: boolean }> = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const nl = raw.indexOf("\n", cursor);
    if (nl === -1) {
      lines.push({ text: raw.slice(cursor), start: cursor, end: raw.length, hasNewline: false });
      cursor = raw.length;
    } else {
      lines.push({ text: raw.slice(cursor, nl), start: cursor, end: nl + 1, hasNewline: true });
      cursor = nl + 1;
    }
  }

  let state: PersistedState | undefined;
  let keptChars = 0;
  let needsNewline = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isLast = i === lines.length - 1;
    const text = line.text.endsWith("\r") ? line.text.slice(0, -1) : line.text;
    if (text.trim() === "") {
      keptChars = line.end;
      continue;
    }
    let value: unknown = undefined;
    let parseOk = true;
    try {
      value = JSON.parse(text);
    } catch {
      parseOk = false;
    }

    if (state === undefined) {
      if (!parseOk) {
        throw new SessionStoreError(`JSONL session file "${filePath}" does not start with a valid header record`);
      }
      const header = parseHeader(value, filePath);
      if (header.sessionId !== expectedSessionId) {
        throw new SessionStoreError(`stored session "${expectedSessionId}" has a mismatched sessionId`);
      }
      state = { header, messages: [], events: [], updatedAt: header.updatedAt };
      keptChars = line.end;
      if (!line.hasNewline) needsNewline = true;
      continue;
    }

    if (parseOk && isRecord(value) && value.type === "header") {
      throw new SessionStoreError(`JSONL session file "${filePath}" contains a duplicate header at line ${i + 1}`);
    }
    const record = parseOk ? parseRecord(value) : undefined;
    if (record === undefined) {
      if (isLast) break;
      throw new SessionStoreError(
        `JSONL session file "${filePath}" is corrupted at line ${i + 1}: ${parseOk ? "invalid record" : "invalid JSON"}`,
      );
    }
    applyRecord(state, record);
    keptChars = line.end;
    if (!line.hasNewline) needsNewline = true;
  }

  if (state === undefined) {
    throw new SessionStoreError(`JSONL session file "${filePath}" does not start with a valid header record`);
  }
  const droppedBytes = Buffer.byteLength(raw.slice(keptChars), "utf8");
  return {
    state,
    keptChars,
    needsNewline,
    repaired: droppedBytes > 0 || needsNewline,
    droppedBytes,
  };
}

function toStoredSession(state: PersistedState): StoredSession {
  return {
    schemaVersion: state.header.schemaVersion,
    sessionId: state.header.sessionId,
    createdAt: state.header.createdAt,
    updatedAt: state.updatedAt,
    systemPrompt: state.header.systemPrompt,
    model: state.header.model,
    messages: state.messages.map(cloneMessage),
    ...(state.usage === undefined ? {} : { usage: { ...state.usage } }),
    ...(state.events.length === 0 ? {} : { events: state.events.map((event) => structuredClone(event)) }),
  };
}

function normalizeSnapshot(session: StoredSession): NormalizedSnapshot {
  return {
    sessionId: session.sessionId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    systemPrompt: session.systemPrompt,
    model: session.model,
    messages: session.messages,
    events: session.events ?? [],
    ...(session.usage === undefined ? {} : { usage: session.usage }),
  };
}

function stateFromSnapshot(snapshot: NormalizedSnapshot): PersistedState {
  return {
    header: {
      type: "header",
      schemaVersion: SESSION_SCHEMA_VERSION,
      sessionId: snapshot.sessionId,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      systemPrompt: snapshot.systemPrompt,
      model: snapshot.model,
    },
    messages: snapshot.messages.map(cloneMessage),
    events: snapshot.events.map((event) => structuredClone(event)),
    ...(snapshot.usage === undefined ? {} : { usage: { ...snapshot.usage } }),
    updatedAt: snapshot.updatedAt,
  };
}

function canAppend(state: PersistedState, snapshot: NormalizedSnapshot): boolean {
  if (
    state.header.schemaVersion !== SESSION_SCHEMA_VERSION ||
    state.header.createdAt !== snapshot.createdAt ||
    state.header.systemPrompt !== snapshot.systemPrompt ||
    state.header.model !== snapshot.model
  ) {
    return false;
  }
  if (state.usage !== undefined && snapshot.usage === undefined) return false;
  if (snapshot.messages.length < state.messages.length) return false;
  for (let i = 0; i < state.messages.length; i++) {
    if (!sameJson(state.messages[i], snapshot.messages[i])) return false;
  }
  if (snapshot.events.length < state.events.length) return false;
  for (let i = 0; i < state.events.length; i++) {
    if (!sameJson(state.events[i], snapshot.events[i])) return false;
  }
  return true;
}

/** Append-only JSONL session store; one <sessionId>.jsonl file per session. */
export class JsonlSessionStore implements SessionStore {
  private readonly directory: string;
  private readonly states = new Map<string, PersistedState>();
  private readonly repairs = new Map<string, JsonlTailRepair>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: JsonlSessionStoreOptions) {
    if (!isRecord(options) || typeof options.directory !== "string" || options.directory.trim() === "") {
      throw new TypeError("directory must be a non-empty string");
    }
    this.directory = path.resolve(options.directory);
  }

  get directoryPath(): string {
    return this.directory;
  }

  /** Tail repair performed during the most recent load of this session, if any. */
  repairFor(sessionId: string): JsonlTailRepair | undefined {
    const repair = this.repairs.get(sessionId);
    return repair === undefined ? undefined : { ...repair };
  }

  async load(sessionId: string): Promise<StoredSession | undefined> {
    assertSessionId(sessionId);
    return this.enqueue(sessionId, async () => {
      const filePath = this.filePath(sessionId);
      const state = await this.readState(sessionId, filePath);
      if (state === undefined) {
        this.states.delete(sessionId);
        this.repairs.delete(sessionId);
        return undefined;
      }
      this.states.set(sessionId, state);
      return toStoredSession(state);
    });
  }

  async save(session: StoredSession): Promise<void> {
    assertSessionId(session.sessionId);
    if (session.schemaVersion !== SESSION_SCHEMA_VERSION) {
      throw new SessionStoreError(
        `session "${session.sessionId}" uses unsupported schemaVersion ${String(session.schemaVersion)}; ` +
          `expected ${SESSION_SCHEMA_VERSION}`,
      );
    }
    validateStoredSession(session, session.sessionId);
    const snapshot = normalizeSnapshot(session);
    await this.enqueue(session.sessionId, async () => {
      const filePath = this.filePath(session.sessionId);
      let state = this.states.get(session.sessionId);
      if (state === undefined) state = await this.readState(session.sessionId, filePath);
      if (state === undefined || !canAppend(state, snapshot)) {
        await this.writeSnapshot(filePath, snapshot);
      } else {
        await this.appendChanges(filePath, state, snapshot);
      }
      this.states.set(session.sessionId, stateFromSnapshot(snapshot));
      this.repairs.delete(session.sessionId);
    });
  }

  private filePath(sessionId: string): string {
    return path.join(this.directory, `${sessionId}.jsonl`);
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  private async readState(sessionId: string, filePath: string): Promise<PersistedState | undefined> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new SessionStoreError(`failed to read session file "${filePath}": ${errorMessage(error)}`);
    }
    const parsed = parseJsonl(raw, filePath, sessionId);
    await this.repairFile(filePath, raw, parsed, sessionId);
    return parsed.state;
  }

  private async repairFile(
    filePath: string,
    raw: string,
    parsed: ParsedJsonl,
    sessionId: string,
  ): Promise<void> {
    if (!parsed.repaired) {
      this.repairs.delete(sessionId);
      return;
    }
    const keptBytes = Buffer.byteLength(raw.slice(0, parsed.keptChars), "utf8");
    try {
      if (parsed.droppedBytes > 0) await truncate(filePath, keptBytes);
      if (parsed.needsNewline) await appendFile(filePath, "\n", "utf8");
    } catch (error) {
      throw new SessionStoreError(`failed to repair session file "${filePath}": ${errorMessage(error)}`);
    }
    this.repairs.set(sessionId, { sessionId, droppedBytes: parsed.droppedBytes });
  }

  private async appendChanges(
    filePath: string,
    state: PersistedState,
    snapshot: NormalizedSnapshot,
  ): Promise<void> {
    const records: JsonlRecord[] = [];
    for (let i = state.messages.length; i < snapshot.messages.length; i++) {
      records.push({ type: "message", ts: snapshot.updatedAt, message: cloneMessage(snapshot.messages[i]!) });
    }
    for (let i = state.events.length; i < snapshot.events.length; i++) {
      const event = snapshot.events[i]!;
      records.push({ type: "event", ts: event.ts, event: structuredClone(event) });
    }
    if (!sameUsage(state.usage, snapshot.usage) && snapshot.usage !== undefined) {
      records.push({ type: "usage", ts: snapshot.updatedAt, usage: { ...snapshot.usage } });
    }
    if (records.length === 0) return;

    const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    let previousSize: number | undefined;
    try {
      previousSize = (await stat(filePath)).size;
    } catch {
      previousSize = undefined;
    }
    try {
      await appendFile(filePath, payload, "utf8");
    } catch (error) {
      if (previousSize !== undefined) {
        try {
          await truncate(filePath, previousSize);
        } catch {
          // Best effort: a partially appended tail is dropped by the next load.
        }
      }
      throw new SessionStoreError(`failed to append to session file "${filePath}": ${errorMessage(error)}`);
    }
  }

  private async writeSnapshot(filePath: string, snapshot: NormalizedSnapshot): Promise<void> {
    const header: HeaderRecord = {
      type: "header",
      schemaVersion: SESSION_SCHEMA_VERSION,
      sessionId: snapshot.sessionId,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      systemPrompt: snapshot.systemPrompt,
      model: snapshot.model,
    };
    const records: JsonlRecord[] = [header];
    for (const message of snapshot.messages) {
      records.push({ type: "message", ts: snapshot.updatedAt, message: cloneMessage(message) });
    }
    for (const event of snapshot.events) {
      records.push({ type: "event", ts: event.ts, event: structuredClone(event) });
    }
    if (snapshot.usage !== undefined) {
      records.push({ type: "usage", ts: snapshot.updatedAt, usage: { ...snapshot.usage } });
    }
    const content = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.directory, { recursive: true });
      await writeFile(tempPath, content, "utf8");
      await rename(tempPath, filePath);
    } catch (error) {
      try {
        await rm(tempPath, { force: true });
      } catch {
        // Ignore cleanup failures; the temp file is never the session file.
      }
      throw new SessionStoreError(`failed to write session file "${filePath}": ${errorMessage(error)}`);
    }
  }
}
