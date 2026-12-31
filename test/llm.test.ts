import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ProviderError } from "../src/core/errors.ts";
import { OpenAiCompatClient } from "../src/llm.ts";
import type { ChatRequest } from "../src/types.ts";

function startServer(handler: (body: string, headers: Record<string, string | string[] | undefined>) => { status: number; body: string }): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        const result = handler(body, request.headers);
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(result.body);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("OpenAiCompatClient sends an OpenAI-compatible request and parses tool calls", async () => {
  let receivedBody = "";
  let receivedAuth: string | string[] | undefined = "";
  const server = await startServer((body, headers) => {
    receivedBody = body;
    receivedAuth = headers.authorization;
    return {
      status: 200,
      body: JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "call_abc", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } },
              ],
            },
          },
        ],
      }),
    };
  });
  try {
    const client = new OpenAiCompatClient({ baseUrl: `${server.baseUrl}/v1/`, apiKey: "sk-test" });
    const request: ChatRequest = {
      model: "deepseek-chat",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [{ id: "call_prev", name: "list_dir", arguments: "{}" }] },
        { role: "tool", toolCallId: "call_prev", content: "README.md" },
      ],
      tools: [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }],
    };
    const response = await client.chat(request);
    assert.deepEqual(response, {
      content: "",
      toolCalls: [{ id: "call_abc", name: "read_file", arguments: '{"path":"README.md"}' }],
    });

    assert.equal(receivedAuth, "Bearer sk-test");
    const sent = JSON.parse(receivedBody) as Record<string, unknown>;
    assert.equal(sent.model, "deepseek-chat");
    assert.equal(sent.tool_choice, "auto");
    assert.equal(sent.stream, false);
    assert.equal(Array.isArray(sent.tools) && sent.tools.length, 1);
    const messages = sent.messages as Array<Record<string, unknown>>;
    assert.equal(messages[2].role, "assistant");
    assert.equal((messages[2].tool_calls as Array<Record<string, unknown>>).length, 1);
    assert.deepEqual(messages[3], { role: "tool", tool_call_id: "call_prev", content: "README.md" });
  } finally {
    await server.close();
  }
});

test("OpenAiCompatClient surfaces HTTP and payload errors clearly", async () => {
  const server = await startServer((body) => {
    if (body.includes("fail")) return { status: 401, body: '{"error":{"message":"bad key"}}' };
    return { status: 200, body: '{"unexpected":true}' };
  });
  try {
    const client = new OpenAiCompatClient({ baseUrl: server.baseUrl });
    await assert.rejects(
      client.chat({ model: "m", messages: [{ role: "user", content: "fail" }] }),
      /HTTP 401.*bad key/,
    );
    await assert.rejects(
      client.chat({ model: "m", messages: [{ role: "user", content: "ok" }] }),
      /missing choices\[0\]/,
    );
  } finally {
    await server.close();
  }
});

test("OpenAiCompatClient declares capabilities and reports usage when enabled", async () => {
  const server = await startServer(() => ({
    status: 200,
    body: JSON.stringify({
      choices: [{ message: { role: "assistant", content: "hi" } }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    }),
  }));
  try {
    const client = new OpenAiCompatClient({ baseUrl: server.baseUrl, apiKey: "sk-test" });
    assert.deepEqual(client.capabilities, {
      supportsTools: true,
      supportsStreaming: false,
      reportsUsage: true,
    });
    const response = await client.chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.equal(response.content, "hi");
    assert.deepEqual(response.usage, { inputTokens: 12, outputTokens: 5 });

    const noUsage = new OpenAiCompatClient({
      baseUrl: server.baseUrl,
      capabilities: { reportsUsage: false },
    });
    assert.equal(noUsage.capabilities.reportsUsage, false);
    const plain = await noUsage.chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.equal(plain.usage, undefined);
  } finally {
    await server.close();
  }
});

test("OpenAiCompatClient normalizes HTTP failures into retryable and non-retryable ProviderErrors", async () => {
  const server = await startServer((body) => {
    if (body.includes("rate")) return { status: 429, body: '{"error":"slow down"}' };
    if (body.includes("boom")) return { status: 503, body: '{"error":"down"}' };
    return { status: 401, body: '{"error":"bad key"}' };
  });
  try {
    const client = new OpenAiCompatClient({ baseUrl: server.baseUrl });
    const cases = [
      { text: "rate", status: 429, code: "http_429", retryable: true },
      { text: "boom", status: 503, code: "http_503", retryable: true },
      { text: "auth", status: 401, code: "http_401", retryable: false },
    ];
    for (const item of cases) {
      await assert.rejects(
        client.chat({ model: "m", messages: [{ role: "user", content: item.text }] }),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.kind, "http");
          assert.equal(error.status, item.status);
          assert.equal(error.code, item.code);
          assert.equal(error.retryable, item.retryable);
          assert.match(error.message, new RegExp(`HTTP ${item.status}`));
          return true;
        },
      );
    }
  } finally {
    await server.close();
  }
});

test("OpenAiCompatClient marks malformed responses as non-retryable parse errors", async () => {
  const server = await startServer((body) => {
    if (body.includes("json")) return { status: 200, body: "not json" };
    if (body.includes("choices")) return { status: 200, body: '{"choices":[]}' };
    return {
      status: 200,
      body: JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", function: {} }] } }] }),
    };
  });
  try {
    const client = new OpenAiCompatClient({ baseUrl: server.baseUrl });
    for (const text of ["json", "choices", "tools"]) {
      await assert.rejects(
        client.chat({ model: "m", messages: [{ role: "user", content: text }] }),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.kind, "parse");
          assert.equal(error.retryable, false);
          assert.match(error.code, /^invalid_/);
          return true;
        },
      );
    }
  } finally {
    await server.close();
  }
});

test("OpenAiCompatClient normalizes network failures, timeouts and caller aborts", async () => {
  const networkClient = new OpenAiCompatClient({
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    networkClient.chat({ model: "m", messages: [{ role: "user", content: "x" }] }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.kind, "network");
      assert.equal(error.code, "network_error");
      assert.equal(error.retryable, true);
      assert.match(error.message, /fetch failed/);
      return true;
    },
  );

  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) {
        reject(new Error("missing signal"));
        return;
      }
      const abort = () => reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });

  const timeoutClient = new OpenAiCompatClient({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 20,
    fetchImpl: hangingFetch,
  });
  await assert.rejects(
    timeoutClient.chat({ model: "m", messages: [{ role: "user", content: "x" }] }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.kind, "timeout");
      assert.equal(error.code, "timeout");
      assert.equal(error.retryable, true);
      return true;
    },
  );

  const controller = new AbortController();
  const abortClient = new OpenAiCompatClient({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 5_000,
    fetchImpl: hangingFetch,
  });
  const pending = abortClient.chat(
    { model: "m", messages: [{ role: "user", content: "x" }] },
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.kind, "aborted");
    assert.equal(error.code, "aborted");
    assert.equal(error.retryable, false);
    return true;
  });
});
