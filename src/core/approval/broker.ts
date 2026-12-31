/**
 * Approval broker (WBS 1.4.3).
 *
 * Emits permission_request / permission_decision, invokes the host callback
 * and fails closed on every abnormal path: missing callback, thrown error,
 * invalid return value, deny, or an abort before a decision is reached.
 * In v0.2 allow_session is recorded in the event but only allows the current
 * call; the session grant table lands in v0.3 (WBS 2.3).
 */
import type { ApprovalCallback, ApprovalDecision, ApprovalRequest, IdGenerator } from "../contracts.ts";
import { awaitWithSignal } from "../abort.ts";
import type { RunEventEmitter } from "../events.ts";
import { makeApprovalFailure } from "./types.ts";
import type { ApprovalBrokerLike, ApprovalInput, ApprovalOutcome } from "./types.ts";

export interface ApprovalBrokerOptions {
  readonly approve?: ApprovalCallback;
  readonly idGenerator: IdGenerator;
  readonly emitter: Pick<RunEventEmitter, "emit">;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readDecision(value: unknown): { decision: ApprovalDecision; invalid: boolean } {
  if (value === "deny" || value === "allow_once" || value === "allow_session") {
    return { decision: value, invalid: false };
  }
  return { decision: "deny", invalid: true };
}

export class ApprovalBroker implements ApprovalBrokerLike {
  private readonly approve?: ApprovalCallback;
  private readonly idGenerator: IdGenerator;
  private readonly emitter: Pick<RunEventEmitter, "emit">;

  constructor(options: ApprovalBrokerOptions) {
    this.approve = options.approve;
    this.idGenerator = options.idGenerator;
    this.emitter = options.emitter;
  }

  async requestApproval(input: ApprovalInput): Promise<ApprovalOutcome> {
    if (input.signal.aborted) return { allowed: false, decision: "deny", aborted: true };

    const requestId = this.idGenerator();
    const approvalRequest: ApprovalRequest = {
      requestId,
      toolCallId: input.toolCallId,
      tool: input.tool,
      args: input.args,
      summary: input.summary,
      risk: input.risk,
    };
    this.emitter.emit("permission_request", {
      requestId,
      toolCallId: input.toolCallId,
      tool: input.tool,
      summary: input.summary,
      risk: input.risk,
    });

    let decision: ApprovalDecision = "deny";
    let outcome: "allow" | "deny" | "unavailable" | "error" | "invalid" | "aborted" = "allow";
    let failure: string | undefined;

    const approve = this.approve;
    if (approve === undefined) {
      outcome = "unavailable";
    } else {
      try {
        const value = await awaitWithSignal(
          Promise.resolve(approve(approvalRequest, input.signal)),
          input.signal,
        );
        const read = readDecision(value);
        if (read.invalid) {
          outcome = "invalid";
          decision = "deny";
        } else {
          decision = read.decision;
          outcome = decision === "deny" ? "deny" : "allow";
        }
      } catch (error) {
        if (input.signal.aborted) {
          outcome = "aborted";
          decision = "deny";
        } else {
          outcome = "error";
          decision = "deny";
          failure = errorMessage(error);
        }
      }
    }

    this.emitter.emit("permission_decision", { requestId, decision });
    if (outcome === "aborted" || input.signal.aborted) {
      return { allowed: false, decision: "deny", requestId, aborted: true };
    }

    if (outcome === "allow") {
      return {
        allowed: true,
        decision: decision === "allow_session" ? "allow_session" : "allow_once",
        requestId,
      };
    }
    if (outcome === "deny") {
      return {
        allowed: false,
        decision: "deny",
        requestId,
        failure: makeApprovalFailure("approval_denied", `tool "${input.tool}" was denied by the approver.`),
      };
    }
    if (outcome === "unavailable") {
      return {
        allowed: false,
        decision: "deny",
        requestId,
        failure: makeApprovalFailure(
          "approval_unavailable",
          `tool "${input.tool}" requires approval, but no approval callback is configured.`,
        ),
      };
    }
    if (outcome === "error") {
      return {
        allowed: false,
        decision: "deny",
        requestId,
        failure: makeApprovalFailure(
          "approval_error",
          `tool "${input.tool}" was denied because the approval callback failed: ${failure}`,
        ),
      };
    }
    return {
      allowed: false,
      decision: "deny",
      requestId,
      failure: makeApprovalFailure(
        "invalid_approval_decision",
        `tool "${input.tool}" was denied because the approval callback returned an invalid decision.`,
      ),
    };
  }
}
