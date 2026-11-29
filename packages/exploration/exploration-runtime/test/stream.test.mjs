/**
 * T22 —— 流式可见文本：SSE 增量、attempt-end 语义、partial 持久边界。
 *
 * 覆盖报告 §8.5：
 *   - 界面可获得逐字增量（delta）与已提交事件（event）；
 *   - attempt 正常提交后不留 partial（完整文本已在 session 事件里）；
 *   - 生成中被中断时保留 partial 边界（供界面标注"输出中/已中断"）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { listStreamPartials } from "@deepseek-ai/exploration-domain/lib/store/stream-partials.mjs";
import { registerExplorationHttp } from "../lib/http.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

class StubAdapter extends LlmAdapter {
  constructor() { super(); this.queue = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream(options) {
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error("StubAdapter: script exhausted");
    const chunks = Array.isArray(entry) ? entry : entry.chunks;
    for (const chunk of chunks) {
      yield chunk;
      await new Promise((resolve) => setTimeout(resolve, 20)); // 让增量真实分帧到达
    }
    if (!Array.isArray(entry) && entry.hang) {
      // 永不自然结束：只有取消（abort）才会终止本次尝试。
      await new Promise((_resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error("aborted")); return; }
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
  }
}

function textChunks(value) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(value, (char) => ({ type: "text-delta", index: 0, text: char })),
    { type: "block-end", index: 0, block: { type: "text", text: value } },
    { type: "usage", usage: { inputTokens: 5, outputTokens: value.length } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

/** 产出部分文本后永不自然结束（模拟生成中被中断）。 */
function hangingTextChunks(value) {
  return {
    hang: true,
    chunks: [
      { type: "block-start", index: 0, blockType: "text" },
      ...Array.from(value, (char) => ({ type: "text-delta", index: 0, text: char })),
    ],
  };
}

function fakeRes() {
  const chunks = [];
  const res = {
    status: 0,
    chunks,
    writableEnded: false,
    writeHead(status) { res.status = status; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end() { res.writableEnded = true; },
    on() { return res; },
    once() { return res; },
  };
  return res;
}

function framesOf(res) {
  return res.chunks
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => JSON.parse(chunk.slice("data: ".length)));
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test("T22 流式：SSE 增量 + attempt-end committed + partial 清理", async (t) => {
  const home = makeTempDir("exploration-stream-home-");
  const cwd = makeTempDir("exploration-stream-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-stream", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-stream", dir: join(home, "profiles", "exploration-stream"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const { project } = await service.domain.createProject({ actor: "s1", name: "流式", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("main", { provider: "stub", model: "stub-s" }, project.id);

    // 捕获注册的 SSE 路由
    let route = null;
    registerExplorationHttp({ webServer: { register(value) { route = value; return () => {}; } } }, {
      service, api: service.api, ctx,
    });
    assert.ok(route, "应注册 HTTP 路由");

    stub.push(textChunks("流式输出验证"));
    const run = await service.adapter.start({
      commandId: "stream-cmd-1", role: "main", projectId: project.id, cwd, actor: "o1",
      opening: "请输出一段说明",
    });

    const res = fakeRes();
    const req = { url: `/api/exploration/runs/${run.run.runId}/stream?after=0`, method: "GET", on() { return req; } };
    await route.handler(req, res);
    // 等 committed 帧出现（并行跑套件时固定 sleep 不够）。
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (framesOf(res).some((frame) => frame.type === "attempt-end")) break;
      await sleep(50);
    }

    const frames = framesOf(res);
    const types = frames.map((frame) => frame.type);
    assert.equal(types[0], "ready", `首帧应为 ready：${types.join(",")}`);
    const deltas = frames.filter((frame) => frame.type === "delta");
    assert.ok(deltas.length >= 3, `应有逐字增量：${deltas.length}`);
    assert.equal(deltas.map((frame) => frame.text).join(""), "流式输出验证");
    assert.ok(frames.some((frame) => frame.type === "attempt-end" && frame.outcome?.kind === "committed"),
      `应报告 attempt 提交：${JSON.stringify(frames.filter((f) => f.type === "attempt-end"))}`);
    assert.ok(frames.some((frame) => frame.type === "event" && frame.event?.type === "turn/end"),
      "应下发已提交的 turn/end 事件");

    const partialsAfterCommit = await listStreamPartials(service.pctx, { runId: run.run.runId });
    assert.deepEqual(partialsAfterCommit, [], "提交后不应残留 partial");

    // 中断场景：产出部分文本后取消运行 → 保留 partial 边界。
    stub.push(hangingTextChunks("生成中的片段"));
    const hanging = await service.adapter.start({
      commandId: "stream-cmd-2", role: "main", projectId: project.id, cwd, actor: "o2",
      opening: "请长时间输出",
    });
    // 生成中：等 partial 边界真正落库（尾随 flush 最迟 250ms）。
    const partialDeadline = Date.now() + 10_000;
    let inflight = [];
    while (Date.now() < partialDeadline) {
      inflight = await listStreamPartials(service.pctx, { runId: hanging.run.runId });
      // 等尾随 flush 把已收到的全部增量写入（首个立即 flush 只有第一个字符）。
      if (inflight.length >= 1 && inflight[0].text.includes("生成中的片段")) break;
      await sleep(50);
    }
    assert.ok(inflight.length >= 1, `生成中应有 partial 边界：${JSON.stringify(inflight)}`);
    assert.match(inflight[0].text, /生成中的片段/);
    assert.ok(inflight[0].chunk_index >= 0);

    // 取消后：dsh 会把已交付的前缀以 interrupted 提交进 session（assistant/message），
    // 因此 partial 边界被清除——完整内容从此由持久事件承载，界面改标"已中断"。
    await service.adapter.cancel(hanging.run.runId, { cause: "user" });
    await sleep(600);
    const afterCancel = await listStreamPartials(service.pctx, { runId: hanging.run.runId });
    assert.deepEqual(afterCancel, [], "提交（含 interrupted）后 partial 边界应清除");
  } finally {
    await ctx.fiber.dispose();
  }
});
