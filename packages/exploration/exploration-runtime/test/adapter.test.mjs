/**
 * NativeAgentAdapter 集成测试（T10）——真实 boot 组合（test/profile/proof.patch.yml
 * 同款：llm/session/persistence/checkpoint/sessionQuery/agent-loop/预设链），桩 LLM
 * 全程内联，DSH_HOME 指向临时目录，无外部副作用。
 *
 * 覆盖：
 *   1. start 正向：runId/sessionId 业务侧预生成并随 planned 行持久；创建后
 *      markRunStarted；会话头断言 agentPreset 落盘（origin 契约修正=裁决 A：
 *      origin 保持 undefined 并锁死）。
 *   2. start 幂等：同 commandId 重放返回同 run/同 live agent，不重复登记。
 *   3. events：session/event 按 sessionId 过滤的 AsyncIterable，游标=seq、流内
 *      连续（listener.ts:111-125 seq-gap 语义），after 游标续读。
 *   4. inspect：observeSession 包装（source/header/cursor）。
 *   5. cancel 进程内：agent.cancel({kind:'user'}) → turn/end aborted + run ended 回执。
 *   6. cancel 重启路径：run=running 但 agent 不在本进程（ctx1 dispose 模拟崩溃）→
 *      ctx2 经 ctx.agents.resume 拉起再取消 → run ended（cancel_cause 落库）。
 *   7. configuration_revision：绑定 revision 递增后新 run 使用新 model。
 *   8. ended 命令重放拒绝（PRECONDITION_INVALID）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 桩 LLM 适配器（同 proof.test.mjs 形态：脚本条目 chunks|'hang'，记录请求）。 */
class StubAdapter extends LlmAdapter {
  constructor() {
    super();
    this.queue = [];
    this.requests = [];
  }

  push(...entries) {
    this.queue.push(...entries);
  }

  async resolveModel(provider, model) {
    return { provider, id: model, name: model };
  }

  async *stream(options) {
    this.requests.push(options);
    const entry = this.queue.shift();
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
    for (const chunk of entry) {
      if (options.signal?.aborted) throw new Error("aborted");
      yield chunk;
    }
  }
}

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
  // 竞态修正：状态可能在本调用之前就已收敛，先查当前状态再装监听。
  if (agent.status === "idle") return Promise.resolve();
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") {
        dispose();
        resolve();
      }
    });
  });
}

/** 从事件流收集到谓词命中为止（退出即 dispose 监听）。 */
async function collectUntil(stream, predicate, timeoutMs = 8000) {
  const out = [];
  const deadline = Date.now() + timeoutMs;
  for await (const event of stream) {
    out.push(event);
    if (predicate(event)) return out;
    if (Date.now() > deadline) throw new Error(`collectUntil 超时（已收 ${out.length} 事件）`);
  }
  return out;
}

/** 有界等待（桩请求计数等异步收敛）。 */
async function until(getter, expect, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (getter() === expect) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(getter(), expect);
}

test("NativeAgentAdapter：start 幂等 / origin 修正 / events / inspect / cancel / 重启取消 / 绑定修订", async (t) => {
  const home = makeTempDir("exploration-adapter-home-");
  const cwd = makeTempDir("exploration-adapter-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-adapter", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-adapter", dir: join(home, "profiles", "exploration-adapter"), home, cwd: process.cwd() });
  });
  const service = ctx.exploration;
  const adapter = service.adapter;
  assert.equal(adapter.constructor.name, "NativeAgentAdapter");
  const stub = new StubAdapter();
  ctx.llm.registerAdapter(["stub"], stub);

  // 业务 fixture：项目 + 意图 + 派发（worker Attempt，网关 attempt 模式用）。
  const { project } = await service.domain.createProject({ actor: "runtime-1", name: "T10 适配器测试" });
  const store = await service.ready;
  const intentId = await store.runSerial((db) => {
    const id = `I-${7000 + Math.floor(Math.random() * 2999)}`;
    db.prepare(
      `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
         basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
         deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
         created_at, created_by, created_seq, updated_seq)
       VALUES (?, ?, NULL, '读取固定观察记录', '', 'collect', '[]', '[]', '[]', NULL, '[]', '', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 't10', 1, 0)`,
    ).run(id, project.id, new Date().toISOString());
    return id;
  });
  const rtAgent = {};
  const rtBinding = service.bind(rtAgent, { projectId: project.id, actor: "runtime-1", role: "runtime" });
  const dispatched = await service.domain.dispatchAttempt({
    session: rtBinding.session, intentId, workerId: "w1", assignmentId: "ASM-T10-1",
  });

  // 角色模型绑定（初版 stub-a；configuration_revision=1）。
  const bound = await adapter.setModelBinding("worker", { provider: "stub", model: "stub-a" }, project.id);
  assert.equal(bound.revision, 1);
  /* ── 1. start 正向 + origin 修正断言（裁决 A） ── */
  const started = await adapter.start({
    commandId: "cmd-1", role: "worker", projectId: project.id, cwd,
    actor: "w1", attemptId: dispatched.attempt.id, fencingToken: dispatched.fencing_token,
  });
  assert.equal(started.idempotent, false);
  assert.equal(started.run.status, "running");
  assert.equal(started.run.sessionId, `explore-${started.run.runId}`);
  const agent1 = started.agent;
  assert.equal(agent1.session.header.agentPreset, "exploration-worker");
  assert.notEqual(agent1.session.header.agentPreset, undefined);
  // 裁决 A 锁死：会话头 origin 保持 undefined（session 层仅接受 'subagent'/undefined，
  // core/session/src/index.ts:126-127）；角色身份由 agentPreset + agent_runs 映射承载。
  assert.equal(agent1.session.header.origin, undefined);
  const runRow = await adapter.getModelBinding("worker", project.id);
  assert.equal(runRow.revision, 1);

  /* ── 3a. events 全流：订阅先于驱动，tool/call + tool/result + turn/end 连续 ── */
  const stream1 = adapter.events(started.run.runId, { after: null });
  // 桩条目先入队（stream 首次 next 即消费），再 followup 驱动。
  stub.push(toolCallChunks("t10-call-1", "read_record", { id: project.id }));
  stub.push(textChunks("第一轮完成"));
  stub.push(textChunks("第二轮完成"));
  agent1.followup(createUserMessage({ content: [{ type: "text", text: `读取记录` }], source: { kind: "user" } }));
  const turn1 = await collectUntil(stream1, (event) => event.type === "turn/end");
  const types1 = turn1.map((e) => e.type);
  assert.ok(types1.includes("user/message"), `流含 user/message：${types1.join(",")}`);
  assert.ok(types1.includes("tool/call"), `流含 tool/call：${types1.join(",")}`);
  assert.ok(types1.includes("tool/result"), `流含 tool/result：${types1.join(",")}`);
  const seqs1 = turn1.map((e) => e.seq);
  // 订阅点之前已有会话创建事件（seq 0..n-1 不经本流）：流内只要求严格 +1 连续。
  assert.deepEqual(seqs1, seqs1.map((_, i) => seqs1[0] + i));
  const toolCall = turn1.find((e) => e.type === "tool/call");
  // 网关记账：业务读取经 pre-execute/result 网关落 tool_calls 行。
  const gatewayRows = await store.runSerial((db) => db
    .prepare("SELECT tool_name, status FROM tool_calls WHERE project_id = ? AND attempt_id = ?")
    .all(project.id, dispatched.attempt.id));
  assert.deepEqual(gatewayRows.map((r) => ({ ...r })), [{ tool_name: "read_record", status: "succeeded" }]);
  await waitForIdle(ctx, agent1);
  /* ── 3b. events after 游标续读：第二轮事件 seq 全部 > 第一轮 turn/end ── */
  const afterSeq = turn1[turn1.length - 1].seq;
  const stream2 = adapter.events(started.run.runId, { after: afterSeq });
  agent1.followup(createUserMessage({ content: [{ type: "text", text: "第二轮" }], source: { kind: "user" } }));
  const turn2 = await collectUntil(stream2, (event) => event.type === "turn/end");
  assert.ok(turn2.length > 0);
  for (const event of turn2) assert.ok(event.seq > afterSeq, `after 游标后事件 seq ${event.seq} > ${afterSeq}`);
  const seqs2 = turn2.map((e) => e.seq);
  assert.deepEqual(seqs2, seqs2.map((_, i) => afterSeq + 1 + i));
  await waitForIdle(ctx, agent1);
  /* ── 2. start 幂等：同 commandId 重放返回同 run/同 live agent ── */
  const replay = await adapter.start({
    commandId: "cmd-1", role: "worker", projectId: project.id, cwd, actor: "w1",
    attemptId: dispatched.attempt.id, fencingToken: dispatched.fencing_token,
  });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.run.runId, started.run.runId);
  assert.equal(replay.agent, agent1);
  const runCount = await store.runSerial((db) => db
    .prepare("SELECT COUNT(*) AS c FROM native_command_receipts WHERE command_id = ?").get("cmd-1").c);
  assert.equal(runCount, 1);
  /* ── 4. inspect：observeSession 包装 ── */
  const inspection = await adapter.inspect(started.run.runId);
  assert.equal(inspection.source, "live");
  assert.equal(inspection.header.id, SessionId(started.run.sessionId));
  assert.equal(inspection.header.agentPreset, "exploration-worker");
  assert.ok(inspection.eventCount > 0);
  /* ── 5. cancel 进程内：hang run → cancel → turn/end aborted + run ended ── */
  stub.push("hang");
  const hangStart = await adapter.start({
    commandId: "cmd-hang", role: "worker", projectId: project.id, cwd, actor: "w2",
  });
  const hangAgent = hangStart.agent;
  const running = waitForRunning(ctx, hangAgent);
  hangAgent.followup(createUserMessage({ content: [{ type: "text", text: "挂起" }], source: { kind: "user" } }));
  await running;
  await until(() => stub.requests.length, 4);
  const receipt = await adapter.cancel(hangStart.run.runId, { cause: "user" });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.cause, "user");
  assert.equal(receipt.resumed, false);
  await waitForIdle(ctx, hangAgent);
  const hangEnd = hangAgent.session.snapshotEvents().findLast((e) => e.type === "turn/end");
  assert.equal(hangEnd.data.reason.kind, "aborted");
  const hangRun = await store.runSerial((db) => db
    .prepare("SELECT status, end_reason FROM agent_runs WHERE id = ?").get(hangStart.run.runId));
  assert.deepEqual({ ...hangRun }, { status: "cancelled", end_reason: "cancelled:user" });
  /* ── 8. ended 命令重放拒绝 ── */
  await assert.rejects(
    () => adapter.start({ commandId: "cmd-hang", role: "worker", projectId: project.id, cwd, actor: "w2" }),
    (error) => error.code === "PRECONDITION_INVALID",
  );
  /* ── 7. configuration_revision：绑定修订后新 run 用新 model ── */
  const rebound = await adapter.setModelBinding("worker", { provider: "stub", model: "stub-b" }, project.id);
  assert.equal(rebound.revision, 2);
  stub.push(textChunks("新绑定下的 run"));
  const run2 = await adapter.start({
    commandId: "cmd-2", role: "worker", projectId: project.id, cwd, actor: "w3",
    opening: "第二轮绑定验证",
  });
  await waitForIdle(ctx, run2.agent);
  const lastRequest = stub.requests[stub.requests.length - 1];
  assert.equal(lastRequest.model, "stub-b");
  assert.equal(run2.binding.model, "stub-b");
  /* ── 6. cancel 重启路径：run=running、agent 不在本进程 → resume 拉起再取消 ── */
  stub.push("hang");
  const crashStart = await adapter.start({
    commandId: "cmd-crash", role: "worker", projectId: project.id, cwd, actor: "w4",
  });
  const crashAgent = crashStart.agent;
  const crashRunning = waitForRunning(ctx, crashAgent);
  crashAgent.followup(createUserMessage({ content: [{ type: "text", text: "崩溃前挂起" }], source: { kind: "user" } }));
  await crashRunning;
  await until(() => stub.requests.length, 6);
  // 崩溃模拟：不取消、不落定，直接卸载整个组合（优雅 dispose 会落 aborted closer——
  // 与真实进程死亡的差异在断言里按宿主语义如实处理）。
  await ctx.fiber.dispose();
  const ctx2 = await boot("exploration-adapter", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-adapter", dir: join(home, "profiles", "exploration-adapter"), home, cwd: process.cwd() });
  });
  try {
    const adapter2 = ctx2.exploration.adapter;
    const stub2 = new StubAdapter();
    ctx2.llm.registerAdapter(["stub"], stub2);
    // 重启后先冷读（会话未在本进程加载 → source=prepared），再走崩溃取消路径
    // （cancel 会 resume 会话，之后它在本进程就是 live，顺序不能颠倒）。
    const coldInspect = await adapter2.inspect(crashStart.run.runId);
    assert.equal(coldInspect.source, "prepared");
    assert.ok(coldInspect.eventCount > 0);
    const crashReceipt = await adapter2.cancel(crashStart.run.runId, { cause: "user" });
    assert.equal(crashReceipt.accepted, true);
    assert.equal(crashReceipt.resumed, true);
    const store2 = await ctx2.exploration.ready;
    const crashRow = await store2.runSerial((db) => db
      .prepare("SELECT status, end_reason FROM agent_runs WHERE id = ?").get(crashStart.run.runId));
    assert.deepEqual({ ...crashRow }, { status: "cancelled", end_reason: "cancelled:user" });
    // 重启后新 run 的 events 流仍可用（ctx2 的 session/event 通道）。
    const newRun = await adapter2.start({
      commandId: "cmd-3", role: "worker", projectId: project.id, cwd, actor: "w5",
    });
    const stream3 = adapter2.events(newRun.run.runId, { after: null });
    stub2.push(textChunks("重启后的 run"));
    newRun.agent.followup(createUserMessage({ content: [{ type: "text", text: "重启后驱动" }], source: { kind: "user" } }));
    const tail = await collectUntil(stream3, (event) => event.type === "turn/end");
    assert.ok(tail.some((e) => e.type === "user/message"));
    await waitForIdle(ctx2, newRun.agent);
  } finally {
    await ctx2.fiber.dispose();
  }
});

function waitForRunning(ctx, agent) {
  if (agent.status === "running") return Promise.resolve();
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "running") {
        dispose();
        resolve();
      }
    });
  });
}
