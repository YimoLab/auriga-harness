import assert from "node:assert/strict";
import test from "node:test";
import type { ToolDefinition } from "../src/core/contracts.ts";
import {
  parseAndValidateToolArguments,
  parseToolArguments,
  validateArguments,
  validateValue,
} from "../src/core/validation.ts";

const parameters: ToolDefinition["parameters"] = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, maxLength: 8 },
    count: { type: "integer", minimum: 0, maximum: 10 },
    mode: { type: "string", enum: ["read", "write"] },
    tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 },
  },
  required: ["path"],
  additionalProperties: false,
};

test("parseToolArguments accepts JSON objects and treats empty input as {}", () => {
  assert.deepEqual(parseToolArguments('{"path":"a.txt"}'), { ok: true, value: { path: "a.txt" } });
  assert.deepEqual(parseToolArguments(""), { ok: true, value: {} });
  assert.deepEqual(parseToolArguments("   "), { ok: true, value: {} });
});

test("parseToolArguments rejects malformed JSON and non-object payloads", () => {
  const malformed = parseToolArguments("{not json");
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.message, /not valid JSON/);

  for (const raw of ["[1,2]", "null", "42", '"text"', "true"]) {
    const parsed = parseToolArguments(raw);
    assert.equal(parsed.ok, false, raw);
    if (!parsed.ok) assert.equal(parsed.message, "arguments must be a JSON object");
  }
});

test("validateValue reports missing required fields, wrong types and extra fields", () => {
  const tool = { parameters };
  assert.equal(validateArguments(tool, {}), "arguments.path is required");
  assert.equal(validateArguments(tool, { path: 42 }), "arguments.path must be a string");
  assert.equal(validateArguments(tool, { path: "" }), "arguments.path must have at least 1 character(s)");
  assert.equal(validateArguments(tool, { path: "123456789" }), "arguments.path must have at most 8 character(s)");
  assert.equal(validateArguments(tool, { path: "a", extra: true }), "arguments.extra is not allowed");
});

test("validateValue enforces enums, ranges and nested array items", () => {
  const tool = { parameters };
  assert.equal(validateArguments(tool, { path: "a", mode: "delete" }), "arguments.mode must be one of the allowed values");
  assert.equal(validateArguments(tool, { path: "a", count: 1.5 }), "arguments.count must be an integer");
  assert.equal(validateArguments(tool, { path: "a", count: -1 }), "arguments.count must be >= 0");
  assert.equal(validateArguments(tool, { path: "a", count: 11 }), "arguments.count must be <= 10");
  assert.equal(validateArguments(tool, { path: "a", tags: [] }), "arguments.tags must have at least 1 item(s)");
  assert.equal(validateArguments(tool, { path: "a", tags: ["a", "b", "c"] }), "arguments.tags must have at most 2 item(s)");
  assert.equal(validateArguments(tool, { path: "a", tags: ["a", 2] }), "arguments.tags[1] must be a string");
  assert.equal(validateArguments(tool, { path: "a", count: 2, mode: "read", tags: ["x"] }), undefined);
});

test("validateValue covers number, boolean and null schemas", () => {
  assert.equal(validateValue({ type: "number" }, 1.5, "v"), undefined);
  assert.equal(validateValue({ type: "number" }, Number.NaN, "v"), "v must be a number");
  assert.equal(validateValue({ type: "number" }, Number.POSITIVE_INFINITY, "v"), "v must be a number");
  assert.equal(validateValue({ type: "boolean" }, true, "v"), undefined);
  assert.equal(validateValue({ type: "boolean" }, "true", "v"), "v must be a boolean");
  assert.equal(validateValue({ type: "null" }, null, "v"), undefined);
  assert.equal(validateValue({ type: "null" }, 0, "v"), "v must be null");
});

test("parseAndValidateToolArguments combines parsing and schema validation", () => {
  const tool = { parameters };
  const valid = parseAndValidateToolArguments(tool, '{"path":"a","count":1}');
  assert.equal(valid.ok, true);
  if (valid.ok) assert.deepEqual(valid.value, { path: "a", count: 1 });

  const malformed = parseAndValidateToolArguments(tool, "{bad");
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.message, /not valid JSON/);

  const missing = parseAndValidateToolArguments(tool, "{}");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.message, "arguments.path is required");
});
