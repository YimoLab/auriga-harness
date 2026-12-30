import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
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
