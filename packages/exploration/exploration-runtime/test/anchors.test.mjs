/**
 * 锚点传递：planner 声明 → 数据库 → 执行者上下文。
 *
 * 背景（这是本轮最重要的结构性缺陷修复）：
 *   planner 提交计划时在每条意图上写了 `target_asset_ids`（打哪些资产）与
 *   `basis_refs`（依据哪些记录）。真实数据印证：PRJ-0011 的 87 条意图中 83 条声明了
 *   资产、75 条声明了依据（共引用 238 条观察 + 24 条 worker 汇报）。
 *
 *   但装配层从不读这两个字段：
 *     - `buildWorkerIntentBlock` 只给意图编号/任务/完成条件；
 *     - 信封 `task` 段的 SELECT 不含这两个列，`basis` 段只取「最近 8 条观察」。
 *   结果是**精确指针由 planner 生产、由数据库保存，却从不到达执行者**——worker 每次
 *   都得重新搜索一遍（好的模型会搜，差的直接凭意图描述瞎试）。
 *
 * ARTEX 有这条线：agent/worker.go:400-417 把 intent.asset_ids 对应资产实体拼进 sysBody。
 * 本测试锁住我们这边的等价通路，以及「摘要 + 指针」纪律（正文不复制进 system）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { createProject } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { buildContextEnvelope } from "@deepseek-ai/exploration-domain/lib/store/context-envelope.mjs";
import {
  briefRefs, briefAssets, renderAnchorsBlock, renderPolicyBlock, listUnanchoredAssets,
} from "@deepseek-ai/exploration-domain/lib/store/ref-briefs.mjs";
import { makeTaskTree } from "@deepseek-ai/exploration-domain/lib/store/task-tree.mjs";
import { buildWorkerIntentBlock } from "../lib/driver.mjs";

import { makeTempDir, removeTempDir, QUIET } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 建项目 + 种入资产/观察/汇报，返回可用的锚点编号。 */
async function seedAnchors(t) {
  const dir = makeTempDir("sorne-anchors-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger: QUIET };
  const { project } = await createProject(pctx, {
    actor: "anchors", name: "锚点测试", scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  const store = await getStore(pctx);
  const now = new Date().toISOString();
  await store.runSerial((db) => {
    db.prepare(
      `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
         canonical_key, original_input, scope_status, created_at, created_by, created_seq)
       VALUES ('A-9001', ?, NULL, 'product', 'asset-identity-v1', '通达OA', '通达OA', 'allowed', ?, 'seed', 1)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions,
         created_at, created_by, created_seq)
       VALUES ('O-9001', ?, NULL, '{}', '产品识别：确认是通达OA（observed）', '[]', ?, 'seed', 2)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions,
         created_at, created_by, created_seq)
       VALUES ('O-9002', ?, NULL, '{}', '攻击面测绘：匿名可达端点清单', '[]', ?, 'seed', 3)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO worker_reports (id, project_id, intent_id, attempt_id, kind, task_question,
         actual_outcome, execution_status, content, omitted_sections, delivery_status,
         handling_status, created_at, created_by, created_seq)
       VALUES ('WR-9001', ?, 'I-9000', 'ATT-9000', 'completion', '认证入口测试',
         '完成认证入口测试并写回两条观察', 'completed', '{}', '[]', 'delivered', 'pending', ?, 'seed', 4)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
         basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
         deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
         created_at, created_by, created_seq, updated_seq)
       VALUES ('I-9000', ?, NULL, '对 /logincheck.php 做强口令测试', '', 'investigate',
         '["A-9001"]', '["WR-9001","O-9001","O-9002"]', '[]', NULL, '[]',
         '拿到一次有效登录响应', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'seed', 10, 0)`,
    ).run(project.id, now);
  });
  return { pctx, project, store };
}

test("briefRefs/briefAssets：把编号解析成「一行摘要」，无法定位的计入 missing", async (t) => {
  const { pctx, project, store } = await seedAnchors(t);

  const refs = await store.runSerial((db) => briefRefs(db, {
    projectId: project.id, refs: ["O-9001", "WR-9001", "O-NOT-EXIST"],
  }));
  assert.equal(refs.items.length, 2, `应解析出两条：${JSON.stringify(refs)}`);
  assert.equal(refs.items[0].id, "O-9001");
  assert.equal(refs.items[0].kind, "observations");
  assert.match(refs.items[0].title, /通达OA/, "观察标题取 statement");
  assert.equal(refs.items[1].kind, "worker_reports");
  assert.match(refs.items[1].title, /认证入口测试/, "汇报标题取 actual_outcome");
  assert.deepEqual(refs.missing, ["O-NOT-EXIST"], "无法定位的编号必须点名，不静默丢弃");

  const assets = await store.runSerial((db) => briefAssets(db, {
    projectId: project.id, ids: ["A-9001", "A-NOT-EXIST"],
  }));
  assert.equal(assets.items.length, 1);
  assert.equal(assets.items[0].asset_type, "product");
  assert.equal(assets.items[0].title, "通达OA", "资产标题取 canonical_key");
  assert.deepEqual(assets.missing, ["A-NOT-EXIST"]);
});

test("renderAnchorsBlock：资产与依据渲染成清单，正文不复制（指针纪律）", async (t) => {
  const { pctx, project, store } = await seedAnchors(t);
  const block = await store.runSerial((db) => renderAnchorsBlock(db, {
    projectId: project.id,
    targetAssetIds: ["A-9001"],
    basisRefs: ["WR-9001", "O-9001", "O-9002"],
  }));

  assert.match(block, /【本意图锚点/, "应有锚点块标题");
  assert.match(block, /目标资产：/);
  assert.match(block, /A-9001（product）通达OA/);
  assert.match(block, /依据记录（正文按编号 read_record 取/);
  assert.match(block, /WR-9001/);
  assert.match(block, /O-9001/);
  // 摘要而非全文：完整 statement 不应被整段塞进来。
  assert.doesNotMatch(block, /产品识别：确认是通达OA（observed）$/, "不应内联完整正文");

  // 空锚点 → 空串（不产生空段落）
  const empty = await store.runSerial((db) => renderAnchorsBlock(db, {
    projectId: project.id, targetAssetIds: [], basisRefs: [],
  }));
  assert.equal(empty, "");
});

test("buildWorkerIntentBlock：锚点块拼进 system 意图段（ARTEX worker.go:400-417 同位置）", () => {
  const without = buildWorkerIntentBlock({ intentId: "I-1", question: "q", successCriteria: "c" });
  assert.doesNotMatch(without, /本意图锚点/, "无锚点时不应出现锚点块");

  const withAnchors = buildWorkerIntentBlock({
    intentId: "I-1", question: "q", successCriteria: "c",
    anchorsBlock: "\n\n【本意图锚点】（测试）\n目标资产：\n  - A-9001（product）通达OA",
  });
  assert.match(withAnchors, /【本次意图/);
  assert.match(withAnchors, /【本意图锚点/);
  assert.match(withAnchors, /A-9001/, "锚点必须进 system 意图段");
  // 意图本身仍在前
  assert.ok(withAnchors.indexOf("意图编号：I-1") < withAnchors.indexOf("【本意图锚点"));
});

test("信封 basis：优先放意图声明的依据观察，再补最近（不再与意图无关）", async (t) => {
  const { pctx, project, store } = await seedAnchors(t);
  // 再加两条更新的观察，它们会被旧的「最近 8 条」逻辑优先选中
  const now = new Date().toISOString();
  await store.runSerial((db) => {
    for (const [id, statement, seq] of [["O-9003", "无关的新观察 A", 20], ["O-9004", "无关的新观察 B", 21]]) {
      db.prepare(
        `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions,
           created_at, created_by, created_seq)
         VALUES (?, ?, NULL, '{}', ?, '[]', ?, 'seed', ?)`,
      ).run(id, project.id, statement, now, seq);
    }
  });

  const built = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "worker", intentId: "I-9000", budgetTokens: 4000,
  });
  const basis = built.envelope.sections.find((section) => section.key === "basis");
  assert.notEqual(basis, undefined, "应有 basis 段");
  assert.match(basis.text, /前 2 条为本意图声明的依据/, `应标明锚定条数：${basis.text}`);
  // 锚定的 O-9001 必须排在无关的新观察之前
  const idxAnchored = basis.text.indexOf("O-9001");
  const idxUnrelated = basis.text.indexOf("O-9003");
  assert.ok(idxAnchored >= 0, "锚定观察必须出现");
  assert.ok(idxAnchored < idxUnrelated, `锚定观察应排在前：${basis.text}`);
  // refs 里也必须是这些（可解引用）
  assert.ok(basis.refs.some((ref) => ref.id === "O-9001"));
});

test("端到端：worker 的 system prompt 真的带上了锚点", async (t) => {
  const { pctx, project } = await seedAnchors(t);
  // 该用例要驱动真实 agent，改用 boot 组合；把种好的库放进同一个 dataDir。
  const home = makeTempDir("sorne-anchors-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;
  const ctx = await boot("anchors-e2e", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", {
      name: "anchors-e2e", dir: join(home, "profiles", "anchors-e2e"), home, cwd: process.cwd(),
    });
  });

  class Recording extends LlmAdapter {
    constructor() { super(); this.requests = []; }
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    async *stream(request) {
      this.requests.push(request);
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "ok" } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }

  try {
    const service = ctx.exploration;
    const stub = new Recording();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    // 在新库里重建同一组锚点（boot 用的是新 dataDir，不能复用上面的 pctx）
    const created = await service.domain.createProject({
      actor: "e2e", name: "锚点端到端",
      requirement: { goal: "验证锚点到达", scope: "本地", deliverables: "锚点在场" },
      scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
    });
    const projectId = created.project.id;
    const now = new Date().toISOString();
    await store.runSerial((db) => {
      db.prepare(
        `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
           canonical_key, original_input, scope_status, created_at, created_by, created_seq)
         VALUES ('A-E2E-1', ?, NULL, 'product', 'asset-identity-v1', '通达OA-E2E', '通达OA-E2E', 'allowed', ?, 'seed', 1)`,
      ).run(projectId, now);
      db.prepare(
        `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions,
           created_at, created_by, created_seq)
         VALUES ('O-E2E-1', ?, NULL, '{}', 'E2E 锚定观察正文', '[]', ?, 'seed', 2)`,
      ).run(projectId, now);
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES ('I-E2E-1', ?, NULL, 'E2E 意图', '', 'investigate',
           '["A-E2E-1"]', '["O-E2E-1"]', '[]', NULL, '[]', 'E2E 完成条件',
           '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'seed', 10, 0)`,
      ).run(projectId, now);
    });

    await service.adapter.setModelBinding("worker", { provider: "stub", model: "stub-e2e" }, projectId);
    const rt = service.bind({}, { projectId, actor: "runtime", role: "runtime" });
    await service.domain.dispatchAttempt({
      session: rt.session, intentId: "I-E2E-1", workerId: "w-e2e", assignmentId: "ASM-E2E-1",
    });

    // 走真实链路：scheduler 入队 worker/attempt → driver 的 runWorkerItem 组装 runContext。
    // 不直接调 adaptor，否则测不到「driver 是否把锚点拼进去」这一环。
    const driver = service.createDriver();
    const scheduler = service.createScheduler({
      ownerId: "anchors-e2e", driver, driverMode: "tick", tickMs: 60_000,
    });
    try {
      await scheduler.tick();
    } finally {
      await scheduler.stop();
    }

    assert.ok(stub.requests.length >= 1, "应至少发出一次模型请求");
    const request = stub.requests[0];
    const system = (request.messages ?? [])
      .filter((message) => message.role === "system")
      .map((message) => (Array.isArray(message.content)
        ? message.content.map((part) => part.text ?? "").join("")
        : String(message.content ?? "")))
      .join("\n");
    assert.match(system, /【本次意图/, "system 应含意图段");
    assert.match(system, /【本意图锚点/, `system 应含锚点块：${system.slice(-600)}`);
    assert.match(system, /A-E2E-1（product）通达OA-E2E/, "system 应含目标资产");
    assert.match(system, /O-E2E-1/, "system 应含依据记录编号");
  } finally {
    await ctx.fiber.dispose();
  }
});
