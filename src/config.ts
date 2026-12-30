import { readFile } from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "./tools.ts";

export interface AurigaConfig {
  provider: {
    baseUrl: string;
    model: string;
    apiKeyEnv: string;
    timeoutMs: number;
  };
  agent: {
    maxSteps: number;
    systemPrompt: string;
    workspaceRoot: string;
  };
}

export const DEFAULT_SYSTEM_PROMPT =
  "You are Auriga, a careful and helpful coding agent. Use the available tools to inspect the workspace before you answer. " +
  "Paths are relative to the workspace root. When you are done, give a concise final answer.";

export const DEFAULT_CONFIG: AurigaConfig = {
  provider: {
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    timeoutMs: 120_000,
  },
  agent: {
    maxSteps: 12,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    workspaceRoot: ".",
  },
};

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSection(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigError(`"${key}" must be an object`);
  return value;
}

function readString(section: Record<string, unknown>, key: string, fallback: string, label: string): string {
  const value = section[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`"${label}" must be a non-empty string`);
  return value;
}

function readPositiveInt(section: Record<string, unknown>, key: string, fallback: number, label: string): number {
  const value = section[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ConfigError(`"${label}" must be a positive integer`);
  }
  return value;
}

export async function loadConfig(configPath: string): Promise<AurigaConfig> {
  const absolutePath = path.resolve(configPath);
  let text: string;
  try {
    text = await readFile(absolutePath, "utf8");
  } catch (error) {
    throw new ConfigError(
      `cannot read config file ${absolutePath}: ${errorMessage(error)}. ` +
      "Copy auriga.config.example.json to auriga.config.json first.",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`config file ${absolutePath} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(raw)) throw new ConfigError(`config file ${absolutePath} must contain a JSON object`);

  const provider = readSection(raw, "provider");
  const agent = readSection(raw, "agent");
  const defaults = DEFAULT_CONFIG;

  const baseUrl = readString(provider, "baseUrl", defaults.provider.baseUrl, "provider.baseUrl");
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("protocol must be http or https");
  } catch (error) {
    throw new ConfigError(`"provider.baseUrl" is not a valid http(s) URL: ${errorMessage(error)}`);
  }

  const workspaceRoot = path.resolve(path.dirname(absolutePath), readString(agent, "workspaceRoot", defaults.agent.workspaceRoot, "agent.workspaceRoot"));

  return {
    provider: {
      baseUrl,
      model: readString(provider, "model", defaults.provider.model, "provider.model"),
      apiKeyEnv: readString(provider, "apiKeyEnv", defaults.provider.apiKeyEnv, "provider.apiKeyEnv"),
      timeoutMs: readPositiveInt(provider, "timeoutMs", defaults.provider.timeoutMs, "provider.timeoutMs"),
    },
    agent: {
      maxSteps: readPositiveInt(agent, "maxSteps", defaults.agent.maxSteps, "agent.maxSteps"),
      systemPrompt: readString(agent, "systemPrompt", defaults.agent.systemPrompt, "agent.systemPrompt"),
      workspaceRoot,
    },
  };
}
