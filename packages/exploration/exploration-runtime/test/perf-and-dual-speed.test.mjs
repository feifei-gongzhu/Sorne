/**
 * 性能优化与双速自适应架构回归测试：
 *   1. Direct/Campaign 双速建项、跳过开局 Planner、关闭 auto_expand 与原地升级；
 *   2. scheduler 逆序修复（同轮 dispatchAttempt + 入队 worker）与 reporter 的 review='clear' 门控；
 *   3. Verifier 角色插件导出与信封预算；
 *   4. LLM 传输层：Anthropic cache_control、OpenAI include_usage/cached_tokens/reasoning_content、429 retry-after；
 *   5. WakeHub 毫秒唤醒与 plannerTodos SQLite 持久化；
 *   6. 中文 Token 估算与小规模自适应信封提示。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

import { Context } from "@deepseek-ai/cordis";
import { createRuntime } from "../lib/runtime.mjs";
import { createScheduler } from "../lib/scheduler.mjs";
import { createOpenAiCompatibleAdapter, toAnthropicMessages, toOpenAiMessages } from "../lib/llm/openai-compatible.mjs";
import { handleExplorationRequest } from "../lib/http.mjs";
import { createProjectApi } from "../lib/api.mjs";
import { gatewayPreExecute, extractBashTargets } from "../lib/gateway.mjs";
import { WIRED_ENTRIES } from "../lib/roles/entries.mjs";
import { buildContextEnvelope, estimateTokens, ROLE_BUDGETS } from "@deepseek-ai/exploration-domain/lib/store/context-envelope.mjs";
import { recordProviderFailure } from "@deepseek-ai/exploration-domain/lib/store/provider-health.mjs";
import { submit } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { dispatchAttempt, toolGateway } from "@deepseek-ai/exploration-domain/lib/store/attempts.mjs";
import * as verifierRole from "../lib/roles/verifier.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-perf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Direct/Campaign 双速建项、同轮派发入队、关闭 auto_expand 与原地升级", async (t) => {
  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());
  const api = createProjectApi({ service, adapter: {} });

  // 1. direct 模式轻量建项：无需 scope/deliverables，自动创建高优意图并跳过开局 planner。
  const created = await handleExplorationRequest({
    service,
    api,
    method: "POST",
    pathname: "/api/exploration/projects",
    query: new URLSearchParams(),
    body: {
      name: "快速单点测试",
      goal: "检查 https://example.com/api/users 是否存在未授权访问",
      execution_mode: "direct",
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.execution_mode, "direct");
  assert.equal(created.body.project.auto_expand, 0);

  const projectId = created.body.project.id;
  const store = await service.ready;

  // 登记一个未锚定资产：验证 auto_expand=0 时不会生成 coverage_gap。
  await submit(service.pctx, {
    session: { project_id: projectId, actor: "worker-1", role: "worker" },
    envelope: {
      submission_id: "SUB-ASSET-1",
      operations: [{
        op: "register_asset",
        asset_type: "host",
        canonical_key: "https://example.com",
        original_input: "https://example.com",
        canonicalization_version: "v1",
      }],
    },
  });

  // 2. 单轮 scheduler.tick()：同一轮内必须把 intent 派发为 attempt 并直接入队给 worker（无 5s 逆序气泡）。
  const scheduler = createScheduler({ service, ownerId: "test-owner", driver: null });
  const tickRes = await scheduler.tick();
  const prjReport = tickRes.projects.find((p) => p.projectId === projectId);
  assert.ok(prjReport, "应调度到 direct 项目");

  const workerItems = store.db
    .prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND role = 'worker' AND source_kind = 'attempt'")
    .all(projectId);
  assert.equal(workerItems.length, 1, "同一轮 tick 内新意图应直接派发并入队给 worker");

  const gapItems = store.db
    .prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND source_kind = 'coverage_gap'")
    .all(projectId);
  assert.equal(gapItems.length, 0, "auto_expand=0 的 direct 项目不得触发 coverage_gap 外扩");

  // 3. 原地无损升级为 campaign 模式。
  const upgraded = await handleExplorationRequest({
    service,
    api,
    method: "PATCH",
    pathname: `/api/exploration/projects/${projectId}/mode`,
    query: new URLSearchParams(),
    body: { execution_mode: "campaign" },
  });
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.body.project.execution_mode, "campaign");
  assert.equal(upgraded.body.project.auto_expand, 1);

  await scheduler.stop();
});

test("Verifier 角色导出/预算与 reporter review='clear' 门控", async (t) => {
  assert.equal(verifierRole.name, "exploration-role-verifier");
  assert.equal(ROLE_BUDGETS.verifier, 12_000);

  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());

  const { project } = await service.domain.createProject({
    actor: "user",
    name: "复验门控测试",
    task: "测试漏洞门控",
    description: "测试",
    requirement: { goal: "测试", scope: "https://example.com", deliverables: "报告" },
  });
  const store = await service.ready;

  // 提交一个 confirmed + review='pending' 的漏洞。
  await submit(service.pctx, {
    session: { project_id: project.id, actor: "worker-1", role: "worker" },
    envelope: {
      submission_id: "SUB-VULN-1",
      operations: [
        {
          op: "append_observation",
          statement: "GET https://example.com/api/users 未携带凭据直接返回 200 OK 及用户列表",
          confidence: "observed",
          evidence: "GET /api/users -> 200 OK",
        },
        {
          op: "report_vulnerability",
          category: "idor",
          title: "未授权读取用户信息",
          severity: "high",
          location: "https://example.com/api/users",
          impact: "泄露用户资料",
        },
      ],
    },
  });

  const scheduler = createScheduler({ service, ownerId: "test-owner-2", driver: null });
  await scheduler.tick();

  // review='pending' 时不得入队 reporter，只应入队 verifier。
  const reporterBefore = store.db
    .prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND role = 'reporter'")
    .all(project.id);
  const verifierItems = store.db
    .prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND role = 'verifier'")
    .all(project.id);
  assert.equal(reporterBefore.length, 0, "review='pending' 时不得抢跑派发 reporter");
  assert.equal(verifierItems.length, 1, "应自动派发 verifier 复验");

  // 模拟复验通过（review='clear'）后再次 tick，应立即入队 reporter。
  store.db.prepare("UPDATE vulnerabilities SET review = 'clear' WHERE project_id = ?").run(project.id);
  await scheduler.tick();
  const reporterAfter = store.db
    .prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND role = 'reporter'")
    .all(project.id);
  assert.equal(reporterAfter.length, 1, "review='clear' 后应立即入队 reporter");

  await scheduler.stop();
});

test("WakeHub 毫秒唤醒与 plannerTodos SQLite 持久化恢复", async (t) => {
  const dataDir = makeTempDir(t);
  const service1 = createRuntime({ dataDir });
  const { project } = await service1.domain.createProject({
    actor: "user",
    name: "唤醒与持久化测试",
    task: "测试",
    description: "测试",
    requirement: { goal: "测试", scope: "https://example.com", deliverables: "报告" },
  });

  // 1. WakeHub 毫秒唤醒测试。
  const startAt = Date.now();
  const waiting = service1.waitWake(project.id, "worker", 10_000);
  setTimeout(() => service1.notifyWake(project.id, ["worker"]), 15);
  const woken = await waiting;
  assert.equal(woken, true);
  assert.ok(Date.now() - startAt < 1_000, "WakeHub 应在毫秒级唤醒而非等待 10s 超时");

  // 2. plannerTodos 写入后等待异步持久化落盘，新建实例应可完整恢复。
  service1.setPlannerTodoList(project.id, [
    { content: "步骤1：获取普通用户 Token", status: "completed" },
    { content: "步骤2：测试越权接口", status: "in_progress" },
  ]);
  await new Promise((r) => setTimeout(r, 80));
  await service1.close();

  const service2 = createRuntime({ dataDir });
  t.after(() => service2.close());
  const loaded = await service2.loadPlannerTodoList(project.id);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].status, "completed");
  assert.equal(loaded[1].content, "步骤2：测试越权接口");
});

test("中文 Token 估算、小规模自适应信封提示与 provider-health Retry-After", async (t) => {
  assert.ok(estimateTokens("你好世界") >= 3, "中文应按真实密度估算，不应低估成 1 token");
  assert.equal(estimateTokens("abcd"), 1);

  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());
  const { project } = await service.domain.createProject({
    actor: "user",
    name: "小规模信封测试",
    task: "测试",
    description: "测试",
    requirement: { goal: "测试", scope: "https://example.com", deliverables: "报告" },
  });

  const built = await buildContextEnvelope(service.pctx, { projectId: project.id, role: "worker" });
  assert.match(built.text, /无需先调 read_asset_tree/, "小规模项目 worker 信封应提示跳过读树");

  const rec = await recordProviderFailure(service.pctx, "ep-test", "rate_limit", { retryAfterMs: 4_000 });
  assert.ok(rec.next_retry_at, "应生成退避时间");
  const delta = Date.parse(rec.next_retry_at) - Date.now();
  assert.ok(delta >= 2_500 && delta <= 6_000, `retryAfterMs+Jitter 应在合理范围: ${delta}ms`);
});

test("LLM 传输层：Anthropic cache_control、OpenAI include_usage/reasoning_content 与 429 retry-after", async (t) => {
  const anthropicBuilt = toAnthropicMessages({
    system: "系统提示",
    messages: [{ role: "user", content: [{ type: "text", text: "测试" }] }],
  });
  assert.ok(Array.isArray(anthropicBuilt.system));
  assert.deepEqual(anthropicBuilt.system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(anthropicBuilt.messages[0].content[0].cache_control, { type: "ephemeral" });

  let lastReqBody = null;
  let mode = "ok";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    lastReqBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (mode === "429") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
      res.end(JSON.stringify({ error: { message: "too many requests" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先思考一下" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "结论" }, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } } })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const adapter = createOpenAiCompatibleAdapter({
    resolveConnection: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", apiType: "openai_chat" }),
  });

  const frames = [];
  for await (const f of adapter.stream({
    provider: "exploration:P1:worker",
    model: "deepseek-reasoner",
    system: "sys",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
  })) {
    frames.push(f);
  }
  assert.deepEqual(lastReqBody.stream_options, { include_usage: true });
  assert.ok(frames.some((f) => f.type === "reasoning-delta" && f.text === "先思考一下"));
  const usageFrame = frames.find((f) => f.type === "usage");
  assert.ok(usageFrame, "应发出 usage 帧");
  assert.equal(usageFrame.usage.cacheReadTokens, 80);
  assert.equal(usageFrame.usage.inputTokens, 20, "inputTokens 必须与 cacheReadTokens 互斥（prompt_tokens - cached）");
  assert.equal(usageFrame.usage.outputTokens, 20);
  assert.equal(usageFrame.usage.totalTokens, 120);

  mode = "429";
  await assert.rejects(
    async () => {
      for await (const _ of adapter.stream({
        provider: "exploration:P1:worker",
        model: "deepseek-reasoner",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
      })) { /* consume */ }
    },
    (err) => err?.code === "rate_limit" && err?.retryAfterMs === 3000,
  );
});

test("LLM 传输层深度回归：reasoning_content 回传、stream_options 400 自动降级缓存、Anthropic 互斥 usage", async (t) => {
  // 1. toOpenAiMessages 必须把 assistant 的 reasoning 块序列化为 reasoning_content
  const oaiMsgs = toOpenAiMessages({
    system: "sys",
    messages: [
      { role: "user", content: [{ type: "text", text: "查一下接口" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "先分析路径" },
          { type: "tool-call", id: "call_1", name: "http_request", arguments: "{\"url\":\"http://127.0.0.1/\"}" },
        ],
      },
    ],
  });
  const assistantMsg = oaiMsgs.find((m) => m.role === "assistant");
  assert.equal(assistantMsg.reasoning_content, "先分析路径");
  assert.equal(assistantMsg.tool_calls.length, 1);

  // 2. stream_options 400 自动降级 + 按 endpoint 缓存（第二次请求不再携带 stream_options）
  const seenRequests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seenRequests.push(body);
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: { usage: { input_tokens: 30, cache_read_input_tokens: 70, cache_creation_input_tokens: 10 } },
      })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
      return;
    }
    if (body.stream_options !== undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unknown field: stream_options" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "fallback-ok" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const chatAdapter = createOpenAiCompatibleAdapter({
    resolveConnection: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", apiType: "openai_chat" }),
  });

  // 第一次：携带 stream_options → 400 → 自动无 stream_options 重试成功
  let text1 = "";
  for await (const f of chatAdapter.stream({
    provider: "exploration:P2:worker",
    model: "compat-proxy",
    messages: [{ role: "user", content: [{ type: "text", text: "1" }] }],
    tools: [],
  })) {
    if (f.type === "text-delta") text1 += f.text;
  }
  assert.equal(text1, "fallback-ok");
  assert.equal(seenRequests.length, 2);
  assert.deepEqual(seenRequests[0].stream_options, { include_usage: true });
  assert.equal(seenRequests[1].stream_options, undefined);

  // 第二次：命中 endpoint 缓存，直接不带 stream_options（仅 1 次请求）
  let text2 = "";
  for await (const f of chatAdapter.stream({
    provider: "exploration:P2:worker",
    model: "compat-proxy",
    messages: [{ role: "user", content: [{ type: "text", text: "2" }] }],
    tools: [],
  })) {
    if (f.type === "text-delta") text2 += f.text;
  }
  assert.equal(text2, "fallback-ok");
  assert.equal(seenRequests.length, 3);
  assert.equal(seenRequests[2].stream_options, undefined);

  // 3. Anthropic usage 互斥语义
  const anthAdapter = createOpenAiCompatibleAdapter({
    resolveConnection: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", apiType: "anthropic" }),
  });
  const anthFrames = [];
  for await (const f of anthAdapter.stream({
    provider: "exploration:P2:worker",
    model: "claude-sonnet",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
  })) {
    anthFrames.push(f);
  }
  const anthUsage = anthFrames.find((f) => f.type === "usage")?.usage;
  assert.deepEqual(anthUsage, {
    inputTokens: 30,
    outputTokens: 15,
    cacheReadTokens: 70,
    cacheWriteTokens: 10,
    totalTokens: 125,
  });
});

test("http_batch_probe 并发探测独立 capture_id + 网关整批范围阻断", async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());

  const { project } = await service.domain.createProject({
    actor: "user",
    name: "批量探测测试",
    task: "测试 http_batch_probe",
    description: "测试",
    requirement: { goal: "测试", scope: `${base}/*`, deliverables: "观察" },
    scopeRules: { allow: [`${base}/*`], deny: [`${base}/forbidden/*`] },
  });

  const fakeAgent = { id: "agent-batch" };
  const binding = service.bind(fakeAgent, {
    projectId: project.id,
    actor: "verifier-1",
    role: "verifier",
    runId: "RUN-BATCH-1",
  });

  // 1. 空 requests 必须被网关拒绝（BAD_REQUEST）
  const emptyDecision = await gatewayPreExecute(
    service,
    { agent: fakeAgent, name: "http_batch_probe", arguments: { requests: [] } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(emptyDecision.kind, "deny");
  assert.equal(emptyDecision.info.code, "BAD_REQUEST");

  // 2. 只要批次中任意一条 URL 越界或命中 deny，网关必须整批拒绝（SCOPE_UNRESOLVED / SCOPE_DENIED）
  const oosDecision = await gatewayPreExecute(
    service,
    {
      agent: fakeAgent,
      name: "http_batch_probe",
      arguments: {
        requests: [
          { label: "ok", url: `${base}/a` },
          { label: "evil", url: "http://out-of-scope.invalid/secret" },
        ],
      },
    },
    async () => ({ kind: "allow" }),
  );
  assert.equal(oosDecision.kind, "deny");
  assert.equal(oosDecision.info.code, "SCOPE_UNRESOLVED");

  const denyDecision = await gatewayPreExecute(
    service,
    {
      agent: fakeAgent,
      name: "http_batch_probe",
      arguments: {
        requests: [
          { label: "ok", url: `${base}/a` },
          { label: "denied", url: `${base}/forbidden/admin` },
        ],
      },
    },
    async () => ({ kind: "allow" }),
  );
  assert.equal(denyDecision.kind, "deny");
  assert.equal(denyDecision.info.code, "SCOPE_DENIED");

  // 3. 全部在范围内时放行并并发执行，每条拿到互不冲突的 capture_id，坏项不拖垮整批
  const okExec = {
    agent: fakeAgent,
    name: "http_batch_probe",
    arguments: {
      requests: [
        { label: "r1", url: `${base}/a` },
        { label: "r2", url: `${base}/b` },
        { label: "r3", url: `${base}/c` },
      ],
    },
  };
  const allowDecision = await gatewayPreExecute(service, okExec, async () => ({ kind: "allow" }));
  assert.equal(allowDecision.kind, "allow");

  const entry = WIRED_ENTRIES.find((e) => e.name === "http_batch_probe");
  assert.ok(entry, "WIRED_ENTRIES 必须包含 http_batch_probe");
  const out = await entry.execute(
    {
      requests: [
        { label: "r1", url: `${base}/a` },
        { label: "r2", url: `${base}/b` },
        { label: "bad", url: "ftp://invalid.scheme/x" },
      ],
      concurrency: 3,
    },
    { service, exec: okExec, binding },
  );
  assert.equal(out.total, 3);
  assert.equal(out.succeeded, 2);
  assert.equal(out.failed, 1);
  assert.ok(out.results[0].capture_id);
  assert.ok(out.results[1].capture_id);
  assert.notEqual(out.results[0].capture_id, out.results[1].capture_id, "每条子请求必须分配独立 capture_id");
  assert.equal(out.results[2].ok, false);
});

test("toolGateway register_and_start 单事务直达 running 且保留租约过期扫描持久性", async (t) => {
  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());

  const { project } = await service.domain.createProject({
    actor: "user",
    name: "原子工具登记测试",
    task: "测试 register_and_start",
    description: "测试",
    requirement: { goal: "测试", scope: "http://127.0.0.1/*", deliverables: "观察" },
    scopeRules: { allow: ["http://127.0.0.1/*"], deny: [] },
  });
  const store = await service.ready;
  const now = new Date().toISOString();
  store.db.prepare(
    `INSERT INTO intents (id, project_id, kind, question, rationale, success_criteria, target_asset_ids, basis_refs,
       priority, status, created_at, created_by, created_seq, state_version)
     VALUES ('I-ATOM-1', ?, 'investigate', 'test', 'test', 'ok', '[]', '[]', 9, 'queued', ?, 'planner', 1, 1)`,
  ).run(project.id, now);

  const dispatched = await dispatchAttempt(service.pctx, {
    session: { project_id: project.id, actor: "scheduler", role: "runtime" },
    intentId: "I-ATOM-1",
    workerId: "worker-1",
    assignmentId: "ASM-ATOM-1",
    leaseTtlSec: 60,
  });
  const attempt = dispatched.attempt;
  const session = { project_id: project.id, actor: "worker-1", role: "worker" };

  // 1. 一次 register_and_start 直接落为 running 状态
  const started = await toolGateway(service.pctx, {
    session,
    attemptId: attempt.id,
    action: "register_and_start",
    toolName: "http_request",
    args: { url: "http://127.0.0.1/ping" },
    targets: ["http://127.0.0.1/ping"],
    fencingToken: dispatched.fencing_token ?? attempt.fencing_token,
  });
  assert.equal(started.tool_call.status, "running");
  assert.ok(started.tool_call.started_at);

  // 2. 人为过期租约后再次调用：必须抛 LEASE_EXPIRED，且 sweep 结果必须已持久化（attempt interrupted + running tc unknown）
  store.db.prepare("UPDATE attempts SET lease_expires_at = ? WHERE project_id = ? AND id = ?")
    .run("2020-01-01T00:00:00.000Z", project.id, attempt.id);
  await assert.rejects(
    () => toolGateway(service.pctx, {
      session,
      attemptId: attempt.id,
      action: "register_and_start",
      toolName: "http_request",
      args: { url: "http://127.0.0.1/ping2" },
      targets: ["http://127.0.0.1/ping2"],
      fencingToken: dispatched.fencing_token ?? attempt.fencing_token,
    }),
    (err) => err?.code === "LEASE_EXPIRED",
  );
  const attAfter = store.db.prepare("SELECT status FROM attempts WHERE project_id = ? AND id = ?").get(project.id, attempt.id);
  const tcAfter = store.db.prepare("SELECT status FROM tool_calls WHERE project_id = ? AND id = ?").get(project.id, started.tool_call.id);
  assert.equal(attAfter.status, "interrupted", "过期租约扫描必须落库而非被异常回滚");
  assert.equal(tcAfter.status, "unknown", "租约过期时在途调用必须落库为 unknown");
});

test("Direct 模式追问消息与完工汇报跳过 Planner + 单调工作记忆计数与六角色路由", async (t) => {
  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());
  const api = createProjectApi({ service, adapter: {} });

  const created = await handleExplorationRequest({
    service,
    api,
    method: "POST",
    pathname: "/api/exploration/projects",
    query: new URLSearchParams(),
    body: {
      name: "直连追问测试",
      goal: "验证 https://example.com/health",
      execution_mode: "direct",
    },
  });
  const projectId = created.body.project.id;
  const store = await service.ready;

  // 1. Direct 模式追问一条新用户消息 → tick 必须直接建高优意图并置 handled，绝不唤醒 planner
  const msgRes = await handleExplorationRequest({
    service,
    api,
    method: "POST",
    pathname: `/api/exploration/projects/${projectId}/messages`,
    query: new URLSearchParams(),
    body: { content: "顺便检查 https://example.com/metrics 是否暴露" },
  });
  assert.equal(msgRes.status, 201);
  const msgId = msgRes.body.message.id;

  // 插入一条 completion worker_report，验证 direct 模式自动标记 handled 不唤 planner
  const now = new Date().toISOString();
  const firstIntent = store.db.prepare("SELECT id FROM intents WHERE project_id = ? LIMIT 1").get(projectId);
  store.db.prepare(
    `INSERT INTO attempts (id, project_id, intent_id, assignment_id, worker_id, status, fencing_token, lease_expires_at,
       created_at, created_by, created_seq, state_version)
     VALUES ('ATT-DIR-1', ?, ?, 'ASM-DIR-1', 'worker-1', 'completed', 1, ?, ?, 'scheduler', 1, 1)`,
  ).run(projectId, firstIntent.id, now, now);
  store.db.prepare(
    `INSERT INTO worker_reports (id, project_id, intent_id, attempt_id, kind, task_question,
       actual_outcome, execution_status, content, omitted_sections, delivery_status,
       handling_status, created_at, created_by, created_seq)
     VALUES ('WR-DIR-1', ?, ?, 'ATT-DIR-1', 'completion', '', '已完成探测', 'completed', '{}', '[]', 'delivered', 'pending', ?, 'worker-1', 1)`,
  ).run(projectId, firstIntent.id, now);

  const scheduler = createScheduler({ service, ownerId: "test-direct", driver: null });
  await scheduler.tick();
  await scheduler.stop();

  const msgRow = store.db.prepare("SELECT status FROM messages WHERE project_id = ? AND id = ?").get(projectId, msgId);
  assert.equal(msgRow.status, "handled", "direct 模式追问消息应直接标记为 handled");
  const wrRow = store.db.prepare("SELECT handling_status FROM worker_reports WHERE project_id = ? AND id = ?").get(projectId, "WR-DIR-1");
  assert.equal(wrRow.handling_status, "handled", "direct 模式完工汇报应直接标记为 handled");
  const plannerItems = store.db.prepare("SELECT * FROM runtime_work_items WHERE project_id = ? AND role = 'planner'").all(projectId);
  assert.equal(plannerItems.length, 0, "direct 模式追问与完工汇报不得冷启动 planner");
  const intentsCount = store.db.prepare("SELECT COUNT(*) AS n FROM intents WHERE project_id = ?").get(projectId).n;
  assert.equal(intentsCount, 2, "建项意图 + 追问直连意图共 2 条");

  // 2. 单调工作记忆总计数（超过 24 条环形上限后仍单调递增）+ 内存 partial 清理
  for (let i = 0; i < 30; i += 1) {
    service.appendWorkingMemory("RUN-MEM-1", { kind: "open", nodeId: `N-${i}`, summary: `item ${i}` });
  }
  assert.equal(service.workingMemoryOf("RUN-MEM-1").length, 24);
  assert.equal(service.workingMemoryCountOf("RUN-MEM-1"), 30);
  service.clearWorkingMemory("RUN-MEM-1");
  assert.equal(service.workingMemoryCountOf("RUN-MEM-1"), 0);

  service.setStreamPartialMemory("RUN-MEM-1", "att-1", { text: "hello", chunkIndex: 2 });
  assert.equal(service.listStreamPartialMemory("RUN-MEM-1").length, 1);
  service.clearStreamPartialMemory("RUN-MEM-1");
  assert.equal(service.listStreamPartialMemory("RUN-MEM-1").length, 0);

  // 3. GET /projects/:id/roles 单事务返回完整 6 角色（含 verifier）
  const rolesRes = await handleExplorationRequest({
    service,
    api,
    method: "GET",
    pathname: `/api/exploration/projects/${projectId}/roles`,
    query: new URLSearchParams(),
  });
  assert.equal(rolesRes.status, 200);
  assert.deepEqual(
    rolesRes.body.roles.map((r) => r.role),
    ["main", "goals", "planner", "worker", "verifier", "reporter"],
  );
});

test("日志实测缺陷回归：submit_plan 容错编造 plan_run_id 与 @rev 后缀、信封去 @rev、crt.sh 白名单", async (t) => {
  assert.deepEqual(
    extractBashTargets('curl -s "https://crt.sh/?q=example.com&output=json"'),
    [],
    "crt.sh 应纳入公开情报白名单，避免误拦",
  );

  const dataDir = makeTempDir(t);
  const service = createRuntime({ dataDir });
  t.after(() => service.close());

  const { project } = await service.domain.createProject({
    actor: "user",
    name: "规划容错回归",
    task: "测试 submit_plan 容错",
    description: "测试",
    requirement: { goal: "测试", scope: "https://example.com/*", deliverables: "观察" },
    scopeRules: { allow: ["https://example.com/*"], deny: [] },
  });
  const store = await service.ready;
  const scopeRow = store.db.prepare("SELECT id, revision FROM scope_revisions WHERE project_id = ? LIMIT 1").get(project.id);
  const envBuilt = await buildContextEnvelope(service.pctx, { projectId: project.id, role: "planner" });
  assert.doesNotMatch(envBuilt.text, /@rev\d+/, "上下文包不得渲染易被误抄进 basis_refs 的 @rev 后缀");

  const submitPlanEntry = WIRED_ENTRIES.find((e) => e.name === "submit_plan");
  assert.ok(submitPlanEntry);
  const fakeAgent = { id: "agent-planner-tol" };
  const binding = service.bind(fakeAgent, {
    projectId: project.id,
    actor: "planner-driver",
    role: "planner",
    runId: "RUN-PLAN-TOL",
  });
  const res = await submitPlanEntry.execute(
    {
      plan_revision: "r1",
      plan_run_id: "plan-invented-by-model-r1",
      rationale: "开局验证",
      intents: [{
        op: "create",
        local_ref: "L1",
        question: "探测 https://example.com/ 首页指纹",
        kind: "collect",
        success_criteria: "获取首页响应头与指纹观察",
        basis_refs: [`${scopeRow.id}@rev${scopeRow.revision}`],
        priority: 8,
      }],
    },
    { service, binding },
  );
  assert.ok(res.plan_run_id, "应自动忽略模型编造的非 PR- plan_run_id 并成功提交计划");
  assert.equal(res.intents_created.length, 1);
});
