/**
 * P0 最小运行证明（T09 验收）——参照 packages/core/agent-loop/tests/loop.spec.ts:33-57
 * 的桩 LLM harness 装配（LlmRuntime+SessionStore+SessionProjectionRegistry+
 * SystemPrompt+Tools+NativeToolExecutor+AgentRegistry+AgentLoop），但经真实
 * boot() 组合（test/profile/proof.patch.yml，含 JSONL 持久化与 sessionQuery 引擎），
 * 全程无外部副作用：DSH_HOME 指向测试临时目录，桩模型脚本内联，不触网。
 *
 * 六项证明：
 *   P1 Worker 会话创建：ctx.agents.create + agentPreset('exploration-worker') 挂载
 *      + setup 绑定业务 Attempt；桩模型驱动一次业务读取工具（read_record，
 *      fixture=本地临时材料库中的持久观察记录）。
 *   P2 session 事件流出现 tool/call 与 tool/result，且业务网关在 exploration-domain
 *      侧产生 tool-call 记录（planned→running→succeeded）。
 *   P3 负向：越权目标被网关拒绝（SCOPE_DENIED）；过期 fencing 的工具提交被拒绝
 *      （LEASE_EXPIRED，对照 Sorne attempts.mjs:1388-1393 门控语义）。
 *   P4 agent.cancel('user') 后 turn/end reason 落盘为 aborted（cause=user）。
 *   P5 重启查询：新上下文 ctx.sessionQuery 冷读该会话（observeSession source=prepared
 *      + readSession），事件 seq 连续。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import LlmRuntime, { LlmAdapter, ToolCallId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 桩 LLM 适配器（loop.spec mock-adapter.ts 的脚本化形态；条目=chunks|'hang'|fn）。 */
class StubAdapter extends LlmAdapter {
  constructor(script) {
    super();
    this.script = [...script];
    this.requests = [];
  }

  async resolveModel(provider, model) {
    return { provider, id: model, name: model };
  }

  async *stream(options) {
    this.requests.push(options);
    const entry = this.script.shift();
    if (entry === undefined) throw new Error("StubAdapter: script exhausted");
    if (entry === "hang") {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "partial" };
      await new Promise((_resolve, reject) => {
        const fail = () => reject(new Error("aborted"));
        if (options.signal?.aborted) { fail(); return; }
        options.signal?.addEventListener("abort", fail, { once: true });
      });
      return;
    }
    const chunks = typeof entry === "function" ? entry(options) : entry;
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw new Error("aborted");
      yield chunk;
    }
  }
}

/** 桩响应片段（loop.spec mock-adapter.ts 同形）。 */
function textChunks(text) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(text, (char) => ({ type: "text-delta", index: 0, text: char })),
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: text.length } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function toolCallChunks(rawCallId, name, args) {
  const callId = ToolCallId(rawCallId);
  const argumentsJson = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: "tool-call-delta", index: 0, id: callId, argumentsDelta: argumentsJson.slice(5) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: argumentsJson } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

function waitForIdle(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") {
        dispose();
        resolve();
      }
    });
  });
}

function waitForRunning(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "running") {
        dispose();
        resolve();
      }
    });
  });
}

/** 网关前置闸门入参（ToolExecution 最小投影；gateway.mjs 同一入口）。 */
function fakeExec(name, args, agent) {
  return { callId: `call-${Math.random().toString(36).slice(2)}`, rootCallId: "root", name, arguments: args, agent, signal: new AbortController().signal, token: Symbol("exec") };
}

test("P0 最小运行证明：Worker 会话 × 业务网关 × 事件流 × 负向 × 取消 × 重启冷读", async (t) => {
  const home = makeTempDir("exploration-proof-home-");
  const cwd = makeTempDir("exploration-proof-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  /* ── 启动真实组合 ── */
  const ctx = await boot("exploration-proof", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-proof", dir: join(home, "profiles", "exploration-proof"), home, cwd: process.cwd() });
  });
  const service = ctx.exploration;
  assert.equal(service.kind, "exploration-runtime");

  /* ── 业务侧 fixture：项目 + 意图 + 派发（真实库，临时目录） ── */
  const { project } = await service.domain.createProject({
    actor: "runtime-1",
    name: "P0 最小运行证明",
    scopeRules: { deny: ["https://denied.example.com"] },
  });
  const intentId = await (async () => {
    const store = await service.ready;
    return store.runSerial((db) => {
      const id = `I-${7000 + Math.floor(Math.random() * 2999)}`;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES (?, ?, NULL, '读取固定观察记录', '', 'collect', '[]', '[]', '[]', NULL, '[]', '', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'proof', 1, 0)`,
      ).run(id, project.id, now);
      return id;
    });
  })();
  const runtimeAgent = {};
  const rtBinding = service.bind(runtimeAgent, { projectId: project.id, actor: "runtime-1", role: "runtime" });
  const dispatched = await service.domain.dispatchAttempt({
    session: rtBinding.session, intentId, workerId: "w1", assignmentId: "ASM-PROOF-1",
  });

  /* ── P1：Worker 会话创建（agents.create + 角色预设 + setup 注入绑定） ── */
  const presets = ctx.get("agentPresets");
  const workerSessionId = SessionId("exploration-proof-worker");
  const handle = await ctx.agents.create({
    sessionId: workerSessionId,
    meta: { cwd, agentPreset: "exploration-worker" },
    agentOptions: { provider: "stub", model: "stub" },
    setup: async (agentCtx, agent) => {
      await presets.mount(agentCtx, "exploration-worker");
      // 业务绑定在创建窗口内完成（首个 prompt 装配前）：when 门与网关按此判定。
      service.bind(agent, {
        projectId: project.id, actor: "w1", role: "worker",
        attemptId: dispatched.attempt.id, fencingToken: dispatched.fencing_token,
      });
    },
  });
  const agent = handle.agent;
  assert.equal(agent.session.header.agentPreset, "exploration-worker");
  // 会话头 origin：session 层仅接受 'subagent'/undefined（core/session/src/index.ts:126-127），
  // 角色会话不带 origin——角色身份由 header.agentPreset 承载（证明记录见 notes §9）。
  assert.equal(agent.session.header.origin, undefined);

  // fixture（本地临时材料）：经 worker 绑定会话提交一条持久观察记录（A1 append_observation）。
  const binding = service.bindingOf(agent);
  const { submit } = await import("@deepseek-ai/exploration-domain/lib/store/record-service.mjs");
  const fixtureNote = `P0 证明固定观察（本地临时材料 ${cwd}）`;
  const fixtureReceipt = await submit(service.pctx, {
    session: binding.session,
    envelope: {
      submission_id: `PROOF-${Date.now()}`,
      attempt_id: dispatched.attempt.id,
      operations: [{ op: "append_observation", local_ref: "obs1", statement: fixtureNote }],
    },
  });
  const observationId = fixtureReceipt?.ids?.obs1;
  assert.ok(observationId, `fixture observation id missing: ${JSON.stringify(fixtureReceipt).slice(0, 300)}`);

  /* ── 桩模型：一次业务读取工具调用 + 收尾文本 ── */
  const adapter = new StubAdapter([
    toolCallChunks("proof-call-1", "read_record", { id: observationId }),
    textChunks("已读取固定观察记录，证明完成"),
  ]);
  ctx.llm.registerAdapter(["stub"], adapter);

  sendFollowup(agent, `请读取记录 ${observationId}`);
  await waitForIdle(ctx, agent);

  /* ── P2：session 事件流 tool/call + tool/result；网关产生 tool-call 记录 ── */
  const events = agent.session.snapshotEvents();
  const toolCall = events.findLast((e) => e.type === "tool/call");
  const toolResult = events.findLast((e) => e.type === "tool/result");
  assert.notEqual(toolCall, undefined, "session log has tool/call");
  assert.equal(toolCall.data.name, "read_record");
  assert.deepEqual(JSON.parse(toolCall.data.arguments), { id: observationId });
  assert.notEqual(toolResult, undefined, "session log has tool/result");
  assert.equal(toolResult.data.message.toolCallId, ToolCallId("proof-call-1"));
  assert.equal(toolResult.data.message.isError, false);
  assert.match(JSON.stringify(toolResult.data.message.content), /observation_id|记录|P0 证明固定观察/);
  const turnEnd = events.findLast((e) => e.type === "turn/end");
  assert.equal(turnEnd.data.reason.kind, "completed");
  // 网关记账（exploration-domain 侧可查）：attempt 下恰一条 tool_call，planned→running→succeeded。
  const store = await service.ready;
  const gatewayRows = await store.runSerial((db) => db
    .prepare("SELECT * FROM tool_calls WHERE project_id = ? AND attempt_id = ? ORDER BY created_seq")
    .all(project.id, dispatched.attempt.id));
  assert.equal(gatewayRows.length, 1);
  assert.equal(gatewayRows[0].tool_name, "read_record");
  assert.equal(gatewayRows[0].status, "succeeded");
  assert.notEqual(gatewayRows[0].started_at, null);
  assert.notEqual(gatewayRows[0].ended_at, null);

  /* ── P3a：越权工具调用被网关拒绝（SCOPE_DENIED；真实绑定 + 真实库） ── */
  const { gatewayPreExecute } = await import("../lib/gateway.mjs");
  const denied = await gatewayPreExecute(service, fakeExec("read_blob", { url: "https://denied.example.com/x" }, agent), async () => ({ kind: "allow" }));
  assert.equal(denied.kind, "deny");
  assert.equal(denied.info.code, "SCOPE_DENIED");

  /* ── P3b：过期 fencing 的工具提交被拒绝（LEASE_EXPIRED；Sorne attempts 门控语义） ── */
  await assert.rejects(
    () => service.domain.toolGateway({
      session: binding.session, action: "complete", attemptId: dispatched.attempt.id,
      toolCallId: gatewayRows[0].id, fencingToken: dispatched.fencing_token + 999,
      outcome: "succeeded", touchedTargets: [],
    }),
    (error) => error.code === "LEASE_EXPIRED",
  );

  /* ── P4：取消——agent.cancel('user') 后 turn/end reason=aborted 落盘 ── */
  const cancelSessionId = SessionId("exploration-proof-cancel");
  const cancelHandle = await ctx.agents.create({
    sessionId: cancelSessionId,
    meta: { cwd, agentPreset: "exploration-worker" },
    agentOptions: { provider: "stub", model: "stub" },
    setup: async (agentCtx, cancelAgent) => {
      await presets.mount(agentCtx, "exploration-worker");
      service.bind(cancelAgent, { projectId: project.id, actor: "w2", role: "worker" });
    },
  });
  const cancelAgent = cancelHandle.agent;
  adapter.script.push("hang");
  const running = waitForRunning(ctx, cancelAgent);
  sendFollowup(cancelAgent, "挂起的模型调用（将被取消）");
  await running;
  // 桩模型已进入挂起调用（stream 被拉起）。
  for (let i = 0; adapter.requests.length < 3 && i < 100; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(adapter.requests.length, 3);
  cancelAgent.cancel({ kind: "user" });
  await waitForIdle(ctx, cancelAgent);
  const cancelEvents = cancelAgent.session.snapshotEvents();
  const cancelTurnEnd = cancelEvents.findLast((e) => e.type === "turn/end");
  assert.equal(cancelTurnEnd.data.reason.kind, "aborted");
  assert.deepEqual(cancelTurnEnd.data.reason, { kind: "aborted", reason: { kind: "user" } });

  /* ── P5：重启查询——新上下文冷读并重放，事件连续 ── */
  await handle.dispose();
  await cancelHandle.dispose();
  await ctx.fiber.dispose();

  const ctx2 = await boot("exploration-proof", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-proof", dir: join(home, "profiles", "exploration-proof"), home, cwd: process.cwd() });
  });
  try {
      const query = ctx2.get("sessionQuery");
    assert.notEqual(query, undefined);
    // observeSession 冷读：prepared（持久层）来源 + 事件完整。
    const observation = await query.observeSession(workerSessionId);
    try {
      assert.equal(observation.source, "prepared");
      assert.equal(observation.header.id, workerSessionId);
      assert.equal(observation.header.agentPreset, "exploration-worker");
    } finally {
      observation[Symbol.dispose]();
    }
    // readSession 重放：seq 0..N-1 连续，关键事件齐全。
    const cold = await query.readSession(workerSessionId);
    assert.equal(cold.session.id, workerSessionId);
    assert.equal(cold.inheritedEventCount, 0);
    const seqs = cold.events.map((e) => e.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i));
    const coldCall = cold.events.findLast((e) => e.type === "tool/call");
    const coldResult = cold.events.findLast((e) => e.type === "tool/result");
    const coldTurnEnd = cold.events.findLast((e) => e.type === "turn/end");
    assert.equal(coldCall.data.name, "read_record");
    assert.equal(coldResult.data.message.toolCallId, ToolCallId("proof-call-1"));
    assert.equal(coldTurnEnd.data.reason.kind, "completed");
    // 取消会话同样冷读：turn/end aborted 已持久。
    const coldCancel = await query.readSession(cancelSessionId);
    const cancelEnd = coldCancel.events.findLast((e) => e.type === "turn/end");
    assert.equal(cancelEnd.data.reason.kind, "aborted");
    assert.deepEqual(cancelEnd.data.reason, { kind: "aborted", reason: { kind: "user" } });
    // 重启后的 exploration-domain 侧同样可查（同一数据根重新打开）。
    const service2 = ctx2.exploration;
    assert.equal(service2.dataDir, join(home, "exploration"));
    const store2 = await service2.ready;
    const rows2 = await store2.runSerial((db) => db
      .prepare("SELECT status, tool_name FROM tool_calls WHERE project_id = ? AND attempt_id = ?")
      .all(project.id, dispatched.attempt.id));
    assert.deepEqual(rows2.map((row) => ({ ...row })), [{ status: "succeeded", tool_name: "read_record" }]);
  } finally {
    await ctx2.fiber.dispose();
  }
});

function sendFollowup(agent, text) {
  agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
}
