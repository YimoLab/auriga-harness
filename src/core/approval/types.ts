/**
 * Approval types and outcomes (WBS 1.4.3).
 *
 * ApprovalRequest / ApprovalDecision / ApprovalCallback live in
 * src/core/contracts.ts; this module defines the internal broker contract and
 * the structured outcome the pipeline turns into tool results.
 */
import type { ApprovalDecision, ToolResult } from "../contracts.ts";

export type ApprovalFailureCode =
  | "approval_denied"
  | "approval_unavailable"
  | "approval_error"
  | "invalid_approval_decision";

export interface ApprovalInput {
  readonly toolCallId: string;
  readonly tool: string;
  readonly risk: "read" | "write" | "exec";
  readonly args: Record<string, unknown>;
  readonly summary: string;
  readonly signal: AbortSignal;
}

export type ApprovalOutcome =
  | { readonly allowed: true; readonly decision: "allow_once" | "allow_session"; readonly requestId: string }
  | { readonly allowed: false; readonly decision: "deny"; readonly requestId?: string; readonly aborted?: boolean; readonly failure?: ToolResult };

export interface ApprovalBrokerLike {
  requestApproval(input: ApprovalInput): Promise<ApprovalOutcome>;
}

/** Every non-allow outcome carries a stable machine-readable failure code. */
export function makeApprovalFailure(
  code: ApprovalFailureCode,
  message: string,
): ToolResult {
  return { content: `Error: ${message}`, isError: true, details: { code } };
}

export type { ApprovalDecision };
