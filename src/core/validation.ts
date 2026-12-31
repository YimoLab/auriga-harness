/**
 * Tool argument parsing and schema validation (WBS 1.4.2).
 *
 * Pure functions shared by the tool pipeline. No approval or execution
 * happens here: callers turn a failed check into an `invalid_arguments`
 * ToolResult before entering the approval stage.
 */
import type { JsonSchema } from "../types.ts";
import type { ToolDefinition } from "./contracts.ts";

export type ArgumentParseResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export type ToolArgumentsResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parse the raw JSON string emitted by the model. An empty string is treated
 * as `{}`; anything that is not a JSON object is rejected.
 */
export function parseToolArguments(raw: string): ArgumentParseResult {
  let parsed: unknown;
  try {
    parsed = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch (error) {
    return { ok: false, message: `arguments are not valid JSON: ${errorMessage(error)}` };
  }
  if (!isRecord(parsed)) return { ok: false, message: "arguments must be a JSON object" };
  return { ok: true, value: parsed };
}

/**
 * Validate a value against the JSON Schema subset Auriga supports.
 * Returns the first human-readable problem, or undefined when valid.
 */
export function validateValue(schema: unknown, value: unknown, label: string): string | undefined {
  if (!isRecord(schema)) return undefined;
  const type = schema.type;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${label} must be one of the allowed values`;
  }
  if (type === "object") {
    if (!isRecord(value)) return `${label} must be an object`;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [];
    for (const key of required) {
      if (!(key in value)) return `${label}.${key} is required`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) return `${label}.${key} is not allowed`;
        continue;
      }
      const problem = validateValue(properties[key], child, `${label}.${key}`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (type === "string") {
    if (typeof value !== "string") return `${label} must be a string`;
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${label} must have at least ${schema.minLength} character(s)`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${label} must have at most ${schema.maxLength} character(s)`;
    }
    return undefined;
  }
  if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return `${label} must be an integer`;
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${label} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${label} must be <= ${schema.maximum}`;
    return undefined;
  }
  if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${label} must be a number`;
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${label} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${label} must be <= ${schema.maximum}`;
    return undefined;
  }
  if (type === "boolean") {
    return typeof value === "boolean" ? undefined : `${label} must be a boolean`;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return `${label} must be an array`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${label} must have at least ${schema.minItems} item(s)`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${label} must have at most ${schema.maxItems} item(s)`;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = validateValue(schema.items, value[index], `${label}[${index}]`);
        if (problem !== undefined) return problem;
      }
    }
    return undefined;
  }
  if (type === "null") {
    return value === null ? undefined : `${label} must be null`;
  }
  return undefined;
}

/** Validate parsed arguments against a tool's top-level object schema. */
export function validateArguments(
  tool: Pick<ToolDefinition, "parameters">,
  args: Record<string, unknown>,
): string | undefined {
  return validateValue(tool.parameters as JsonSchema, args, "arguments");
}

/** Parse the raw argument string and run schema validation in one step. */
export function parseAndValidateToolArguments(
  tool: Pick<ToolDefinition, "parameters">,
  raw: string,
): ToolArgumentsResult {
  const parsed = parseToolArguments(raw);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const problem = validateArguments(tool, parsed.value);
  if (problem !== undefined) return { ok: false, message: problem };
  return { ok: true, value: parsed.value };
}
