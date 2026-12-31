import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ConfigError,
  DEFAULT_CONFIG,
  DEFAULT_SYSTEM_PROMPT,
  loadConfig,
} from "../src/config.ts";
import { DEFAULT_MAX_TOOL_CALLS } from "../src/core/turn.ts";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_CHARS,
  allBuiltinTools,
  createRunCommandTool,
} from "../src/tools.ts";

async function withConfigFile(content: string, run: (configPath: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "auriga-config-"));
  try {
    const configPath = path.join(dir, "auriga.config.json");
    await writeFile(configPath, content, "utf8");
    await run(configPath, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loadConfig fills v0.2 defaults for approval, tools and limits", async () => {
  await withConfigFile("{}", async (configPath, dir) => {
    const config = await loadConfig(configPath);
    assert.equal(config.provider.baseUrl, "https://api.deepseek.com");
    assert.equal(config.provider.model, "deepseek-chat");
    assert.equal(config.provider.apiKeyEnv, "DEEPSEEK_API_KEY");
    assert.equal(config.provider.timeoutMs, 120_000);
    assert.equal(config.agent.maxSteps, 12);
    assert.equal(config.agent.maxToolCalls, DEFAULT_MAX_TOOL_CALLS);
    assert.equal(config.agent.systemPrompt, DEFAULT_SYSTEM_PROMPT);
    assert.equal(config.agent.workspaceRoot, path.resolve(dir, "."));
    assert.equal(config.tools.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(config.tools.commandOutputChars, MAX_COMMAND_OUTPUT_CHARS);
    assert.equal(config.approval.nonInteractive, "deny");
    assert.deepEqual(config.tools, DEFAULT_CONFIG.tools);
    assert.deepEqual(config.approval, DEFAULT_CONFIG.approval);
  });
});

test("loadConfig reads custom tool limits, timeouts and output caps", async () => {
  await withConfigFile(
    JSON.stringify({
      provider: { model: "custom-model", timeoutMs: 5000 },
      agent: { maxSteps: 4, maxToolCalls: 9, workspaceRoot: "work" },
      tools: { commandTimeoutMs: 15000, commandOutputChars: 4096 },
      approval: { nonInteractive: "deny" },
    }),
    async (configPath, dir) => {
      const config = await loadConfig(configPath);
      assert.equal(config.provider.model, "custom-model");
      assert.equal(config.provider.timeoutMs, 5000);
      assert.equal(config.agent.maxSteps, 4);
      assert.equal(config.agent.maxToolCalls, 9);
      assert.equal(config.agent.workspaceRoot, path.resolve(dir, "work"));
      assert.equal(config.tools.commandTimeoutMs, 15000);
      assert.equal(config.tools.commandOutputChars, 4096);
      assert.equal(config.approval.nonInteractive, "deny");
    },
  );
});

test("loadConfig rejects non-deny non-interactive approval settings", async () => {
  for (const value of ["allow", "allow_once", "auto", "bypass", true, 1, null]) {
    await withConfigFile(JSON.stringify({ approval: { nonInteractive: value } }), async (configPath) => {
      await assert.rejects(
        loadConfig(configPath),
        (error: unknown) =>
          error instanceof ConfigError &&
          /"approval\.nonInteractive" only supports "deny"/.test(error.message),
        `value ${JSON.stringify(value)}`,
      );
    });
  }
});

test("loadConfig validates new numeric fields and section shapes", async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ agent: { maxToolCalls: 0 } }, /"agent\.maxToolCalls" must be a positive integer/],
    [{ agent: { maxToolCalls: 1.5 } }, /"agent\.maxToolCalls" must be a positive integer/],
    [{ agent: { maxToolCalls: "5" } }, /"agent\.maxToolCalls" must be a positive integer/],
    [{ tools: { commandTimeoutMs: 0 } }, /"tools\.commandTimeoutMs" must be a positive integer/],
    [{ tools: { commandTimeoutMs: -1 } }, /"tools\.commandTimeoutMs" must be a positive integer/],
    [{ tools: { commandOutputChars: 0 } }, /"tools\.commandOutputChars" must be a positive integer/],
    [{ tools: { commandOutputChars: "20000" } }, /"tools\.commandOutputChars" must be a positive integer/],
    [{ tools: [] }, /"tools" must be an object/],
    [{ approval: "deny" }, /"approval" must be an object/],
  ];
  for (const [body, pattern] of cases) {
    await withConfigFile(JSON.stringify(body), async (configPath) => {
      await assert.rejects(loadConfig(configPath), (error: unknown) => error instanceof ConfigError && pattern.test(error.message));
    });
  }
});

test("loadConfig reports missing, malformed and non-object config files as ConfigError", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "auriga-config-missing-"));
  try {
    await assert.rejects(
      loadConfig(path.join(dir, "nope.json")),
      (error: unknown) => error instanceof ConfigError && /cannot read config file/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await withConfigFile("{not json", async (configPath) => {
    await assert.rejects(
      loadConfig(configPath),
      (error: unknown) => error instanceof ConfigError && /is not valid JSON/.test(error.message),
    );
  });
  await withConfigFile("[]", async (configPath) => {
    await assert.rejects(
      loadConfig(configPath),
      (error: unknown) => error instanceof ConfigError && /must contain a JSON object/.test(error.message),
    );
  });
});

test("the example config loads cleanly and matches the v0.2 defaults", async () => {
  const examplePath = path.resolve(import.meta.dirname, "..", "auriga.config.example.json");
  const config = await loadConfig(examplePath);
  assert.equal(config.provider.baseUrl, DEFAULT_CONFIG.provider.baseUrl);
  assert.equal(config.provider.model, DEFAULT_CONFIG.provider.model);
  assert.equal(config.provider.timeoutMs, DEFAULT_CONFIG.provider.timeoutMs);
  assert.equal(config.agent.maxSteps, DEFAULT_CONFIG.agent.maxSteps);
  assert.equal(config.agent.maxToolCalls, DEFAULT_CONFIG.agent.maxToolCalls);
  assert.equal(config.agent.systemPrompt, DEFAULT_CONFIG.agent.systemPrompt);
  assert.equal(config.tools.commandTimeoutMs, DEFAULT_CONFIG.tools.commandTimeoutMs);
  assert.equal(config.tools.commandOutputChars, DEFAULT_CONFIG.tools.commandOutputChars);
  assert.equal(config.approval.nonInteractive, "deny");
});

test("createRunCommandTool applies configured timeout and output cap defaults", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "auriga-cmd-config-"));
  try {
    const ctx = { workspaceRoot: dir, signal: new AbortController().signal };
    const custom = createRunCommandTool({ defaultTimeoutMs: 400, maxOutputChars: 16 });

    const timedOut = await custom.execute(
      { program: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
      ctx,
    );
    assert.equal(timedOut.isError, true);
    assert.equal((timedOut.details as { timedOut: boolean }).timedOut, true);

    const capped = await custom.execute(
      { program: process.execPath, args: ["-e", "process.stdout.write('y'.repeat(100))"] },
      ctx,
    );
    const details = capped.details as { stdout: string; truncated: boolean };
    assert.equal(details.truncated, true);
    assert.equal(details.stdout.length, 16);
    assert.match(capped.content, /\[truncated at 16 characters\]/);

    const override = await custom.execute(
      {
        program: process.execPath,
        args: ["-e", "setTimeout(() => console.log('late'), 800)"],
        timeout_ms: 3000,
      },
      ctx,
    );
    assert.equal(override.isError, false);
    assert.match((override.details as { stdout: string }).stdout, /late/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("allBuiltinTools forwards run_command options while keeping default constants", () => {
  const tools = allBuiltinTools({ defaultTimeoutMs: 1234, maxOutputChars: 5678 });
  assert.deepEqual(tools.names(), ["read_file", "list_dir", "write_file", "edit_file", "run_command"]);
  const spec = tools.specs().find((entry) => entry.function.name === "run_command");
  assert.match(spec?.function.description ?? "", /Timeout defaults to 1234 ms/);
  const property = spec?.function.parameters.properties as Record<string, { description?: string }>;
  assert.match(property.timeout_ms?.description ?? "", /default 1234/);
  assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 60_000);
  assert.equal(MAX_COMMAND_OUTPUT_CHARS, 20_000);
});
