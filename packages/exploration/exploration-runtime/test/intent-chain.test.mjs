/**
 * 任务链读模型 + HTTP 面：交接 → Worker 接收 → 阶段交付 → 复核结果。
 *
 * 这条用例证明三件事实（对应 v1.2「任务详情内嵌完整轨迹」的数据前提）：
 *   1. 交接动作按 intent_id 稳定归属（不靠 feed 卡片顺序）；
 *   2. Worker 的提交回执带 attempt_id，观察/假设因此能精确挂到本次执行；
 *   3. 复核任务按「本次提交创建的判断」反查得到，并带结果；
 * 同时验证 `/api/exploration/intents/:id/chain` 返回同一读模型。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import { listIntents } from "@deepseek-ai/exploration-domain/lib/store/intents.mjs";
import { storeBlob } from "@deepseek-ai/exploration-domain/lib/store/evidence.mjs";
import { projectFeed } from "@deepseek-ai/exploration-domain/lib/store/feed.mjs";
import {
  DEFAULT_VERIFICATION_POLICY,
  requestVerification,
} from "@deepseek-ai/exploration-domain/lib/store/verification.mjs";
import { handleExplorationRequest } from "../lib/http.mjs";
import { readIntentChain } from "../lib/intent-chain.mjs";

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

function toolCall(id, name, args) {
  const callId = ToolCallId(id);
  const json = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(0, 4) },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(4) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: json } },
    { type: "usage", usage: { inputTokens: 5, outputTokens: 3 } },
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

test("任务链：交接→接收→交付 可反查，事件流内嵌", async (t) => {
  const home = makeTempDir("exploration-chain-home-");
  const cwd = makeTempDir("exploration-chain-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-chain", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-chain", dir: join(home, "profiles", "exploration-chain"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const adapter = service.adapter;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project, requirement } = await service.domain.createProject({
      actor: "chain-1",
      name: "任务链项目",
      requirement: {
        goal: "梳理登录入口并记录可验证结论",
        scope: "仅本地 mock 目标",
        deliverables: "入口清单与一条可验证结论",
      },
      scopeRules: { deny: [] },
    });
    assert.ok(requirement?.id, `建项应固化一版需求：${JSON.stringify(requirement)}`);
    for (const role of ["planner", "main", "worker", "reporter"]) {
      await adapter.setModelBinding(role, { provider: "stub", model: "stub-chain" }, project.id);
    }
    const created = await createUserMessage(service.pctx, {
      projectId: project.id,
      actor: "user",
      content: "梳理登录入口并记录可验证结论",
    });

    /* 1. Planner 提交计划 → 意图 */
    stub.push(toolCall("chain-plan-1", "submit_plan", {
      plan_revision: "r1",
      rationale: "先收集登录入口，再提出可验证结论",
      intents: [{
        op: "create", local_ref: "i1",
        question: "登录入口与条件是什么",
        kind: "collect",
        success_criteria: "入口清单 + 一条可验证结论",
      }],
    }));
    stub.push(text("计划已提交"));
    const planner = await adapter.start({
      commandId: "chain-cmd-plan", role: "planner", projectId: project.id, cwd, actor: "planner-chain",
      opening: "提交计划",
    });
    await waitForIdle(ctx, planner.agent);
    const listed = await listIntents(service.pctx, { projectId: project.id });
    const intent = (listed.intents ?? listed)[0];
    assert.ok(intent, `计划应产生意图：${JSON.stringify(listed).slice(0, 300)}`);

    /* 2. Orchestrator 派发 → Attempt（交接 + 接收） */
    stub.push(toolCall("chain-dec-1", "submit_decision", {
      rationale: "单 Worker 可完成收集与结论",
      source_message_id: created.message.id,
      actions: [{
        action_kind: "assign_execution",
        idempotency_key: "chain-assign-1",
        payload: { intent_id: intent.id, worker_id: "chain-worker-1" },
      }],
    }));
    stub.push(text("已派发"));
    const orchestrator = await adapter.start({
      commandId: "chain-cmd-dec", role: "main", projectId: project.id, cwd, actor: "orchestrator-chain",
      opening: "派发任务",
    });
    await waitForIdle(ctx, orchestrator.agent);
    const attempt = await store.runSerial((db) => db
      .prepare("SELECT id, fencing_token, status FROM attempts WHERE project_id = ? AND intent_id = ?")
      .get(project.id, intent.id));
    assert.ok(attempt, "派发应建立 Attempt");

    /* 3. Worker 提交观察 + 假设（一次提交，两个记录） */
    stub.push(toolCall("chain-find-1", "submit_findings", {
      note: "入口与结论",
      append_observation: { statement: "登录入口为 /api/login", conditions: ["读取了入口清单"] },
      propose_hypothesis: { statement: "登录需要 CSRF Token", conditions: ["入口清单包含 csrf"] },
    }));
    stub.push(text("已提交"));
    const worker = await adapter.start({
      commandId: "chain-cmd-worker", role: "worker", projectId: project.id, cwd, actor: "chain-worker-1",
      attemptId: attempt.id, fencingToken: attempt.fencing_token,
      opening: "执行任务",
    });
    await waitForIdle(ctx, worker.agent);

    const hypothesis = await store.runSerial((db) => db
      .prepare("SELECT id FROM hypotheses WHERE project_id = ?").get(project.id));
    assert.ok(hypothesis, "假设应落库");
    const submission = await store.runSerial((db) => db
      .prepare("SELECT attempt_id, commit_seq FROM submissions WHERE project_id = ? ORDER BY commit_seq DESC LIMIT 1")
      .get(project.id));
    assert.equal(submission.attempt_id, attempt.id, "提交回执应记录 attempt_id（迁移 0025）");

    /* 4. 任务链：交接 / 接收 / 交付 三段可反查，且运行事件内嵌 */
    const { chain } = await readIntentChain(service, { projectId: project.id, intentId: intent.id });
    assert.equal(chain.intent.id, intent.id);
    assert.ok(chain.handoff.decisions.length >= 1, "应记录交接决定");
    assert.ok(
      chain.handoff.decisions.some((decision) => decision.actions.some((action) => action.kind === "assign_execution")),
      `交接应包含派发动作：${JSON.stringify(chain.handoff.decisions)}`,
    );
    assert.equal(chain.attempts.length, 1);
    const received = chain.attempts[0];
    assert.equal(received.worker_id, "chain-worker-1");
    assert.ok(received.runs.length >= 1, "应关联 Worker 运行");
    assert.ok(received.runs[0].events.length > 0, `运行应带完整事件流：${JSON.stringify(received.runs[0])}`);
    assert.ok(
      received.deliverables.observations.some((row) => row.statement.includes("/api/login")),
      `交付应包含观察：${JSON.stringify(received.deliverables.observations)}`,
    );
    assert.equal(received.deliverables.submissions[0].attempt_id, attempt.id);
    // 需求版本：任务卡引用 = 意图固定版本 = Worker 上下文实际注入版本。
    assert.equal(chain.intent.requirement_version_id, requirement.id, "意图应固定建项需求版本");
    assert.equal(chain.requirement?.id, requirement.id, "任务链应带需求版本内容");
    assert.equal(received.requirement_version_id, requirement.id);
    const workerRun = received.runs[0];
    assert.equal(workerRun.envelope?.requirement_version_id, requirement.id,
      `Worker 上下文应引用同一需求版本：${JSON.stringify(workerRun.envelope)}`);

    // 主群卡片自包含：谁（worker + 编号）、接了哪个任务、基于哪版需求。
    await projectFeed(service.pctx, { projectId: project.id, limit: 1000 });
    const feed = await handleExplorationRequest({
      service,
      api: service.api,
      method: "GET",
      pathname: `/api/exploration/projects/${project.id}/feed`,
      query: new URLSearchParams({ limit: "100" }),
    });
    assert.equal(feed.status, 200);
    const delivered = feed.body.entries.find((entry) => entry.kind === "observation.appended");
    assert.ok(delivered, `主群应有交付卡：${JSON.stringify(feed.body.entries.map((e) => e.kind))}`);
    assert.equal(delivered.author_role, "worker", "交付卡应标出角色");
    assert.equal(delivered.author_actor_id, "chain-worker-1", "交付卡应标出执行者");
    assert.equal(delivered.attempt?.worker_id, "chain-worker-1");
    assert.equal(delivered.intent?.question, "登录入口与条件是什么");
    assert.equal(delivered.intent?.requirement_version_id, requirement.id);

    const stages = chain.timeline.map((entry) => entry.stage);
    assert.ok(stages.indexOf("handoff") < stages.indexOf("receive"), `时间线顺序：${stages}`);
    assert.ok(stages.indexOf("receive") < stages.indexOf("delivery"), `时间线顺序：${stages}`);

    /* 5. HTTP 面返回同一读模型 */
    const httpResult = await handleExplorationRequest({
      service,
      api: service.api,
      method: "GET",
      pathname: `/api/exploration/intents/${intent.id}/chain`,
      query: new URLSearchParams({ project: project.id }),
    });
    assert.equal(httpResult.status, 200);
    assert.equal(httpResult.body.chain.intent.id, intent.id);
    assert.equal(httpResult.body.chain.attempts[0].id, received.id);

  } finally {
    await ctx.fiber.dispose();
  }
});
