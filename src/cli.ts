#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "./config.ts";
import type { AurigaConfig } from "./config.ts";
import type { AgentEvent, ApprovalCallback, ApprovalDecision, ApprovalRequest } from "./core/contracts.ts";
import { runTurn } from "./core/turn.ts";
import { OpenAiCompatClient } from "./llm.ts";
import { allBuiltinTools, errorMessage } from "./tools.ts";

/** Process exit codes documented in --help and README (WBS 1.6.1 / FR-6.4). */
export const EXIT_OK = 0;
export const EXIT_RUN_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_CONFIG = 3;
export const EXIT_CANCELLED = 130;

export interface ParsedArgs {
  configPath: string;
  model?: string;
  task: string[];
  help: boolean;
  version: boolean;
}

export class UsageError extends Error {}

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { configPath: "auriga.config.json", task: [], help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      parsed.task.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "-v" || arg === "--version") {
      parsed.version = true;
    } else if (arg === "-c" || arg === "--config") {
      const value = argv[index + 1];
      if (!value) throw new UsageError(`${arg} requires a path`);
      parsed.configPath = value;
      index += 1;
    } else if (arg === "-m" || arg === "--model") {
      const value = argv[index + 1];
      if (!value) throw new UsageError(`${arg} requires a model name`);
      parsed.model = value;
      index += 1;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`unknown option: ${arg}`);
    } else {
      parsed.task.push(arg);
    }
  }
  return parsed;
}

export function printHelp(stream: NodeJS.WritableStream = process.stdout): void {
  stream.write(
    [
      "auriga — a small, hackable AI agent harness",
      "",
      "Usage:",
      '  auriga [options] "<task>"',
      "",
      "Options:",
      "  -c, --config <path>   Config file (default: auriga.config.json)",
      "  -m, --model <name>    Override provider.model from the config",
      "  -h, --help            Show this help",
      "  -v, --version         Show the version",
      "",
      "Approval:",
      "  write_file / edit_file / run_command ask for confirmation in a TTY.",
      "  In a non-interactive shell they are denied and the model is told so.",
      "",
      "Exit codes:",
      "  0    success",
      "  1    run failed (provider error, budget exceeded, unexpected error)",
      "  2    usage error",
      "  3    configuration error",
      "  130  cancelled (SIGINT)",
      "",
      "Environment:",
      "  The API key is read from the environment variable named by provider.apiKeyEnv",
      "  (default: DEEPSEEK_API_KEY).",
      "",
    ].join("\n"),
  );
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function isLoopbackUrl(url: string): boolean {
  const hostname = new URL(url).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

async function readVersion(): Promise<string> {
  const packagePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const parsed = JSON.parse(await readFile(packagePath, "utf8")) as { version?: unknown };
  return typeof parsed.version === "string" ? parsed.version : "0.0.0";
}

function decisionLabel(decision: ApprovalDecision): string {
  if (decision === "allow_once") return "已允许本次（allow_once）";
  if (decision === "allow_session") return "已允许（allow_session）";
  return "已拒绝（deny）";
}

/**
 * Render one kernel event to a stream. Only AgentEvent fields are read, so
 * the CLI never touches kernel internals (WBS 1.6.1).
 */
export function renderEvent(event: AgentEvent, stream: NodeJS.WritableStream): void {
  switch (event.type) {
    case "run_start":
    case "text_delta":
    case "run_finish":
      break;
    case "tool_call_start":
      stream.write(`→ ${event.name} ${truncate(event.arguments, 160)}\n`);
      break;
    case "permission_request":
      stream.write(`[审批] 工具 ${event.tool}（风险：${event.risk}）需要确认\n`);
      stream.write(`       摘要：${truncate(event.summary, 200)}\n`);
      break;
    case "permission_decision":
      stream.write(`[审批] ${decisionLabel(event.decision)}\n`);
      break;
    case "tool_result": {
      const lines = event.result.content.split(/\r?\n/);
      const preview = truncate(lines[0] ?? "", 120);
      const more = lines.length > 1 ? ` (+${lines.length - 1} more line(s))` : "";
      const marker = event.result.isError ? "[错误] " : "";
      stream.write(`← ${marker}${preview}${more}\n`);
      break;
    }
    case "retry":
      stream.write(`↻ 重试 #${event.attempt}：${event.reason}\n`);
      break;
  }
}

export interface ApprovalPromptOptions {
  readonly isTTY: boolean;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

/**
 * Build the CLI approval callback. TTY: ask once, only "y"/"yes" approves
 * allow_once. Non-TTY: fail closed with an explicit notice (Q-2 / ADR-0002).
 * v0.2 deliberately offers no allow_session option on the card.
 */
export function createApprovalCallback(options: ApprovalPromptOptions): ApprovalCallback {
  return async (request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> => {
    if (!options.isTTY) {
      options.output.write(
        `[审批] 非交互式环境，无法询问确认，默认拒绝工具 "${request.tool}"（风险：${request.risk}）。\n`,
      );
      return "deny";
    }
    if (signal.aborted) return "deny";

    const rl = createInterface({ input: options.input, output: options.output });
    try {
      const answer = await new Promise<string>((resolve) => {
        let settled = false;
        const settle = (value: string): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onAbort = (): void => {
          settle("deny");
          rl.close();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        rl.once("close", () => settle("deny"));
        rl.question("允许本次执行？[y/N] ", (value) => {
          settle(value);
          rl.close();
        });
      });
      const normalized = answer.trim().toLowerCase();
      return normalized === "y" || normalized === "yes" ? "allow_once" : "deny";
    } catch {
      return "deny";
    } finally {
      rl.close();
    }
  };
}

async function runOnce(args: ParsedArgs): Promise<number> {
  const task = args.task.join(" ").trim();
  if (task === "") {
    printHelp(process.stderr);
    return EXIT_USAGE;
  }

  let config: AurigaConfig;
  try {
    config = await loadConfig(args.configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`auriga: ${error.message}\n`);
      return EXIT_CONFIG;
    }
    throw error;
  }

  const model = args.model ?? config.provider.model;
  const apiKey = config.provider.apiKeyEnv ? process.env[config.provider.apiKeyEnv] ?? "" : "";
  if (apiKey === "" && !isLoopbackUrl(config.provider.baseUrl)) {
    process.stderr.write(
      `auriga: environment variable ${config.provider.apiKeyEnv} is not set; ` +
      "export your API key there, or point provider.baseUrl at a local OpenAI-compatible server\n",
    );
    return EXIT_CONFIG;
  }

  const client = new OpenAiCompatClient({
    baseUrl: config.provider.baseUrl,
    apiKey,
    timeoutMs: config.provider.timeoutMs,
  });

  const controller = new AbortController();
  const onSigint = (): void => {
    if (!controller.signal.aborted) {
      process.stderr.write("\n^C 正在取消当前运行…\n");
      process.stdin.pause();
      controller.abort();
    }
  };
  process.once("SIGINT", onSigint);
  try {
    const result = await runTurn({
      messages: [
        { role: "system", content: config.agent.systemPrompt },
        { role: "user", content: task },
      ],
      model,
      client,
      tools: allBuiltinTools({
        defaultTimeoutMs: config.tools.commandTimeoutMs,
        maxOutputChars: config.tools.commandOutputChars,
      }).definitions(),
      workspaceRoot: config.agent.workspaceRoot,
      approve: createApprovalCallback({
        isTTY: process.stdin.isTTY === true,
        input: process.stdin,
        output: process.stderr,
      }),
      emit: (event) => renderEvent(event, process.stderr),
      signal: controller.signal,
      limits: { maxModelCalls: config.agent.maxSteps, maxToolCalls: config.agent.maxToolCalls },
    });

    if (result.status === "completed") {
      const text = result.finalText;
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      return EXIT_OK;
    }
    if (result.status === "aborted") {
      process.stderr.write("auriga: 运行已取消。\n");
      return EXIT_CANCELLED;
    }
    if (result.status === "max_model_calls") {
      process.stderr.write(`auriga: 达到模型调用上限（${config.agent.maxSteps}），运行未完成。\n`);
      return EXIT_RUN_FAILED;
    }
    if (result.status === "max_tool_calls") {
      process.stderr.write(`auriga: 达到工具调用上限（${config.agent.maxToolCalls}），运行未完成。\n`);
      return EXIT_RUN_FAILED;
    }
    const detail = result.error === undefined ? "未知错误" : `${result.error.code}: ${result.error.message}`;
    process.stderr.write(`auriga: 运行失败：${detail}\n`);
    return EXIT_RUN_FAILED;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

async function main(): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`auriga: ${error.message}\nRun "auriga --help" for usage.\n`);
      return EXIT_USAGE;
    }
    throw error;
  }
  if (args.help) {
    printHelp();
    return EXIT_OK;
  }
  if (args.version) {
    process.stdout.write(`auriga ${await readVersion()}\n`);
    return EXIT_OK;
  }
  return runOnce(args);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const entryPath = path.resolve(entry);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;
}

if (isEntryPoint()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`auriga: unexpected error: ${errorMessage(error)}\n`);
      process.exitCode = EXIT_RUN_FAILED;
    });
}
