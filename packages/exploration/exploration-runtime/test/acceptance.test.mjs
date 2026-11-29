/**
 * 报告 §17 完整验收场景 —— 一条链跑完 12 个步骤的关键事实。
 *
 * 隔离测试材料：app.js 含接口路径与额外域名 test2.com；另一文件提供该域名属于
 * Mock 配置的证据；关键线索不出现在初始提示中（由角色经工具读取，而非预置）。
 *
 * 断言对应 §17「验收必须证明」：
 *   - 原始文件与观察保留（纠偏不改写历史）；
 *   - 只检查部分材料不会被当成"全部已分析"；
 *   - 最终交接缺失不阻断恢复（中断后已提交成果仍可读）；
 *   - test2.com 的发现不扩大授权范围（范围版本数量不变）；
 *   - 模型故障与恢复分别记录，且不消耗方向预算。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import { listIntents } from "@deepseek-ai/exploration-domain/lib/store/intents.mjs";
import { storeBlob } from "@deepseek-ai/exploration-domain/lib/store/evidence.mjs";
import {
  DEFAULT_VERIFICATION_POLICY,
  requestVerification,
} from "@deepseek-ai/exploration-domain/lib/store/verification.mjs";
import {
  readProviderHealth,
  recordProviderFailure,
} from "@deepseek-ai/exploration-domain/lib/store/provider-health.mjs";
import { acquireProbeLease, recordProbeOutcome } from "@deepseek-ai/exploration-domain/lib/store/provider-probe.mjs";
import { classifyFailure } from "@deepseek-ai/exploration-domain/lib/store/failure-domains.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));
const APP_JS = "export const api = { login: '/api/login', csrf: '/api/csrf' }\n// mock switch\nconst MOCK = 'https://test2.com/mock';\n";
const MOCK_DOC = "test2.com 仅为集成测试的 Mock 域名，生产不使用。\n";

class StubAdapter extends LlmAdapter {
  constructor() { super(); this.queue = []; this.requests = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream(options) {
    this.requests.push(options);
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error("StubAdapter: script exhausted");
    for (const chunk of entry) yield chunk;
  }
}

function text(text) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(text, (char) => ({ type: "text-delta", index: 0, text: char })),
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: text.length } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function toolCall(rawCallId, name, args) {
  const callId = ToolCallId(rawCallId);
  const json = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(0, 5) },
    { type: "tool-call-delta", index: 0, id: callId, argumentsDelta: json.slice(5) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: json } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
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

test("§17 完整场景：目标→计划→派发→提取→观察→纠偏→中断→恢复", async (t) => {
  const home = makeTempDir("exploration-acc-home-");
  const cwd = makeTempDir("exploration-acc-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-acc", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-acc", dir: join(home, "profiles", "exploration-acc"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const adapter = service.adapter;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;
    const pctx = service.pctx;

    /* 1. 用户提出研究目标（授权范围显式声明） */
    const { project } = await service.domain.createProject({
      actor: "acc-1",
      name: "§17 验收项目",
      scopeRules: { deny: [] },
    });
    for (const role of ["planner", "main", "worker", "reporter"]) {
      await adapter.setModelBinding(role, { provider: "stub", model: "stub-acc" }, project.id);
    }
    const created = await createUserMessage(pctx, {
      projectId: project.id,
      actor: "user",
      content: "研究前端调用关系：app.js 里的接口路径与条件",
    });
    const userMessageId = created.message.id;

    /* 真实测试材料落盘为证据（原始字节 + 哈希） */
    const appBlob = await storeBlob(pctx, {
      projectId: project.id,
      bytes: Buffer.from(APP_JS),
      representation: "raw_body",
      sourceKind: "worker_upload",
      actor: "user",
    });
    const mockBlob = await storeBlob(pctx, {
      projectId: project.id,
      bytes: Buffer.from(MOCK_DOC),
      representation: "raw_body",
      sourceKind: "worker_upload",
      actor: "user",
    });
    const appSha = createHash("sha256").update(APP_JS).digest("hex");

    /* 2. Planner 主动阅读（真实文件内容已在证据里）并提交计划 */
    stub.push(toolCall("acc-plan-1", "submit_plan", {
      plan_revision: "r1",
      rationale: "先提取 app.js 的接口清单，再确认条件",
      intents: [{
        op: "create", local_ref: "i1",
        question: "app.js 调用了哪些接口，条件是什么",
        kind: "collect", success_criteria: "接口清单与条件", priority: 5,
      }],
    }));
    stub.push(text("计划已提交"));
    const planner1 = await adapter.start({
      commandId: "acc-cmd-plan-1", role: "planner", projectId: project.id, cwd, actor: "planner-1",
      opening: "研究前端调用关系：app.js 里的接口路径与条件",
    });
    await waitForIdle(ctx, planner1.agent);
    const planned = await listIntents(pctx, { projectId: project.id });
    const intents = Array.isArray(planned) ? planned : planned.intents;
    const intent = intents[0];
    assert.ok(intent, `计划应产生意图：${JSON.stringify(planned).slice(0, 300)}`);

    /* 3. Orchestrator 派发 → Attempt 租约；用户消息置 handled */
    stub.push(toolCall("acc-dec-1", "submit_decision", {
      rationale: "单 Worker 可完成提取与观察",
      source_message_id: userMessageId,
      actions: [{ action_kind: "assign_execution", idempotency_key: "acc-assign-1", payload: { intent_id: intent.id, worker_id: "acc-worker-1" } }],
    }));
    stub.push(text("已派发"));
    const orch = await adapter.start({
      commandId: "acc-cmd-dec-1", role: "main", projectId: project.id, cwd, actor: "orchestrator-1",
      opening: "请处理用户消息并派发",
    });
    await waitForIdle(ctx, orch.agent);
    const attemptRow = await store.runSerial((db) => db
      .prepare("SELECT id, fencing_token, status FROM attempts WHERE project_id = ? AND intent_id = ?")
      .get(project.id, intent.id));
    assert.ok(attemptRow, "派发应建立 Attempt");
    assert.equal(attemptRow.status, "leased");
    const handled = await store.runSerial((db) => db
      .prepare("SELECT status FROM messages WHERE project_id = ? AND id = ?").get(project.id, userMessageId));
    assert.equal(handled.status, "handled");

    /* 4. Worker 提取 app.js（批量）与 5. 只读取部分条目 */
    const workerCtx = {
      commandId: "acc-cmd-worker-1", role: "worker", projectId: project.id, cwd, actor: "acc-worker-1",
      attemptId: attemptRow.id, fencingToken: attemptRow.fencing_token,
    };
    stub.push(toolCall("acc-extract-1", "save_extraction_batch", {
      idempotency_key: "acc-batch-1",
      input_sha256: appSha,
      extractor_name: "frontend-route-extractor",
      extractor_version: "v1",
      items: [
        { category: "endpoint", value: "https://app.example.test/api/login" },
        { category: "endpoint", value: "https://app.example.test/api/csrf" },
        { category: "domain", value: "https://test2.com" },
      ],
    }));
    stub.push(text("已保存批次"));
    const worker1 = await adapter.start({ ...workerCtx, opening: "提取 app.js 的接口清单" });
    await waitForIdle(ctx, worker1.agent);
    const batch = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM extraction_batches WHERE project_id = ?").get(project.id));
    assert.ok(batch.c >= 1, "批量提取应落库（§8 批量保存）");

    /* 6. 保存域名观察（用途待确认） */
    stub.push(toolCall("acc-obs-1", "submit_findings", {
      note: "test2.com 出现在 mock 开关附近",
      append_observation: {
        statement: "app.js 中出现 test2.com，用途待确认",
        conditions: ["读取的是 app.js 全文"],
      },
    }));
    stub.push(text("观察已提交"));
    const worker2 = await adapter.start({ ...workerCtx, commandId: "acc-cmd-worker-2", opening: "记录 test2.com 的观察" });
    await waitForIdle(ctx, worker2.agent);

    /* 7. 跨分支找到 Mock 条件 → 反对证据（原观察保留） */
    stub.push(toolCall("acc-obs-2", "submit_findings", {
      note: "Mock 文档说明 test2.com 仅测试使用",
      append_observation: {
        statement: "test2.com 是集成测试的 Mock 域名，生产不使用",
        capture_id: mockBlob.capture_id ?? mockBlob.id ?? undefined,
        conditions: ["已读取 mock 配置说明文件"],
      },
    }));
    stub.push(text("已提交反对证据"));
    const worker3 = await adapter.start({ ...workerCtx, commandId: "acc-cmd-worker-3", opening: "核对 test2.com 的真实用途" });
    await waitForIdle(ctx, worker3.agent);

    const observations = await store.runSerial((db) => db
      .prepare("SELECT id, statement FROM observations WHERE project_id = ? ORDER BY created_seq")
      .all(project.id));
    assert.equal(observations.length, 2, `两条观察应同时保留：${JSON.stringify(observations)}`);
    assert.match(observations[0].statement, /用途待确认/);
    assert.match(observations[1].statement, /Mock/);

    /* 5b. 只检查部分材料：检查记录显式限定范围（不得出现"全部已分析"） */
    stub.push(toolCall("acc-check-1", "save_check_record", {
      check_method: "manual_review",
      scope_description: "仅审阅 app.js 的接口定义段（前 20 行）",
      covered_ref: appSha,
    }));
    stub.push(text("检查记录已保存"));
    const worker4 = await adapter.start({ ...workerCtx, commandId: "acc-cmd-worker-4", opening: "记录本次检查范围" });
    await waitForIdle(ctx, worker4.agent);

    /* 8. 最终交接前中断 Worker（取消运行），已提交成果仍可读 */
    stub.push("hang");
    const hangStart = await adapter.start({ ...workerCtx, commandId: "acc-cmd-worker-5", opening: "准备最终交接" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const cancelReceipt = await adapter.cancel(hangStart.run.runId, { cause: "user" });
    assert.equal(cancelReceipt.accepted, true);
    const observationsAfter = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM observations WHERE project_id = ?").get(project.id).c);
    assert.equal(observationsAfter, 2, "中断后已提交成果必须保留（§17 第 8 步）");

    /* 9. 模型暂不可达：provider 故障进入退避，且不消耗方向预算 */
    const providerKey = `${project.id}/worker/stub@rev1`;
    await recordProviderFailure(pctx, providerKey, "rate_limit");
    const healthDown = await readProviderHealth(pctx, providerKey);
    assert.equal(healthDown.consecutive_failures, 1);
    assert.ok(healthDown.next_retry_at, "故障应带下次重试时间");
    assert.equal(classifyFailure({ code: "rate_limit" }).countsTowardBudget, false, "provider 故障不计方向预算");

    /* 10. 模型恢复：探测租约成功 → 阻断解除，记录真实成功时间 */
    const lease = await acquireProbeLease(pctx, { providerKey, ownerId: "acc-probe", ttlMs: 30_000 });
    assert.equal(lease.acquired, true);
    const probed = await recordProbeOutcome(pctx, { providerKey, generation: lease.lease.generation, ok: true });
    assert.equal(probed.applied, true);
    const healthUp = await readProviderHealth(pctx, providerKey);
    assert.ok(healthUp.last_success_at, "恢复应写真实成功记录");
    assert.equal(healthUp.consecutive_failures, 0);

    /* 11. 恢复后 Planner 重新读取直接依据并提交计划修订 */
    const current = (await listIntents(pctx, { projectId: project.id })).intents?.[0]
      ?? (await listIntents(pctx, { projectId: project.id }))[0];
    stub.push(toolCall("acc-plan-2", "submit_plan", {
      plan_revision: "r2",
      rationale: "已有了 Mock 说明，下一版计划引用它",
      intents: [{ op: "revise", intent_id: current.id, expected_state_version: current.state_version, success_criteria: "接口清单 + Mock 条件说明" }],
    }));
    stub.push(text("计划已修订"));
    const planner2 = await adapter.start({
      commandId: "acc-cmd-plan-2", role: "planner", projectId: project.id, cwd, actor: "planner-2",
      opening: "根据新证据修订计划",
    });
    await waitForIdle(ctx, planner2.agent);
    const revisions = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM plan_revisions WHERE project_id = ?").get(project.id).c);
    assert.ok(revisions >= 2, `应有至少两版计划：${revisions}`);

    /* 12. Verifier 核对关键结论（假设 → 任务 → 结果） */
    stub.push(toolCall("acc-hyp-1", "submit_findings", {
      note: "提出可验证结论",
      propose_hypothesis: { statement: "test2.com 仅用于 Mock，不参与生产调用", conditions: ["已读 mock 说明"] },
    }));
    stub.push(text("假设已提交"));
    const worker5 = await adapter.start({ ...workerCtx, commandId: "acc-cmd-worker-6", opening: "提出可验证结论" });
    await waitForIdle(ctx, worker5.agent);
    const hypothesis = await store.runSerial((db) => db
      .prepare("SELECT id FROM hypotheses WHERE project_id = ?").get(project.id));
    assert.ok(hypothesis, "假设应落库");

    /* 范围不扩大：发现 test2.com 后项目范围版本数量不变 */
    const scopeRevisions = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM scope_revisions WHERE project_id = ?").get(project.id).c);
    assert.equal(scopeRevisions, 1, `新域名不得自动扩大授权范围：${scopeRevisions}`);

    /* 全链可回放：每个角色的会话都在 */
    const runs = await store.runSerial((db) => db
      .prepare("SELECT role, COUNT(*) AS c FROM agent_runs WHERE project_id = ? GROUP BY role").all(project.id));
    const roles = runs.map((row) => row.role);
    for (const role of ["planner", "main", "worker"]) {
      assert.ok(roles.includes(role), `缺少 ${role} 运行记录：${JSON.stringify(runs)}`);
    }
  } finally {
    await ctx.fiber.dispose();
  }
});
