/**
 * P3 驱动闭环：pending 待办 → 角色原生运行 → 业务结果 → 待办完成。
 *
 * 这是"发消息之后系统自己动起来"的关键段：调度器只负责入队与所有权，
 * 驱动器认领待办并启动 Orchestrator 原生运行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import { listWorkItems } from "@deepseek-ai/exploration-domain/lib/store/work-items.mjs";
import { readProviderHealth } from "@deepseek-ai/exploration-domain/lib/store/provider-health.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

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
    { type: "tool-call-delta", index: 0, id: callId, argumentsDelta: json.slice(4) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: json } },
    { type: "usage", usage: { inputTokens: 5, outputTokens: 3 } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

test("驱动器：待办自动变成 Orchestrator 原生运行并完成待办", async (t) => {
  const home = makeTempDir("exploration-driver-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver", dir: join(home, "profiles", "exploration-driver"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "drive-1", name: "驱动闭环", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub", model: "stub-drive" }, project.id);
    const created = await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: "请处理这个目标" });

    // 桩模型：规划者接收用户消息后提交一版计划（ARTEX 语义：规划者产出意图）。
    stub.push(toolCall("drive-plan-1", "submit_plan", {
      plan_revision: "r1",
      rationale: "先确认目标边界再展开",
      intents: [{
        op: "create",
        local_ref: "i1",
        question: "确认目标边界与可达性",
        kind: "collect",
        success_criteria: "记录一次真实的响应基线",
        deliverables: ["一条观察记录"],
      }],
    }));
    stub.push(text("已规划"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "drive-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    const first = await scheduler.tick();
    const report = first.projects.find((entry) => entry.projectId === project.id);
    assert.ok(report, `首轮应覆盖项目：${JSON.stringify(first)}`);
    assert.equal(report.enqueued, 1);
    assert.deepEqual(report.driven, { handled: 1, failed: 0, skipped: 0 }, `驱动器应处理一条待办：${JSON.stringify(report.driven)}`);

    const intentCount = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM intents WHERE project_id = ?").get(project.id).c);
    assert.equal(intentCount, 1, "角色运行应产生真实业务结果（意图落库）");

    const runs = await store.runSerial((db) => db
      .prepare("SELECT role, status FROM agent_runs WHERE project_id = ?").all(project.id));
    assert.ok(runs.some((row) => row.role === "planner" && row.status === "ended"), `应有已收口的 planner 运行：${JSON.stringify(runs)}`);

    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "planner" });
    assert.equal(items.items[0].status, "done", "待办应完成");
    assert.equal(items.items[0].attempt_count, 1);

    // 再 tick：规划待办已 done，不应再启动 planner；但 ARTEX 语义下新意图会自动
    // 派发执行，因此只断言 planner 运行数没有增长。
    const plannerRuns = () => store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM agent_runs WHERE project_id = ? AND role = 'planner'").get(project.id).c);
    const before = await plannerRuns();
    await scheduler.tick();
    const detail = await store.runSerial((db) => db
      .prepare("SELECT work_ref, status FROM agent_runs WHERE project_id = ? AND role = 'planner'").all(project.id));
    assert.equal(await plannerRuns(), before, `无新规划待办时不应再启动 planner 运行：${JSON.stringify(detail)}`);
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("驱动器：待处理 Worker 汇报启动 Orchestrator 并落处理回执", async (t) => {
  const home = makeTempDir("exploration-driver-report-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-report", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-report", dir: join(home, "profiles", "exploration-driver-report"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;
    const { project } = await service.domain.createProject({ actor: "report-drive", name: "汇报驱动", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub", model: "stub-report" }, project.id);
    await store.runSerial((db) => db.prepare(
      `INSERT INTO worker_reports (id, project_id, intent_id, attempt_id, kind, actual_outcome,
         execution_status, content, omitted_sections, delivery_status, handling_status,
         created_at, created_by, created_seq)
       VALUES ('WR-DRIVE-1', ?, 'I-DRIVE-REPORT', 'ATT-DRIVE-REPORT', 'completion',
         '识别到 Yii2，需要评估后续方向', 'completed', '{}', '[]', 'delivered', 'pending', ?, 'worker-1', 10)`,
    ).run(project.id, new Date().toISOString()));

    stub.push(toolCall("report-decision-1", "submit_decision", {
      rationale: "接收技术栈发现并评估后续规划",
      input_report_ids: ["WR-DRIVE-1"],
      actions: [{
        action_kind: "handle_report",
        idempotency_key: "handle-WR-DRIVE-1",
        payload: { report_id: "WR-DRIVE-1", receipt_kind: "accepted" },
      }],
    }));
    stub.push(text("汇报已处理"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "report-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === project.id);
    assert.equal(report.enqueued, 1, `待处理汇报应入队：${JSON.stringify(report)}`);
    assert.deepEqual(report.driven, { handled: 1, failed: 0, skipped: 0 });

    const persisted = await store.runSerial((db) => db
      .prepare("SELECT handling_status FROM worker_reports WHERE project_id = ? AND id = 'WR-DRIVE-1'")
      .get(project.id));
    assert.equal(persisted.handling_status, "handled", "只有协调决定落回执后汇报才进入 handled");
    const run = await store.runSerial((db) => db
      .prepare("SELECT work_ref, status FROM agent_runs WHERE project_id = ? AND role = 'planner'")
      .get(project.id));
    assert.equal(run.work_ref, "worker_report:WR-DRIVE-1");
    assert.equal(run.status, "ended");
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("驱动器：未覆盖资产分支启动 Orchestrator 并可持久化搁置", async (t) => {
  const home = makeTempDir("exploration-driver-coverage-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-coverage", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-coverage", dir: join(home, "profiles", "exploration-driver-coverage"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;
    const { project } = await service.domain.createProject({ actor: "coverage-drive", name: "覆盖缺口驱动", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub", model: "stub-coverage" }, project.id);
    const now = new Date().toISOString();
    await store.runSerial((db) => {
      db.prepare(
        `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
           canonical_key, original_input, scope_status, created_at, created_by, created_seq)
         VALUES ('A-DRV-HOST', ?, NULL, 'host', 'v1', 'example.test', 'example.test',
           'allowed', ?, 'worker', 10)`,
      ).run(project.id, now);
      db.prepare(
        `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
           canonical_key, original_input, scope_status, created_at, created_by, created_seq)
         VALUES ('A-DRV-YII', ?, 'A-DRV-HOST', 'technology', 'v1', 'Yii2', 'O-DRV-1',
           'allowed', ?, 'worker', 11)`,
      ).run(project.id, now);
    });

    stub.push(toolCall("coverage-shelve-1", "shelve_branch", {
      branch_id: "A-DRV-YII",
      branch_kind: "asset",
      shelve_reason: "cost_too_high",
      reason_detail: "当前目标优先级不足",
      reconsider_conditions: ["用户提高该分支优先级"],
      wake_on_event_types: ["project.requirement_changed"],
    }));
    stub.push(text("该分支已持久化搁置"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "coverage-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === project.id);
    assert.equal(report.enqueued, 1);
    assert.deepEqual(report.driven, { handled: 1, failed: 0, skipped: 0 });

    const shelving = await store.runSerial((db) => db.prepare(
      "SELECT branch_kind, status FROM branch_shelving WHERE project_id = ? AND branch_id = 'A-DRV-YII'",
    ).get(project.id));
    assert.equal(shelving.branch_kind, "asset");
    assert.equal(shelving.status, "shelved");
    const run = await store.runSerial((db) => db.prepare(
      "SELECT id, work_ref, status FROM agent_runs WHERE project_id = ? AND role = 'planner'",
    ).get(project.id));
    assert.equal(run.work_ref, "coverage_gap:A-DRV-YII");
    assert.equal(run.status, "ended");
    const gapEvent = await store.runSerial((db) => db.prepare(
      "SELECT payload FROM outbox WHERE project_id = ? AND event_type = 'coverage.gap_handled'",
    ).get(project.id));
    assert.deepEqual(JSON.parse(gapEvent.payload), {
      asset_id: "A-DRV-YII",
      run_id: run.id,
      outcome: "shelved",
    });
    const feedEntry = await store.runSerial((db) => db.prepare(
      "SELECT kind, payload FROM feed_entries WHERE project_id = ? AND kind = 'coverage.gap_handled'",
    ).get(project.id));
    assert.equal(feedEntry.kind, "coverage.gap_handled");
    assert.equal(JSON.parse(feedEntry.payload).outcome, "shelved");
    const feedLink = await store.runSerial((db) => db.prepare(
      `SELECT l.ref_kind, l.ref_id FROM feed_entry_links l
        JOIN feed_entries e ON e.id = l.entry_id
       WHERE e.project_id = ? AND e.kind = 'coverage.gap_handled' AND l.ref_id = 'A-DRV-YII'`,
    ).get(project.id));
    assert.equal(feedLink.ref_kind, "asset");

    const second = await scheduler.tick();
    const again = second.projects.find((entry) => entry.projectId === project.id);
    assert.equal(again.enqueued, 0, "已搁置资产不应再次形成覆盖缺口");
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("驱动器：已租用 Attempt 自动变成 Worker 原生运行并落证据", async (t) => {
  const home = makeTempDir("exploration-driver-worker-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-worker", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-worker", dir: join(home, "profiles", "exploration-driver-worker"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "dw-1", name: "Worker 驱动", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("worker", { provider: "stub", model: "stub-worker" }, project.id);

    // 真实意图 + 派发得到租约（attempt 模式工具的准入条件）。
    const intentId = await store.runSerial((db) => {
      const id = "I-DRIVE-1";
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES (?, ?, NULL, '读取一条固定记录', '', 'collect', '[]', '[]', '[]', NULL, '[]', '完成', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'drive', 1, 0)`,
      ).run(id, project.id, new Date().toISOString());
      return id;
    });
    const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-1", role: "runtime" });
    const dispatched = await service.domain.dispatchAttempt({
      session: rtBinding.session, intentId, workerId: "drive-worker-1", assignmentId: "ASM-DRIVE-1",
    });

    stub.push(toolCall("drive-find-1", "submit_findings", {
      note: "驱动测试观察",
      append_observation: { statement: "驱动器启动的 Worker 完成了取证", conditions: ["由调度器驱动"] },
    }));
    stub.push(text("观察已提交"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "drive-worker-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === project.id);
    assert.ok(report.enqueued >= 1, `应入队 Attempt 待办：${JSON.stringify(report)}`);
    assert.equal(report.driven.handled, 1, `应驱动一条待办：${JSON.stringify(report.driven)}`);

    const observation = await store.runSerial((db) => db
      .prepare("SELECT statement FROM observations WHERE project_id = ?").get(project.id));
    assert.ok(observation, "Worker 运行应落观察");
    assert.match(observation.statement, /取证/);

    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "worker" });
    assert.equal(items.items[0].status, "done");
    assert.equal(items.items[0].attempt_count, 1);
    void dispatched;
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("驱动器：Worker 按项目并发上限并行执行", async (t) => {
  const home = makeTempDir("exploration-driver-parallel-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-parallel", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-parallel", dir: join(home, "profiles", "exploration-driver-parallel"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "dp-1", name: "并行驱动", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("worker", { provider: "stub", model: "stub-worker" }, project.id);
    // 显式并发上限 3 → 本轮应同时认领 3 个 Attempt 待办。
    await store.runSerial((db) => db
      .prepare("UPDATE projects SET resource_policy = ? WHERE id = ?")
      .run(JSON.stringify({ max_active_attempts: 3 }), project.id));

    const intentIds = [];
    for (let i = 1; i <= 3; i++) {
      const id = `I-PAR-${i}`;
      await store.runSerial((db) => {
        db.prepare(
          `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
             basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
             deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
             created_at, created_by, created_seq, updated_seq)
           VALUES (?, ?, NULL, ?, '', 'collect', '[]', '[]', '[]', NULL, '[]', '完成', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'dp', ?, 0)`,
        ).run(id, project.id, `并行任务 ${i}`, new Date().toISOString(), i);
      });
      intentIds.push(id);
    }
    const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-dp", role: "runtime" });
    const dispatched = [];
    for (const [index, intentId] of intentIds.entries()) {
      dispatched.push(await service.domain.dispatchAttempt({
        session: rtBinding.session, intentId, workerId: `dp-worker-${index}`, assignmentId: `ASM-PAR-${index}`,
      }));
    }

    // 三条脚本各自产出观察；若串行处理则只能完成第一条（其余在下一轮）。
    for (let i = 0; i < 3; i++) {
      stub.push(toolCall(`dp-find-${i}`, "submit_findings", {
        note: `并行观察 ${i}`,
        append_observation: { statement: `并行 Worker ${i} 完成取证`, conditions: ["并行驱动"] },
      }));
      stub.push(text(`并行 ${i} 完成`));
    }

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "dp-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === project.id);
    assert.equal(report.driven.handled, 3, `并发上限 3 时应一轮处理 3 条：${JSON.stringify(report.driven)}`);

    const observations = await store.runSerial((db) => db
      .prepare("SELECT statement FROM observations WHERE project_id = ?").all(project.id));
    assert.equal(observations.length, 3, "三条并行运行都应落观察");

    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "worker" });
    assert.equal(items.items.length, 3);
    assert.ok(items.items.every((item) => item.status === "done"), "三条待办都应完成");
    assert.equal(dispatched.length, 3);
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("驱动器：运行超时走结算而非直接判失败", async (t) => {
  const home = makeTempDir("exploration-driver-settle-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-settle", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-settle", dir: join(home, "profiles", "exploration-driver-settle"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "settle", name: "结算", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub", model: "stub-settle" }, project.id);
    const created = await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: "处理" });
    stub.push(text("只输出文本，不调用工具"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "settle-runtime", driver, driverMode: "tick", tickMs: 60_000 });
    await scheduler.tick();

    // 关键语义：即使运行没按预期收敛，待办也应被消费掉（done），
    // 而不是放回队列反复重跑。
    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "planner" });
    const messageItem = items.items.find((item) => item.source_ref === created.message.id);
    assert.ok(messageItem, "应有该消息的待办");
    assert.equal(messageItem.status, "done", `待办应被消费而非重试：${JSON.stringify(messageItem)}`);
    await scheduler.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});

test("常驻循环：起 slot 后无需 tick 即可连续消费待办", async (t) => {
  const home = makeTempDir("exploration-driver-resident-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-resident", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-resident", dir: join(home, "profiles", "exploration-driver-resident"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "res", name: "常驻循环", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub", model: "stub-res" }, project.id);

    // 连续两条消息；常驻循环应在一次启动后把它们都消费掉，不需要再 tick。
    const first = await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: "第一条" });
    const second = await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: "第二条" });
    stub.push(text("收到一"));
    stub.push(text("收到二"));

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "res-runtime", driver, tickMs: 60_000 });
    t.after(() => service.scheduler?.stop?.());

    // 只用 tick 启动常驻循环一次。
    await scheduler.tick();
    scheduler.start();
    t.after(() => scheduler.stop());

    const deadline = Date.now() + 8_000;
    let statuses = [];
    while (Date.now() < deadline) {
      const items = (await listWorkItems(service.pctx, { projectId: project.id, role: "planner" })).items;
      statuses = items
        .filter((item) => item.source_ref === first.message.id || item.source_ref === second.message.id)
        .map((item) => item.status);
      if (statuses.length === 2 && statuses.every((status) => status === "done")) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(statuses.length, 2, `两条消息都应有待办：${JSON.stringify(statuses)}`);
    assert.ok(statuses.every((status) => status === "done"), `常驻循环应自行消费两条待办：${JSON.stringify(statuses)}`);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("常驻循环：loops 模式下 tick 仍须把 leased Attempt 入队为 worker 待办", async (t) => {
  // 回归：常驻协程只认领待办、不会自己扫 attempts 表。曾把 tick 的入队
  // 在 loops 模式下整段跳过，导致新派发的 attempt 永远没有待办可认领——
  // 实测项目停摆 1 小时、16 个 attempt 全部卡在 leased。
  const home = makeTempDir("exploration-driver-loops-enqueue-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-loops-enqueue", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-loops-enqueue", dir: join(home, "profiles", "exploration-driver-loops-enqueue"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "le-1", name: "常驻入队", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("worker", { provider: "stub", model: "stub-worker" }, project.id);

    await store.runSerial((db) => {
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES (?, ?, NULL, '常驻模式下的执行', '', 'collect', '[]', '[]', '[]', NULL, '[]', '完成', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'le', 1, 0)`,
      ).run("I-LOOP-ENQ-1", project.id, new Date().toISOString());
    });
    const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-le", role: "runtime" });
    const dispatched = await service.domain.dispatchAttempt({
      session: rtBinding.session, intentId: "I-LOOP-ENQ-1", workerId: "le-worker-1", assignmentId: "ASM-LOOP-1",
    });
    const attemptId = dispatched.attempt.id;

    const driver = service.createDriver();
    // driverMode 缺省即 loops：这里刻意不传 tick，验证真实运行模式的入队行为。
    const scheduler = service.createScheduler({ ownerId: "le-runtime", driver, tickMs: 60_000 });
    t.after(() => scheduler.stop());

    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === project.id);
    assert.ok(report.enqueued >= 1, `loops 模式下 tick 仍应入队 Attempt 待办：${JSON.stringify(report)}`);

    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "worker" });
    assert.equal(items.items.length, 1, "应有一条 worker 待办");
    assert.equal(items.items[0].source_ref, attemptId, `待办应指向派发的 attempt：${JSON.stringify(items.items[0])}`);

    // 第二轮 tick 不得为同一个 attempt 再造一条待办（活跃待办已存在）。
    await scheduler.tick();
    const stillOne = await listWorkItems(service.pctx, { projectId: project.id, role: "worker" });
    const forAttempt = stillOne.items.filter((item) => item.source_ref === attemptId);
    assert.equal(forAttempt.length, 1, `同一 attempt 不应重复入队：${JSON.stringify(stillOne.items)}`);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("P0-1 模型 429 失败：run 不标 converged、待办放回退避、消息不误标 handled 且下一轮不触发重试风暴", async (t) => {
  const home = makeTempDir("exploration-driver-429-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-driver-429", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-driver-429", dir: join(home, "profiles", "exploration-driver-429"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    let streamCalls = 0;
    class RateLimitAdapter extends LlmAdapter {
      async resolveModel(provider, model) { return { provider, id: model, name: model }; }
      async *stream() {
        streamCalls += 1;
        const err = new Error("HTTP 429 rate limit exceeded");
        err.code = "RATE_LIMIT";
        err.status = 429;
        throw err;
      }
    }
    ctx.llm.registerAdapter(["stub429"], new RateLimitAdapter());
    const store = await service.ready;

    const { project } = await service.domain.createProject({ actor: "p0-1", name: "429退避测试", scopeRules: { deny: [] } });
    await service.adapter.setModelBinding("planner", { provider: "stub429", model: "m-429" }, project.id);
    const created = await createUserMessage(service.pctx, { projectId: project.id, actor: "user", content: "开始探索" });

    const driver = service.createDriver();
    const scheduler = service.createScheduler({ ownerId: "p0-1-rt", driver, driverMode: "tick", tickMs: 60_000 });
    t.after(() => scheduler.stop());

    const first = await scheduler.tick();
    const report = first.projects.find((entry) => entry.projectId === project.id);
    assert.equal(report.driven.handled, 0, "429 失败不得计入 handled");
    assert.equal(report.driven.failed, 1, "429 失败应进入 failed 分支");

    // 1. agent_runs 必须记录真实失败原因，绝不能标 converged
    const run = await store.runSerial((db) => db
      .prepare("SELECT status, end_reason FROM agent_runs WHERE project_id = ? AND role = 'planner' ORDER BY created_at DESC LIMIT 1")
      .get(project.id));
    assert.equal(run.status, "ended");
    assert.notEqual(run.end_reason, "converged", `失败回合不得记为 converged：${run.end_reason}`);
    assert.match(run.end_reason, /^error:/);

    // 2. 待办必须被放回 pending（附退避时间），不得标 done
    const items = await listWorkItems(service.pctx, { projectId: project.id, role: "planner" });
    assert.equal(items.items[0].status, "pending", "429 待办应放回 pending 等待退避重试");
    assert.ok(items.items[0].next_eligible_at, "应写入 next_eligible_at 退避时间");

    // 3. 用户消息不得被误标 handled
    const msg = await store.runSerial((db) => db
      .prepare("SELECT status FROM messages WHERE project_id = ? AND id = ?")
      .get(project.id, created.message.id));
    assert.notEqual(msg.status, "handled", "失败回合不得把用户消息标成 handled");

    // 4. provider_health 已记录失败退避，且下一轮 tick 不再触发新模型调用（阻断重试风暴）
    const health = await readProviderHealth(service.pctx, `${project.id}/planner/driver`);
    assert.equal(health.consecutive_failures, 1);
    assert.ok(health.next_retry_at);

    const callsBefore = streamCalls;
    await scheduler.tick();
    assert.equal(streamCalls, callsBefore, "退避期内不应再次拉起模型调用");
  } finally {
    await ctx.fiber.dispose();
  }
});
