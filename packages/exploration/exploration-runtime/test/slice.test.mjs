/**
 * T11/T12 纵向切片 —— 用户目标 → Planner 意图 → Orchestrator 派发 → Worker 证据。
 *
 * 真实组合（test/profile/proof.patch.yml：llm/session/持久化/checkpoint/sessionQuery/
 * 原生工具执行器/agent-loop/预设注册表 + exploration-runtime），桩 LLM 全程内联，
 * DSH_HOME 指向临时目录，无外部副作用。
 *
 * 每个环节都走原生链路，不绕过适配器：
 *   1. 用户消息经 exploration-domain 落库（messages.mjs，与 Sorne 同一命令）。
 *   2. Planner 原生 run（adapter.start）→ 桩模型发出 submit_plan 工具调用 →
 *      真实 receivePlanRevision 落库意图。
 *   3. Orchestrator 原生 run → 桩模型发出 submit_decision(assign_execution) →
 *      recordDecision + executeDecisionActions 建立租约与 Attempt。
 *   4. Worker 原生 run（attempt 模式绑定 attemptId+fencingToken）→ 桩模型发出
 *      submit_findings(append_observation) → 观察落库，网关记 tool_calls 一行。
 *
 * 交接（submitWorkerReport）当前没有模型可见工具（DEFERRED 清单），属 T13 段接线，
 * 本切片不伪造该环节。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId, createUserMessage as createUserMessageInput } from "@deepseek-ai/dsh-llm";

import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import { listIntents } from "@deepseek-ai/exploration-domain/lib/store/intents.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 桩 LLM 适配器（同 adapter/proof 测试形态）。 */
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
    for (const chunk of entry) yield chunk;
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

test("T11 纵向切片：用户目标 → Planner 意图 → 自动派发 → Worker 观察", async (t) => {
  const home = makeTempDir("exploration-slice-home-");
  const cwd = makeTempDir("exploration-slice-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-slice", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-slice", dir: join(home, "profiles", "exploration-slice"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    assert.equal(service.kind, "exploration-runtime");
    const adapter = service.adapter;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;
    const pctx = service.pctx;

    const { project } = await service.domain.createProject({
      actor: "slice-1",
      name: "T11 纵向切片",
      // 范围版本（§17）：提交计划需要项目存在当前范围版本；空 deny 即"允许清单外默认拒绝"。
      scopeRules: { deny: ["https://denied.example.com"] },
    });

    // 三个角色绑定到桩模型（T08 面；每角色独立 revision）。
    for (const role of ["planner", "main", "worker"]) {
      await adapter.setModelBinding(role, { provider: "stub", model: "stub-slice" }, project.id);
    }

    /* ── 1. 用户目标落库 ── */
    const created = await createUserMessage(pctx, {
      projectId: project.id,
      actor: "user",
      content: "调查登录流程中的接口调用与条件",
    });
    const userMessage = created.message;
    assert.ok(userMessage.id, `用户消息应有持久编号：${JSON.stringify(created)}`);

    /* ── 2. Planner 原生 run → submit_plan → 意图落库 ── */
    stub.push(toolCallChunks("slice-plan-1", "submit_plan", {
      plan_revision: "r1",
      rationale: "先确认登录入口与接口调用关系",
      intents: [
        {
          op: "create",
          local_ref: "i1",
          question: "登录流程调用了哪些接口，条件是什么",
          kind: "collect",
          success_criteria: "给出接口清单与调用条件",
          priority: 5,
        },
      ],
    }));
    stub.push(textChunks("计划已提交"));
    const plannerRun = await adapter.start({
      commandId: "slice-cmd-plan-1",
      role: "planner",
      projectId: project.id,
      cwd,
      actor: "planner-1",
      opening: "项目目标：调查登录流程中的接口调用与条件",
    });
    await waitForIdle(ctx, plannerRun.agent);
    assert.equal(plannerRun.agent.session.header.agentPreset, "exploration-planner");

    const planned = await listIntents(pctx, { projectId: project.id });
    const intentList = Array.isArray(planned) ? planned : planned.intents;
    assert.equal(intentList.length, 1, `计划应产生 1 个意图：${JSON.stringify(planned).slice(0, 400)}`);
    const intentId = intentList[0].id ?? intentList[0].intent_id;
    assert.ok(intentId, "意图应有持久编号");
    assert.equal(intentList[0].question, "登录流程调用了哪些接口，条件是什么");

    /* ── 3. Orchestrator 原生 run → submit_decision → 派发与租约 ── */
    stub.push(toolCallChunks("slice-decision-1", "submit_decision", {
      rationale: "意图可直接由单个 Worker 执行",
      source_message_id: userMessage.id,
      actions: [
        {
          action_kind: "assign_execution",
          idempotency_key: "slice-assign-1",
          payload: { intent_id: intentId, worker_id: "slice-worker-1" },
        },
      ],
    }));
    stub.push(textChunks("已派发"));
    const orchestratorRun = await adapter.start({
      commandId: "slice-cmd-decision-1",
      role: "planner",
      projectId: project.id,
      cwd,
      actor: "planner-1",
      opening: "请处理用户消息并决定派发",
    });
    await waitForIdle(ctx, orchestratorRun.agent);
    assert.equal(orchestratorRun.agent.session.header.agentPreset, "exploration-planner");

    const attemptRow = await store.runSerial((db) => db
      .prepare("SELECT id, fencing_token, status, worker_id FROM attempts WHERE project_id = ? AND intent_id = ?")
      .get(project.id, intentId));
    assert.ok(attemptRow, "派发应建立 Attempt（租约）");
    assert.equal(attemptRow.status, "leased");
    assert.equal(attemptRow.worker_id, "slice-worker-1");

    const decisionRow = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM orchestration_decisions WHERE project_id = ?").get(project.id).c);
    assert.equal(decisionRow, 1, "决定应持久化");

    const handledMessage = await store.runSerial((db) => db
      .prepare("SELECT status FROM messages WHERE project_id = ? AND id = ?").get(project.id, userMessage.id));
    assert.equal(handledMessage.status, "handled", "决定携带 source_message_id 时消息应置 handled");

    /* ── 4. Worker 原生 run（attempt 模式）→ submit_findings → 观察落库 ── */
    stub.push(toolCallChunks("slice-findings-1", "submit_findings", {
      note: "登录入口观察",
      append_observation: {
        statement: "登录表单提交到 /api/login，条件是 csrf token 存在",
        conditions: ["已加载登录页"],
      },
    }));
    stub.push(textChunks("观察已提交"));
    const workerRun = await adapter.start({
      commandId: "slice-cmd-worker-1",
      role: "worker",
      projectId: project.id,
      cwd,
      actor: "slice-worker-1",
      attemptId: attemptRow.id,
      fencingToken: attemptRow.fencing_token,
      opening: "请执行意图：" + intentId,
    });
    await waitForIdle(ctx, workerRun.agent);
    assert.equal(workerRun.agent.session.header.agentPreset, "exploration-worker");
    assert.equal(workerRun.run.status, "running");

    const observation = await store.runSerial((db) => db
      .prepare("SELECT id, statement FROM observations WHERE project_id = ?").get(project.id));
    assert.ok(observation, "观察应落库");
    assert.match(observation.statement, /\/api\/login/);

    // 网关记账：submit_findings 一调用一行，状态 succeeded（§10.2 一调用一 TC 编号）。
    const toolCall = await store.runSerial((db) => db
      .prepare("SELECT tool_name, status FROM tool_calls WHERE project_id = ? AND attempt_id = ?")
      .get(project.id, attemptRow.id));
    assert.deepEqual({ ...toolCall }, { tool_name: "submit_findings", status: "succeeded" });

    /* ── 5. 一条链可追溯：意图 → Attempt → run → 会话 ── */
    const runRow = await store.runSerial((db) => db
      .prepare("SELECT id, native_session_id, role, status FROM agent_runs WHERE project_id = ? AND role = 'worker'")
      .get(project.id));
    assert.equal(runRow.native_session_id, workerRun.run.sessionId);
    assert.equal(runRow.status, "running");

    const outbox = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM outbox WHERE project_id = ?").get(project.id).c);
    assert.ok(outbox > 0, "业务事件应进 outbox（P4 投影的输入）");

    /* ── 6. 重启后整链可回放（会话冷读 + 业务记录仍在） ── */
    const cold = await adapter.inspect(workerRun.run.runId);
    assert.ok(cold.eventCount > 0, "Worker 会话应可读");
    assert.equal(cold.header.agentPreset, "exploration-worker");
    void createUserMessageInput;
  } finally {
    await ctx.fiber.dispose();
  }
});
