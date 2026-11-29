/**
 * T15 —— 角色运行实际收到有限上下文包（而不是主群历史）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

class StubAdapter extends LlmAdapter {
  constructor() { super(); this.queue = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream() {
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error("StubAdapter: script exhausted");
    for (const chunk of entry) yield chunk;
  }
}

function text(value) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(value, (char) => ({ type: "text-delta", index: 0, text: char })),
    { type: "block-end", index: 0, block: { type: "text", text: value } },
    { type: "usage", usage: { inputTokens: 5, outputTokens: value.length } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

test("T15：运行开场注入上下文包，且主群历史不整段进入", async (t) => {
  const home = makeTempDir("exploration-ctx-home-");
  const cwd = makeTempDir("exploration-ctx-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-ctx", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-ctx", dir: join(home, "profiles", "exploration-ctx"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "c1", name: "上下文", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("main", { provider: "stub", model: "stub-c" }, project.id);
    for (let i = 1; i <= 12; i += 1) {
      await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: `历史消息 ${i}` });
    }

    stub.push(text("收到上下文"));
    const run = await service.adapter.start({
      commandId: "ctx-cmd-1", role: "main", projectId: project.id, cwd, actor: "o1",
      opening: "当前任务：处理最新一条目标",
    });
    // 条件等待：并行跑套件时固定 sleep 会抖动，等事件真正落定。
    const deadline = Date.now() + 10_000;
    let firstUser;
    while (Date.now() < deadline) {
      firstUser = run.agent.session.snapshotEvents().find((event) => event.type === "user/message");
      if (firstUser) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const body = JSON.stringify(firstUser?.data ?? {});
    assert.match(body, /# 上下文包 ENV-/, "开场应包含上下文包");
    assert.match(body, /授权范围版本/, "包含授权范围");
    assert.match(body, /最近用户消息/, "包含增量消息边界");
    // 12 条历史里只带最近 5 条（有界），不是整段主群历史。
    const mentioned = (body.match(/历史消息 \d+/g) ?? []).length;
    assert.ok(mentioned <= 5, `历史消息应被裁剪（实际 ${mentioned} 条）`);

    const envelopes = await store.runSerial((db) => db
      .prepare("SELECT id, budget_tokens, used_tokens FROM context_envelopes WHERE project_id = ?").all(project.id));
    assert.equal(envelopes.length, 1, "应持久化一次信封快照");
    assert.ok(envelopes[0].used_tokens <= envelopes[0].budget_tokens);
  } finally {
    await ctx.fiber.dispose();
  }
});
