/**
 * 上下文预算：工具返回必须遵守「摘要 + 指针」纪律。
 *
 * 背景（实测数据驱动，不是风格偏好）：
 *   - `http_request` 曾固定内联 8192 字节响应体。PRJ-0011 里有 attempt 单次跑了 232 个
 *     请求，光预览就可能 1.8 MB；而这些字节**已经**作为 blob + capture 落盘了。
 *   - `read_record` 曾返回整条记录全文（观察正文平均 1017 字节、最长 4665），
 *     PRJ-0011 共 213 次调用 ≈ 212 KB 历史。
 *   - 探索预设没有 compaction/pruner，这些正文会一直留在会话里直到撞窗口
 *     （dsh 把 context overflow 标为非重试，run 直接失败）。
 *
 * 本测试锁住补丁后的行为：默认只回摘要/小预览 + 可解引用指针，全文要显式索取。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";

import { makeTempDir, removeTempDir, seedIntent } from "./helpers.mjs";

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
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function toolCall(id, name, args) {
  const callId = ToolCallId(id);
  const json = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(0, 4) },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(4) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: json } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

function waitForIdle(ctx, agent) {
  if (agent.status === "idle") return Promise.resolve();
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") { dispose(); resolve(); }
    });
  });
}

/** 从会话日志里取指定 toolCallId 的工具结果 JSON（业务回执经 JSON 渲染）。 */
function toolResultValue(agent, callId) {
  const events = agent.session.snapshotEvents();
  const result = events.findLast(
    (event) => event.type === "tool/result" && event.data.message.toolCallId === ToolCallId(callId),
  );
  assert.notEqual(result, undefined, `会话里应有 ${callId} 的工具结果`);
  const content = result.data.message.content;
  const textPart = Array.isArray(content) ? content.find((part) => part?.type === "text")?.text : content;
  return JSON.parse(String(textPart));
}

async function setup(t) {
  const home = makeTempDir("context-budget-home-");
  const cwd = makeTempDir("context-budget-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;
  const ctx = await boot("context-budget", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", {
      name: "context-budget", dir: join(home, "profiles", "context-budget"), home, cwd: process.cwd(),
    });
  });
  const service = ctx.exploration;
  const adapter = service.adapter;
  const stub = new StubAdapter();
  ctx.llm.registerAdapter(["stub"], stub);
  await service.ready;
  return { ctx, service, adapter, stub, cwd };
}

/** 起一个本地服务，返回指定长度的 GBK 无关纯文本正文（便于精确计数）。 */
async function serveText(t, body) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });
  return server.address().port;
}

async function workerFixture(t, { scopeUrl }) {
  const env = await setup(t);
  const { project } = await env.service.domain.createProject({
    actor: "budget", name: "上下文预算",
    requirement: { goal: "验证返回纪律", scope: "本地", deliverables: "指针" },
    scopeRules: { allow: [scopeUrl], deny: [] },
  });
  await env.adapter.setModelBinding("worker", { provider: "stub", model: "stub-budget" }, project.id);
  const intentId = await seedIntent(env.service.pctx, project.id, { question: "预算纪律", kind: "collect" });
  const rt = env.service.bind({}, { projectId: project.id, actor: "runtime", role: "runtime" });
  const dispatched = await env.service.domain.dispatchAttempt({
    session: rt.session, intentId, workerId: "w-budget", assignmentId: "ASM-BUDGET-1",
  });
  return { ...env, project, intentId, dispatched };
}

test("http_request：默认只回 512 字节预览 + 可解引用的正文入口", async (t) => {
  const bigBody = "A".repeat(4096);
  const port = await serveText(t, bigBody);
  const f = await workerFixture(t, { scopeUrl: `http://127.0.0.1:${port}/*` });

  f.stub.push(toolCall("budget-http-1", "http_request", { url: `http://127.0.0.1:${port}/` }));
  f.stub.push(text("已采集"));
  const run = await f.adapter.start({
    commandId: "budget-cmd-http", role: "worker", projectId: f.project.id, cwd: f.cwd,
    actor: "w-budget", attemptId: f.dispatched.attempt.id, fencingToken: f.dispatched.fencing_token,
    opening: "采集首页",
  });
  await waitForIdle(f.ctx, run.agent);

  const value = toolResultValue(run.agent, "budget-http-1");
  assert.equal(value.status, 200);
  assert.equal(value.bytes, 4096, "证据必须是完整正文");
  assert.equal(value.body_preview.length, 512, `默认预览应 512 字节，实际 ${value.body_preview?.length}`);
  assert.equal(value.body_preview_truncated, true);
  assert.ok(value.capture_id, "必须给出 capture_id 作为正文指针");
  assert.match(value.body_read_hint ?? "", /read_evidence_slice/, "必须告诉模型怎么取全文");
});

test("http_request：preview_bytes 可显式放大，0 表示完全不内联", async (t) => {
  const bigBody = "B".repeat(2048);
  const port = await serveText(t, bigBody);
  const f = await workerFixture(t, { scopeUrl: `http://127.0.0.1:${port}/*` });

  f.stub.push(toolCall("budget-http-2", "http_request", { url: `http://127.0.0.1:${port}/`, preview_bytes: 1024 }));
  f.stub.push(text("一"));
  const run2 = await f.adapter.start({
    commandId: "budget-cmd-http-2", role: "worker", projectId: f.project.id, cwd: f.cwd,
    actor: "w-budget", attemptId: f.dispatched.attempt.id, fencingToken: f.dispatched.fencing_token,
    opening: "采集",
  });
  await waitForIdle(f.ctx, run2.agent);
  let value = toolResultValue(run2.agent, "budget-http-2");
  assert.equal(value.body_preview.length, 1024, `preview_bytes=1024 应生效，实际 ${value.body_preview?.length}`);

  f.stub.push(toolCall("budget-http-3", "http_request", { url: `http://127.0.0.1:${port}/`, preview_bytes: 0 }));
  f.stub.push(text("二"));
  const run3 = await f.adapter.start({
    commandId: "budget-cmd-http-3", role: "worker", projectId: f.project.id, cwd: f.cwd,
    actor: "w-budget", attemptId: f.dispatched.attempt.id, fencingToken: f.dispatched.fencing_token,
    opening: "采集",
  });
  await waitForIdle(f.ctx, run3.agent);
  value = toolResultValue(run3.agent, "budget-http-3");
  assert.equal(value.body_preview, null, "preview_bytes=0 时不应内联任何正文");
  assert.ok(value.capture_id, "但仍必须给 capture_id");
});

test("read_record：默认 summary 截断长字段并标出截断路径，view=full 返回全文", async (t) => {
  const f = await workerFixture(t, { scopeUrl: "http://127.0.0.1:9/*" });
  // 直接种一条长观察（1200 字符），模拟真实记录的正文规模。走 SQL 而不是 submit：
  // 这里要验的是「读取投影」，不是提交链（提交链另有测试覆盖）。
  const longStatement = "长观察正文-" + "x".repeat(1200);
  const observationId = "O-PRJ-0002-9001";
  const store = await f.service.ready;
  await store.runSerial((db) => db.prepare(
    `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions, created_at, created_by, created_seq)
     VALUES (?, ?, NULL, '{}', ?, '[]', ?, 'budget-seed', 9001)`,
  ).run(observationId, f.project.id, longStatement, new Date().toISOString()));

  // summary（默认）
  f.stub.push(toolCall("budget-rec-1", "read_record", { id: observationId }));
  f.stub.push(text("读1"));
  const run1 = await f.adapter.start({
    commandId: "budget-cmd-rec-1", role: "worker", projectId: f.project.id, cwd: f.cwd,
    actor: "w-budget", attemptId: f.dispatched.attempt.id, fencingToken: f.dispatched.fencing_token,
    opening: "读记录",
  });
  await waitForIdle(f.ctx, run1.agent);
  const summary = toolResultValue(run1.agent, "budget-rec-1");
  assert.equal(summary.view, "summary");
  assert.ok(summary.record.statement.length < longStatement.length, "summary 视图必须截断长正文");
  assert.match(summary.record.statement, /截断，原文 120\d 字符/);
  assert.ok(Array.isArray(summary.truncated_paths) && summary.truncated_paths.length >= 1,
    `应标出截断路径：${JSON.stringify(summary.truncated_paths)}`);
  assert.match(summary.full_read_hint ?? "", /view="full"/, "应提示如何取全文");

  // full（显式）
  f.stub.push(toolCall("budget-rec-2", "read_record", { id: observationId, view: "full" }));
  f.stub.push(text("读2"));
  const run2 = await f.adapter.start({
    commandId: "budget-cmd-rec-2", role: "worker", projectId: f.project.id, cwd: f.cwd,
    actor: "w-budget", attemptId: f.dispatched.attempt.id, fencingToken: f.dispatched.fencing_token,
    opening: "读记录全文",
  });
  await waitForIdle(f.ctx, run2.agent);
  const full = toolResultValue(run2.agent, "budget-rec-2");
  assert.equal(full.view, "full");
  assert.equal(full.record.statement, longStatement, "full 视图必须原文返回");
  assert.equal(full.truncated_paths, undefined, "full 视图不应有截断标记");
});

test("read_record：reporter 角色默认 full（写报告不能被截断）", async (t) => {
  const f = await workerFixture(t, { scopeUrl: "http://127.0.0.1:9/*" });
  const longStatement = "报告证据正文-" + "y".repeat(1200);
  const observationId = "O-PRJ-0002-9002";
  const store = await f.service.ready;
  await store.runSerial((db) => db.prepare(
    `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions, created_at, created_by, created_seq)
     VALUES (?, ?, NULL, '{}', ?, '[]', ?, 'budget-seed', 9002)`,
  ).run(observationId, f.project.id, longStatement, new Date().toISOString()));

  await f.adapter.setModelBinding("reporter", { provider: "stub", model: "stub-budget" }, f.project.id);
  f.stub.push(toolCall("budget-rep-1", "read_record", { id: observationId }));
  f.stub.push(text("写报告"));
  const run = await f.adapter.start({
    commandId: "budget-cmd-rep-1", role: "reporter", projectId: f.project.id, cwd: f.cwd,
    actor: "reporter-driver", opening: "为该漏洞撰写报告",
  });
  await waitForIdle(f.ctx, run.agent);

  const value = toolResultValue(run.agent, "budget-rep-1");
  assert.equal(value.view, "full", "reporter 默认必须是 full");
  assert.equal(value.record.statement, longStatement, "reporter 必须拿到完整正文");
});
