/**
 * AgentSession (WBS 2.1 / 2.2 / 2.3).
 *
 * Stateful conversation layer composed on top of the stateless runTurn
 * kernel. The session owns message history, system prompt, the serial turn
 * queue, active-run state and the in-memory approval grant table, and
 * persists snapshots through a replaceable SessionStore. The kernel never
 * imports this module.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AgentEvent,
  AgentRunResult,
  ApprovalCallback,
  Clock,
  EventSink,
  IdGenerator,
  LlmClient,
  Message,
  RunLimits,
  ToolDefinition,
  Usage,
} from "../core/contracts.ts";
import { runTurn } from "../core/turn.ts";
import { SESSION_SCHEMA_VERSION, SessionStoreError } from "./store.ts";
import type { SessionStore, StoredSession } from "./store.ts";
import { SessionGrantTable, approvalScope } from "./grants.ts";
import type { SessionGrant } from "./grants.ts";

export interface AgentSessionOptions {
  readonly client: LlmClient;
  readonly tools: readonly ToolDefinition[];
  readonly model: string;
  readonly systemPrompt?: string;
  readonly workspaceRoot?: string;
  /**
   * Host approval callback for gated tools. Returning "allow_session" records
   * a grant for this session instance; later calls with the same tool and
   * target scope are auto-allowed without invoking the callback again.
   */
  readonly approve?: ApprovalCallback;
  readonly emit?: EventSink;
  readonly limits?: RunLimits;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly store?: SessionStore;
  /** Explicit session id; generated through idGenerator() when omitted. */
  readonly sessionId?: string;
}

export interface ResumeAgentSessionOptions {
  readonly client: LlmClient;
  readonly tools: readonly ToolDefinition[];
  readonly workspaceRoot?: string;
  readonly approve?: ApprovalCallback;
  readonly emit?: EventSink;
  readonly limits?: RunLimits;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly store: SessionStore;
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`session "${sessionId}" was not found in the session store`);
    this.name = "SessionNotFoundError";
  }
}

interface InternalSessionOptions extends AgentSessionOptions {
  readonly sessionId: string;
  readonly systemPrompt: string;
  readonly initialMessages: readonly Message[];
  readonly createdAt: number;
  readonly updatedAt?: number;
  readonly usage?: Usage;
}

interface PendingTurn {
  readonly content: string;
  readonly resolve: (result: AgentRunResult) => void;
  readonly reject: (error: unknown) => void;
}

/** One scheduled run: the run id is reserved before runTurn starts. */
interface ActiveRun {
  readonly runId: string;
  readonly controller: AbortController;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateClientAndTools(options: { client: LlmClient; tools: readonly ToolDefinition[] }): void {
  if (!options.client || typeof options.client.chat !== "function") {
    throw new TypeError("client must provide chat()");
  }
  if (!Array.isArray(options.tools)) {
    throw new TypeError("tools must be an array");
  }
}

function isStoredMessage(value: unknown): value is Message {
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

function validateStoredSession(stored: StoredSession, requestedId: string): void {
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

function accumulateUsage(current: Usage | undefined, extra: Usage | undefined): Usage | undefined {
  if (extra === undefined) return current;
  return {
    inputTokens: (current?.inputTokens ?? 0) + extra.inputTokens,
    outputTokens: (current?.outputTokens ?? 0) + extra.outputTokens,
  };
}

/**
 * A conversation container around runTurn. Sends are processed one at a time
 * in submission order; messages submitted while a run is active wait in the
 * queue and run after the current turn settles.
 */
export class AgentSession {
  readonly sessionId: string;
  private readonly client: LlmClient;
  private readonly tools: readonly ToolDefinition[];
  private readonly modelValue: string;
  private readonly systemPromptValue: string;
  private readonly workspaceRoot?: string;
  private readonly approve?: ApprovalCallback;
  private readonly sink?: EventSink;
  private readonly limits?: RunLimits;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;
  private readonly store?: SessionStore;
  private readonly createdAt: number;
  private updatedAt: number;
  private history: Message[];
  private usageValue?: Usage;
  private readonly pending: PendingTurn[] = [];
  private active?: ActiveRun;
  private pumping = false;
  private readonly grantTable = new SessionGrantTable();

  private constructor(options: InternalSessionOptions) {
    this.sessionId = options.sessionId;
    this.client = options.client;
    this.tools = [...options.tools];
    this.modelValue = options.model;
    this.systemPromptValue = options.systemPrompt;
    this.workspaceRoot = options.workspaceRoot;
    this.sink = options.emit;
    this.limits = options.limits;
    this.clock = options.clock ?? Date.now;
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.approve = this.wrapApproval(options.approve);
    this.store = options.store;
    this.createdAt = options.createdAt;
    this.updatedAt = options.updatedAt ?? options.createdAt;
    this.history = options.initialMessages.map(cloneMessage);
    this.usageValue = options.usage === undefined ? undefined : { ...options.usage };
  }

  /** Create a fresh session. Generates sessionId through idGenerator() when omitted. */
  static create(options: AgentSessionOptions): AgentSession {
    validateClientAndTools(options);
    if (typeof options.model !== "string" || options.model.trim() === "") {
      throw new TypeError("model must be a non-empty string");
    }
    if (options.sessionId !== undefined && options.sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string when provided");
    }
    const clock = options.clock ?? Date.now;
    const idGenerator = options.idGenerator ?? randomUUID;
    return new AgentSession({
      ...options,
      sessionId: options.sessionId ?? idGenerator(),
      systemPrompt: options.systemPrompt ?? "",
      initialMessages: [],
      createdAt: clock(),
    });
  }

  /** Load a stored session and rehydrate history, prompt, model and usage. */
  static async resume(sessionId: string, options: ResumeAgentSessionOptions): Promise<AgentSession> {
    validateClientAndTools(options);
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string");
    }
    const stored = await options.store.load(sessionId);
    if (stored === undefined) throw new SessionNotFoundError(sessionId);
    if (stored.schemaVersion !== SESSION_SCHEMA_VERSION) {
      throw new SessionStoreError(
        `session "${sessionId}" uses unsupported schemaVersion ${String(stored.schemaVersion)}; ` +
          `expected ${SESSION_SCHEMA_VERSION}`,
      );
    }
    validateStoredSession(stored, sessionId);
    return new AgentSession({
      ...options,
      sessionId: stored.sessionId,
      model: stored.model,
      systemPrompt: stored.systemPrompt,
      initialMessages: stored.messages,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      usage: stored.usage,
    });
  }

  get model(): string {
    return this.modelValue;
  }

  get systemPrompt(): string {
    return this.systemPromptValue;
  }

  /** Snapshot of the conversation history without the system message. */
  get messages(): readonly Message[] {
    return this.history.map(cloneMessage);
  }

  get usage(): Usage | undefined {
    return this.usageValue === undefined ? undefined : { ...this.usageValue };
  }

  get isRunning(): boolean {
    return this.active !== undefined;
  }

  /** Run id of the currently active run, reserved before the model is called. */
  get activeRunId(): string | undefined {
    return this.active?.runId;
  }

  /** Number of user messages waiting behind the active run. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /** Snapshot of the approval grants remembered for this session instance. */
  get grants(): readonly SessionGrant[] {
    return this.grantTable.list();
  }

  /** Route approvals through the session grant table before asking the host. */
  private wrapApproval(host: ApprovalCallback | undefined): ApprovalCallback | undefined {
    if (host === undefined) return undefined;
    const root = path.resolve(this.workspaceRoot ?? process.cwd());
    return async (request, signal) => {
      const scope = approvalScope(request.tool, request.args, root);
      if (this.grantTable.has(request.tool, scope)) return "allow_once";
      const decision = await host(request, signal);
      // A decision that arrives after the run was cancelled must not create a
      // grant (WBS 2.2 no-resurrection applies to the grant table too).
      if (signal.aborted) return decision;
      if (decision === "allow_session") this.grantTable.add(request.tool, scope, this.clock());
      return decision;
    };
  }

  /**
   * Submit one user message. Messages are processed serially; a message sent
   * while another run is active waits in the queue and resolves with its own turn.
   */
  send(content: string): Promise<AgentRunResult> {
    if (typeof content !== "string" || content.trim() === "") {
      throw new TypeError("message content must be a non-empty string");
    }
    return new Promise<AgentRunResult>((resolve, reject) => {
      this.pending.push({ content, resolve, reject });
      void this.pump();
    });
  }

  /** Abort the active run, if any. Queued messages stay queued and run afterwards. */
  cancel(): void {
    this.active?.controller.abort();
  }

  /** Revoke one grant by tool and scope; returns true when a grant was removed. */
  revokeGrant(tool: string, scope: string): boolean {
    return this.grantTable.revoke(tool, scope);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift();
        if (next === undefined) break;

        const input: Message[] = [];
        if (this.systemPromptValue !== "") {
          input.push({ role: "system", content: this.systemPromptValue });
        }
        for (const message of this.history) input.push(cloneMessage(message));
        input.push({ role: "user", content: next.content });

        const run: ActiveRun = {
          runId: this.idGenerator(),
          controller: new AbortController(),
        };
        this.active = run;
        const emit =
          this.sink === undefined
            ? undefined
            : (event: AgentEvent): void => {
                // Drop events from a stale run: only the active run may emit,
                // and only with the runId reserved for it.
                if (this.active !== run || event.runId !== run.runId) return;
                this.sink?.(event);
              };
        let result: AgentRunResult;
        try {
          result = await runTurn({
            sessionId: this.sessionId,
            runId: run.runId,
            messages: input,
            model: this.modelValue,
            client: this.client,
            tools: this.tools,
            ...(this.workspaceRoot === undefined ? {} : { workspaceRoot: this.workspaceRoot }),
            ...(this.approve === undefined ? {} : { approve: this.approve }),
            ...(emit === undefined ? {} : { emit }),
            signal: run.controller.signal,
            ...(this.limits === undefined ? {} : { limits: this.limits }),
            clock: this.clock,
            idGenerator: this.idGenerator,
          });
        } catch (error) {
          this.active = undefined;
          next.reject(error);
          continue;
        }
        this.active = undefined;

        const nextMessages = result.messages
          .filter((message) => message.role !== "system")
          .map(cloneMessage);
        const nextUsage = accumulateUsage(this.usageValue, result.usage);

        if (this.store !== undefined) {
          const updatedAt = this.clock();
          const snapshot: StoredSession = {
            schemaVersion: SESSION_SCHEMA_VERSION,
            sessionId: this.sessionId,
            createdAt: this.createdAt,
            updatedAt,
            systemPrompt: this.systemPromptValue,
            model: this.modelValue,
            messages: nextMessages,
            ...(nextUsage === undefined ? {} : { usage: nextUsage }),
          };
          try {
            await this.store.save(snapshot);
          } catch (error) {
            next.reject(error);
            continue;
          }
          this.updatedAt = updatedAt;
        } else {
          this.updatedAt = this.clock();
        }

        this.history = nextMessages;
        this.usageValue = nextUsage;
        next.resolve(result);
      }
    } finally {
      this.pumping = false;
    }
  }
}
