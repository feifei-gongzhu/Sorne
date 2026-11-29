/**
 * T23/T24 —— 主群 API 面：幂等写入、游标分页、增量订阅、阅读位置。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

test("主群 API：幂等写入 / 分页 / 订阅 / 阅读位置", async (t) => {
  const home = makeTempDir("exploration-api-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-api", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-api", dir: join(home, "profiles", "exploration-api"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const api = service.api;
    const { project } = await service.domain.createProject({ actor: "api-1", name: "T23 主群 API", scopeRules: { deny: [] } });

    /* 1. 幂等写入：同键同载荷返回原消息；同键异载荷冲突 */
    const first = await api.sendMessage({ projectId: project.id, content: "目标一", clientMessageId: "cm-1" });
    assert.equal(first.deduplicated, false);
    const replay = await api.sendMessage({ projectId: project.id, content: "目标一", clientMessageId: "cm-1" });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.message.id, first.message.id);

    await assert.rejects(
      () => api.sendMessage({ projectId: project.id, content: "另一个目标", clientMessageId: "cm-1" }),
      (error) => error.code === "IDEMPOTENCY_KEY_REUSED",
    );

    await api.sendMessage({ projectId: project.id, content: "目标二" });

    /* 2. 分页：sendMessage 即刻投影，可直接读 */
    const page = await api.feed(project.id, { limit: 2 });
    assert.equal(page.entries.length, 2);
    assert.equal(page.has_more, true);
    const page2 = await api.feed(project.id, { after: page.next_cursor, limit: 10 });
    assert.ok(page2.entries.length >= 1);
    const onlyMessages = await api.feed(project.id, { kinds: ["user.message"] });
    assert.equal(onlyMessages.entries.length, 2);

    /* 3. 订阅：先 upsert 已有，再 heartbeat */
    const seen = [];
    for await (const event of api.subscribe(project.id, { after: 0, interval: 20 })) {
      seen.push(event.type);
      if (seen.length >= 3) break;
    }
    assert.equal(seen[0], "upsert");
    assert.ok(seen.includes("heartbeat"), `订阅应给心跳：${seen.join(",")}`);

    /* 4. 阅读位置 */
    const pos = await api.readPosition(project.id, { userId: "u1" });
    assert.ok(pos.high_watermark >= 3);
    await api.markRead(project.id, { userId: "u1", seq: 2 });
    const after = await api.readPosition(project.id, { userId: "u1" });
    assert.equal(after.last_read_seq, 2);
    assert.equal(after.unread, pos.high_watermark - 2);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("主群 HTTP 适配：路由分发与幂等写入（不依赖真实 webServer）", async (t) => {
  const home = makeTempDir("exploration-http-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;
  const { handleExplorationRequest } = await import("../lib/http.mjs");

  const ctx = await boot("exploration-http", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-http", dir: join(home, "profiles", "exploration-http"), home, cwd: process.cwd() });
  });
  try {
    const service = ctx.exploration;
    const { project } = await service.domain.createProject({ actor: "http-1", name: "HTTP 面", scopeRules: { deny: [] } });
    const invoke = (method, pathname, { query = "", body = {} } = {}) => handleExplorationRequest({
      service, api: service.api, method, pathname: `/api/exploration${pathname}`,
      query: new URLSearchParams(query), body,
    });

    const list = await invoke("GET", "/projects");
    assert.equal(list.status, 200);
    assert.ok(list.body.projects.some((p) => p.id === project.id));

    const created = await invoke("POST", `/projects/${project.id}/messages`, { body: { content: "通过 HTTP 发的目标", clientMessageId: "http-1" } });
    assert.equal(created.status, 201);
    const replay = await invoke("POST", `/projects/${project.id}/messages`, { body: { content: "通过 HTTP 发的目标", clientMessageId: "http-1" } });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.message.id, created.body.message.id);

    const conflict = await invoke("POST", `/projects/${project.id}/messages`, { body: { content: "不同内容", clientMessageId: "http-1" } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_REUSED");

    const feed = await invoke("GET", `/projects/${project.id}/feed`, { query: "limit=10" });
    assert.equal(feed.status, 200);
    assert.ok(feed.body.entries.length >= 1);

    const read = await invoke("POST", `/projects/${project.id}/read`, { body: { user: "u1", seq: 1 } });
    assert.equal(read.status, 200);
    assert.equal(read.body.last_read_seq, 1);

    const missing = await invoke("GET", "/nope");
    assert.equal(missing.status, 404);
  } finally {
    await ctx.fiber.dispose();
  }
});
