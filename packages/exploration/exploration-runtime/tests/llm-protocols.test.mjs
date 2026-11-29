import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildTestConnectionRequest,
  createOpenAiCompatibleAdapter,
  resolveEndpointUrl,
  toAnthropicMessages,
  toOpenAiResponsesInput,
} from "../lib/llm/openai-compatible.mjs";
import {
  normalizeModelApiType,
  resolveModelSetting,
  saveModelSetting,
} from "@deepseek-ai/exploration-domain/lib/store/model-settings.mjs";
import { closeStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      await handler({ req, res, body });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe("multi-protocol LLM support", () => {
  it("normalizes apiType aliases and rejects unknown values", () => {
    assert.equal(normalizeModelApiType(undefined), "openai_chat");
    assert.equal(normalizeModelApiType("openai"), "openai_chat");
    assert.equal(normalizeModelApiType("chat/completions"), "openai_chat");
    assert.equal(normalizeModelApiType("responses"), "openai_responses");
    assert.equal(normalizeModelApiType("openai-responses"), "openai_responses");
    assert.equal(normalizeModelApiType("anthropic"), "anthropic_messages");
    assert.equal(normalizeModelApiType("claude"), "anthropic_messages");
    assert.throws(() => normalizeModelApiType("unknown_proto"), /不支持的接口协议类型/);
  });

  it("resolves endpoint URLs cleanly across protocols", () => {
    assert.equal(resolveEndpointUrl("https://api.openai.com/v1", "openai_chat"), "https://api.openai.com/v1/chat/completions");
    assert.equal(resolveEndpointUrl("https://api.openai.com/v1/chat/completions", "openai_chat"), "https://api.openai.com/v1/chat/completions");
    assert.equal(resolveEndpointUrl("https://api.openai.com/v1", "openai_responses"), "https://api.openai.com/v1/responses");
    assert.equal(resolveEndpointUrl("https://api.anthropic.com", "anthropic_messages"), "https://api.anthropic.com/v1/messages");
    assert.equal(resolveEndpointUrl("https://api.anthropic.com/v1", "anthropic_messages"), "https://api.anthropic.com/v1/messages");
    assert.equal(resolveEndpointUrl("https://proxy.local/v1/messages", "anthropic_messages"), "https://proxy.local/v1/messages");
  });

  it("builds protocol-specific connection test requests", () => {
    const chat = buildTestConnectionRequest({ baseUrl: "https://x/v1", apiKey: "k1", model: "m1", apiType: "openai_chat" });
    assert.equal(chat.url, "https://x/v1/chat/completions");
    assert.equal(chat.headers.authorization, "Bearer k1");

    const resp = buildTestConnectionRequest({ baseUrl: "https://x/v1", apiKey: "k2", model: "m2", apiType: "openai_responses" });
    assert.equal(resp.url, "https://x/v1/responses");
    assert.equal(resp.body.max_output_tokens, 16);

    const claude = buildTestConnectionRequest({ baseUrl: "https://api.anthropic.com", apiKey: "k3", model: "claude-sonnet-4-5", apiType: "anthropic_messages" });
    assert.equal(claude.url, "https://api.anthropic.com/v1/messages");
    assert.equal(claude.headers["x-api-key"], "k3");
    assert.equal(claude.headers["anthropic-version"], "2023-06-01");
  });

  it("merges consecutive tool results into one user message for Anthropic", () => {
    const { system, messages } = toAnthropicMessages({
      system: "sys prompt",
      messages: [
        { role: "user", content: "scan" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "checking" },
            { type: "tool-call", id: "t1", name: "http_request", arguments: '{"url":"http://a"}' },
            { type: "tool-call", id: "t2", name: "http_request", arguments: '{"url":"http://b"}' },
          ],
        },
        { role: "tool", toolCallId: "t1", content: "200 ok" },
        { role: "tool", toolCallId: "t2", content: "404" },
      ],
    });
    assert.equal(system, "sys prompt");
    assert.equal(messages.length, 3);
    assert.equal(messages[2].role, "user");
    assert.equal(messages[2].content.length, 2);
    assert.equal(messages[2].content[0].type, "tool_result");
    assert.equal(messages[2].content[1].tool_use_id, "t2");
  });

  it("maps assistant tool calls and tool outputs for OpenAI Responses", () => {
    const { instructions, input } = toOpenAiResponsesInput({
      system: "be safe",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [{ type: "tool-call", id: "call_1", name: "http_request", arguments: '{"url":"http://x"}' }],
        },
        { role: "tool", toolCallId: "call_1", content: "ok" },
      ],
    });
    assert.equal(instructions, "be safe");
    assert.equal(input[1].type, "function_call");
    assert.equal(input[1].call_id, "call_1");
    assert.equal(input[2].type, "function_call_output");
    assert.equal(input[2].call_id, "call_1");
  });

  it("persists and resolves api_type in model_settings", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "dsh-api-type-"));
    try {
      const pctx = { dataDir };
      const saved = await saveModelSetting(pctx, {
        role: "default",
        providerLabel: "Claude",
        apiType: "anthropic_messages",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
      });
      assert.equal(saved.api_type, "anthropic_messages");
      const resolved = await resolveModelSetting(pctx, { role: "worker" });
      assert.equal(resolved.setting.api_type, "anthropic_messages");
    } finally {
      await closeStore({ dataDir });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("streams text and tool calls over OpenAI Responses SSE", async () => {
    let seenUrl = "";
    const server = await startMockServer(({ req, res }) => {
      seenUrl = req.url;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello " })}\n\n`);
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { id: "fc_1", call_id: "call_99", type: "function_call", name: "http_request" } })}\n\n`);
      res.write(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"url":"http://t"}' })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 12, output_tokens: 8 } } })}\n\n`);
      res.end();
    });
    try {
      const adapter = createOpenAiCompatibleAdapter({
        resolveConnection: async () => ({
          baseUrl: `${server.url}/v1`,
          apiKey: "sk-test",
          apiType: "openai_responses",
        }),
      });
      const events = [];
      for await (const evt of adapter.stream({
        provider: "exploration:P1:worker",
        model: "gpt-5",
        messages: [{ role: "user", content: "hi" }],
      })) {
        events.push(evt);
      }
      assert.equal(seenUrl, "/v1/responses");
      const textEnd = events.find((e) => e.type === "block-end" && e.block.type === "text");
      const toolEnd = events.find((e) => e.type === "block-end" && e.block.type === "tool-call");
      const finish = events.find((e) => e.type === "finish");
      assert.equal(textEnd.block.text, "hello ");
      assert.equal(toolEnd.block.name, "http_request");
      assert.equal(toolEnd.block.arguments, '{"url":"http://t"}');
      assert.equal(finish.reason.kind, "tool-calls");
    } finally {
      await server.close();
    }
  });

  it("streams text and tool_use over Anthropic Messages SSE", async () => {
    let seenUrl = "";
    let seenHeaders = {};
    const server = await startMockServer(({ req, res }) => {
      seenUrl = req.url;
      seenHeaders = req.headers;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "probing" } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "http_request" } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"url":"http://c"}' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } })}\n\n`);
      res.end();
    });
    try {
      const adapter = createOpenAiCompatibleAdapter({
        resolveConnection: async () => ({
          baseUrl: server.url,
          apiKey: "ant-key",
          apiType: "anthropic_messages",
        }),
      });
      const events = [];
      for await (const evt of adapter.stream({
        provider: "exploration:P1:worker",
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "hi" }],
      })) {
        events.push(evt);
      }
      assert.equal(seenUrl, "/v1/messages");
      assert.equal(seenHeaders["x-api-key"], "ant-key");
      assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
      const textEnd = events.find((e) => e.type === "block-end" && e.block.type === "text");
      const toolEnd = events.find((e) => e.type === "block-end" && e.block.type === "tool-call");
      const usage = events.find((e) => e.type === "usage");
      const finish = events.find((e) => e.type === "finish");
      assert.equal(textEnd.block.text, "probing");
      assert.equal(toolEnd.block.id, "toolu_1");
      assert.equal(toolEnd.block.arguments, '{"url":"http://c"}');
      assert.deepEqual(usage.usage, { inputTokens: 20, outputTokens: 15 });
      assert.equal(finish.reason.kind, "tool-calls");
    } finally {
      await server.close();
    }
  });
});
