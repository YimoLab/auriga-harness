#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "./config.ts";
import { OpenAiCompatClient } from "./llm.ts";
import { MaxStepsExceededError, runAgent } from "./loop.ts";
import { builtinTools, errorMessage } from "./tools.ts";

interface ParsedArgs {
  configPath: string;
  model?: string;
  task: string[];
  help: boolean;
  version: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): ParsedArgs {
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

function printHelp(stream: NodeJS.WriteStream = process.stdout): void {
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
      "Environment:",
      "  The API key is read from the environment variable named by provider.apiKeyEnv",
      "  (default: DEEPSEEK_API_KEY).",
      "",
    ].join("\n"),
  );
}

function truncate(text: string, max: number): string {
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

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.version) {
    process.stdout.write(`auriga ${await readVersion()}\n`);
    return 0;
  }

  const task = args.task.join(" ").trim();
  if (task === "") {
    printHelp(process.stderr);
    return 2;
  }

  const config = await loadConfig(args.configPath);
  const model = args.model ?? config.provider.model;
  const apiKey = config.provider.apiKeyEnv ? process.env[config.provider.apiKeyEnv] ?? "" : "";
  if (apiKey === "" && !isLoopbackUrl(config.provider.baseUrl)) {
    throw new ConfigError(
      `environment variable ${config.provider.apiKeyEnv} is not set; ` +
      `export your API key there, or point provider.baseUrl at a local OpenAI-compatible server`,
    );
  }

  const client = new OpenAiCompatClient({
    baseUrl: config.provider.baseUrl,
    apiKey,
    timeoutMs: config.provider.timeoutMs,
  });

  const answer = await runAgent(
    {
      client,
      model,
      tools: builtinTools(),
      systemPrompt: config.agent.systemPrompt,
      workspaceRoot: config.agent.workspaceRoot,
      maxSteps: config.agent.maxSteps,
      emit: (event) => {
        if (event.type === "assistant") {
          for (const call of event.toolCalls) {
            process.stderr.write(`→ ${call.name} ${truncate(call.arguments, 160)}\n`);
          }
        } else if (event.type === "tool_result") {
          const lines = event.result.split(/\r?\n/);
          const preview = truncate(lines[0] ?? "", 120);
          const more = lines.length > 1 ? ` (+${lines.length - 1} more line(s))` : "";
          process.stderr.write(`← ${preview}${more}\n`);
        }
      },
    },
    task,
  );
  process.stdout.write(answer.endsWith("\n") ? answer : `${answer}\n`);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`auriga: ${error.message}\nRun "auriga --help" for usage.\n`);
      process.exitCode = 2;
    } else if (error instanceof ConfigError || error instanceof MaxStepsExceededError) {
      process.stderr.write(`auriga: ${error.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`auriga: unexpected error: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    }
  });
