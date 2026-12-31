import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(HERE, "..", "src", "cli.ts");
const PRELOAD_URL = pathToFileURL(path.resolve(HERE, "helpers", "cli-preload.mjs")).href;
const CLI_TIMEOUT_MS = 15_000;

interface MockToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

interface MockReply {
  readonly content: string;
  readonly toolCalls?: MockToolCall[];
}

function toolReply(id: string, name: string, args: Record<string, unknown>): MockReply {
  return { content: "", toolCalls: [{ id, name, arguments: JSON.stringify(args) }] };
}

function toWireResponse(reply: MockReply): Record<string, unknown> {
  const message: Record<string, unknown> = { role: "assistant", content: reply.content };
  if (reply.toolCalls !== undefined) {
    message.tool_calls = reply.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return {
    choices: [
      {
        index: 0,
        message,
        finish_reason: reply.toolCalls === undefined ? "stop" : "tool_calls",
      },
    ],
  };
}

interface MockServer {
  readonly url: string;
  readonly requests: Array<Record<string, unknown>>;
  readonly firstRequest: Promise<void>;
  close(): Promise<void>;
}

/** Minimal OpenAI-compatible HTTP stub; a "hang" reply deliberately never answers. */
async function startMockServer(replies: Array<MockReply | "hang">): Promise<MockServer> {
  const requests: Array<Record<string, unknown>> = [];
  let index = 0;
  let firstSeen = false;
  let resolveFirst: (() => void) | undefined;
  const firstRequest = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        requests.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        requests.push({});
      }
      if (!firstSeen) {
        firstSeen = true;
        resolveFirst?.();
      }
      const reply = replies[index];
      index += 1;
      if (reply === undefined || reply === "hang") return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(toWireResponse(reply)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    firstRequest,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function createWorkspace(baseUrl: string): Promise<{ root: string; configPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "auriga-cli-e2e-"));
  const configPath = path.join(root, "auriga.config.json");
  const config = {
    provider: { baseUrl, model: "mock-model" },
    agent: { workspaceRoot: "." },
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return { root, configPath };
}

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface CliRun {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<CliResult>;
}

interface SpawnCliOptions {
  readonly env?: Record<string, string>;
  readonly onStderr?: (text: string) => void;
}

function spawnCli(args: string[], options: SpawnCliOptions = {}): CliRun {
  const env: NodeJS.ProcessEnv = { ...process.env, DEEPSEEK_API_KEY: "", ...options.env };
  const child = spawn(process.execPath, ["--import", PRELOAD_URL, CLI_PATH, ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    options.onStderr?.(stderr);
  });
  const done = new Promise<CliResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI did not exit within ${CLI_TIMEOUT_MS}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, CLI_TIMEOUT_MS);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  return { child, done };
}

function assertInOrder(text: string, parts: readonly string[]): void {
  let cursor = -1;
  for (const part of parts) {
    const index = text.indexOf(part, cursor + 1);
    assert.ok(index > cursor, `expected "${part}" after index ${cursor} in:\n${text}`);
    cursor = index;
  }
}

test("cli e2e: a successful turn prints the final answer to stdout and exits 0", async () => {
  const server = await startMockServer([{ content: "Task complete." }]);
  const { root, configPath } = await createWorkspace(server.url);
  const run = spawnCli(["-c", configPath, "say hi"]);
  try {
    run.child.stdin.end();
    const result = await run.done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "Task complete.\n");
    assert.equal(result.stderr, "");
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].model, "mock-model");
    assert.equal(server.requests[0].stream, false);
    const messages = server.requests[0].messages as Array<{ role: string; content: string }>;
    assert.deepEqual(messages.map((message) => message.role), ["system", "user"]);
    assert.equal(messages[1].content, "say hi");
  } finally {
    run.child.kill();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cli e2e: a non-TTY approval is denied with a notice and the model recovers", async () => {
  const server = await startMockServer([
    toolReply("call_w1", "write_file", { path: "denied.txt", content: "nope" }),
    { content: "Denied and recovered." },
  ]);
  const { root, configPath } = await createWorkspace(server.url);
  const run = spawnCli(["-c", configPath, "write denied.txt"]);
  try {
    run.child.stdin.end();
    const result = await run.done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "Denied and recovered.\n");
    await assert.rejects(access(path.join(root, "denied.txt")));
    assertInOrder(result.stderr, [
      "→ write_file ",
      "[审批] 工具 write_file（风险：write）需要确认",
      '摘要：write_file {"path":"denied.txt","content":"nope"}',
      '[审批] 非交互式环境，无法询问确认，默认拒绝工具 "write_file"（风险：write）。',
      "[审批] 已拒绝（deny）",
      '← [错误] Error: tool "write_file" was denied by the approver.',
    ]);
    assert.equal(server.requests.length, 2);
    const second = server.requests[1].messages as Array<{ role: string; content: string }>;
    assert.equal(second[second.length - 1].role, "tool");
    assert.equal(second[second.length - 1].content, 'Error: tool "write_file" was denied by the approver.');
  } finally {
    run.child.kill();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cli e2e: a TTY approval prompt accepts y and writes the file", async () => {
  const server = await startMockServer([
    toolReply("call_w1", "write_file", { path: "allowed.txt", content: "approved" }),
    { content: "Wrote allowed.txt." },
  ]);
  const { root, configPath } = await createWorkspace(server.url);
  let answered = false;
  const run = spawnCli(["-c", configPath, "write allowed.txt"], {
    env: { AURIGA_TEST_FAKE_TTY: "1" },
    onStderr: (text) => {
      if (!answered && text.includes("允许本次执行？[y/N]")) {
        answered = true;
        run.child.stdin.write("y\n");
        run.child.stdin.end();
      }
    },
  });
  try {
    const result = await run.done;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "Wrote allowed.txt.\n");
    assert.equal(await readFile(path.join(root, "allowed.txt"), "utf8"), "approved");
    assert.equal(answered, true);
    assertInOrder(result.stderr, [
      "→ write_file ",
      "[审批] 工具 write_file（风险：write）需要确认",
      "允许本次执行？[y/N]",
      "[审批] 已允许本次（allow_once）",
      "← wrote 8 byte(s) to allowed.txt",
    ]);
    assert.equal(server.requests.length, 2);
  } finally {
    run.child.kill();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cli e2e: SIGINT cancels an in-flight model call and exits 130", async () => {
  const server = await startMockServer(["hang"]);
  const { root, configPath } = await createWorkspace(server.url);
  const run = spawnCli(["-c", configPath, "do something slow"], {
    env: { AURIGA_TEST_CANCEL_ON_STDIN: "1" },
  });
  try {
    await server.firstRequest;
    run.child.stdin.write("cancel\n");
    run.child.stdin.end();
    const result = await run.done;
    assert.equal(result.code, 130);
    assert.equal(result.stdout, "");
    assertInOrder(result.stderr, ["^C 正在取消当前运行…", "auriga: 运行已取消。"]);
  } finally {
    run.child.kill();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
