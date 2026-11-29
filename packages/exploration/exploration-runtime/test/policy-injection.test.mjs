/**
 * 约束注入 + 覆盖缺口 + PTT 锚点计数。
 *
 * 三个都是「数据在库里、读取面没有」的同类缺陷，本文件锁住修复：
 *
 *  1. **约束/hints 注入 system**：`project_constraints` 是人设的安全红线
 *     （真实样例「禁止对 oa.jou.edu.cn 之外的主机发起任何探测或攻击」）。此前
 *     信封不含、system 不含——模型必须自己想到 read_steering 才看得到，而角色提示
 *     从未要求它先调。ARTEX worker.go:398 / planner.go:395 是每轮注入的。
 *
 *  2. **覆盖缺口只给 planner**：真实数据 PRJ-0011 的 54 个有效资产里 41 个从未被
 *     任何意图锚定。planner 判断"还差哪些面没碰"只能靠这个，此前完全看不到。
 *
 *  3. **PTT 意图行显示锚点计数**：让 planner 一眼分辨有依据的方向 vs 空想的方向。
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
  renderPolicyBlock, listUnanchoredAssets,
} from "@deepseek-ai/exploration-domain/lib/store/ref-briefs.mjs";
import { makeTaskTree } from "@deepseek-ai/exploration-domain/lib/store/task-tree.mjs";

import { makeTempDir, removeTempDir, QUIET } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 建项目 + 约束/hints + 两个资产（一个被意图锚定、一个没人管）。 */
async function seedPolicy(t) {
  const dir = makeTempDir("sorne-policy-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger: QUIET };
  const { project } = await createProject(pctx, {
    actor: "policy", name: "约束测试", scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  const store = await getStore(pctx);
  const now = new Date().toISOString();
  await store.runSerial((db) => {
    db.prepare(
      `INSERT INTO project_constraints (id, project_id, constraint_type, statement, active, created_at, created_by, created_seq)
       VALUES ('CON-1', ?, 'allow', '仅测试 127.0.0.1:9', 1, ?, 'seed', 1)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO project_constraints (id, project_id, constraint_type, statement, active, created_at, created_by, created_seq)
       VALUES ('CON-2', ?, 'deny', '禁止越出 127.0.0.1 的任何探测', 1, ?, 'seed', 2)`,
    ).run(project.id, now);
    db.prepare(
      `INSERT INTO project_hints (id, project_id, content, active, created_at, created_by, created_seq)
       VALUES ('HINT-1', ?, '优先验证未授权访问', 1, ?, 'seed', 3)`,
    ).run(project.id, now);
    // 两个资产：A-1 被意图锚定，A-2 从未被声明
    for (const [id, key, seq] of [["A-1", "被锚定资产", 4], ["A-2", "无人管资产", 5]]) {
      db.prepare(
        `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
           canonical_key, original_input, scope_status, created_at, created_by, created_seq)
         VALUES (?, ?, NULL, 'entry', 'asset-identity-v1', ?, ?, 'allowed', ?, 'seed', ?)`,
      ).run(id, project.id, key, key, now, seq);
    }
    db.prepare(
      `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
         basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
         deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
         created_at, created_by, created_seq, updated_seq)
       VALUES ('I-1', ?, NULL, '锚定 A-1 的意图', '', 'investigate', '["A-1"]', '[]', '[]',
         NULL, '[]', '', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'seed', 10, 0)`,
    ).run(project.id, now);
  });
  return { pctx, project, store };
}

test("renderPolicyBlock：deny 在前、allow 次之、hints 最后；空时返回空串", async (t) => {
  const { pctx, project, store } = await seedPolicy(t);
  const block = await store.runSerial((db) => renderPolicyBlock(db, { projectId: project.id }));

  assert.match(block, /【操作约束与人类提示/, "应有标题");
  // 注意：标题本身就含「人类提示」四个字，定位必须用各段自己的头部文本，
  // 否则 indexOf 会命中标题（这个坑第一次写这条测试就踩了）。
  const denyAt = block.indexOf("禁止（deny）");
  const allowAt = block.indexOf("允许 / 限定（allow）");
  const hintAt = block.indexOf("人类提示（最近在前");
  assert.ok(denyAt >= 0 && allowAt >= 0 && hintAt >= 0, `三段都应在：${block}`);
  assert.ok(denyAt < allowAt && allowAt < hintAt, "顺序必须是 deny → allow → hints（红线优先）");
  assert.match(block, /禁止越出 127\.0\.0\.1 的任何探测/);
  assert.match(block, /优先验证未授权访问/);

  // 无约束/hints 的项目 → 空串（不产生空段落）
  const empty = await createProject(pctx, { actor: "p", name: "空项目", scopeRules: { deny: [] } });
  const emptyBlock = await store.runSerial((db) => renderPolicyBlock(db, { projectId: empty.project.id }));
  assert.equal(emptyBlock, "");
});

test("listUnanchoredAssets：只列未被任何意图声明的资产", async (t) => {
  const { project, store } = await seedPolicy(t);
  const gaps = await store.runSerial((db) => listUnanchoredAssets(db, { projectId: project.id, limit: 10 }));
  assert.equal(gaps.total, 1, `应只有 A-2 未被锚定：${JSON.stringify(gaps)}`);
  assert.equal(gaps.items[0].id, "A-2");
  assert.equal(gaps.items[0].title, "无人管资产");
  // A-1 被意图锚定，不应出现
  assert.ok(!gaps.items.some((item) => item.id === "A-1"));
});

test("信封 gaps 段：只给 planner，且 refs 可解引用", async (t) => {
  const { pctx, project } = await seedPolicy(t);

  const planner = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "planner", budgetTokens: 6000,
  });
  const gaps = planner.envelope.sections.find((section) => section.key === "gaps");
  assert.notEqual(gaps, undefined, "planner 应有 gaps 段");
  assert.match(gaps.text, /1 个资产从未被任何意图锚定/);
  assert.match(gaps.text, /A-2/);
  assert.ok(gaps.refs.some((ref) => ref.id === "A-2"), "gaps 段必须带可解引用编号");

  const worker = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "worker", budgetTokens: 6000,
  });
  assert.equal(
    worker.envelope.sections.find((section) => section.key === "gaps"),
    undefined,
    "worker 不应看到覆盖缺口（越界挑活）",
  );
});

test("PTT 意图行显示锚点计数（有依据 vs 空想一眼可分）", async (t) => {
  const { project, store } = await seedPolicy(t);
  const tree = await store.runSerial((db) => makeTaskTree(db, { projectId: project.id, budgetTokens: 1200 }));
  assert.match(tree.text, /〔资产1〕/, `有资产的意图应显示〔资产1〕：${tree.text}`);
  assert.match(tree.text, /I-1/);
});

test("端到端：约束块真的出现在 worker 的 system prompt 里", async (t) => {
  const home = makeTempDir("sorne-policy-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;
  const ctx = await boot("policy-e2e", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", {
      name: "policy-e2e", dir: join(home, "profiles", "policy-e2e"), home, cwd: process.cwd(),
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

    const created = await service.domain.createProject({
      actor: "e2e", name: "约束端到端",
      requirement: { goal: "验证约束到达", scope: "本地", deliverables: "约束在场" },
      scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
    });
    const projectId = created.project.id;
    const now = new Date().toISOString();
    await store.runSerial((db) => {
      db.prepare(
        `INSERT INTO project_constraints (id, project_id, constraint_type, statement, active, created_at, created_by, created_seq)
         VALUES ('CON-E2E', ?, 'deny', 'E2E-禁止越界探测', 1, ?, 'seed', 1)`,
      ).run(projectId, now);
      db.prepare(
        `INSERT INTO project_hints (id, project_id, content, active, created_at, created_by, created_seq)
         VALUES ('HINT-E2E', ?, 'E2E-人类提示内容', 1, ?, 'seed', 2)`,
      ).run(projectId, now);
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES ('I-E2E-CON', ?, NULL, 'E2E 意图', '', 'investigate', '[]', '[]', '[]', NULL,
           '[]', 'E2E 条件', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'seed', 10, 0)`,
      ).run(projectId, now);
    });

    await service.adapter.setModelBinding("worker", { provider: "stub", model: "stub" }, projectId);
    const rt = service.bind({}, { projectId, actor: "runtime", role: "runtime" });
    await service.domain.dispatchAttempt({
      session: rt.session, intentId: "I-E2E-CON", workerId: "w", assignmentId: "ASM-E2E-CON",
    });
    const driver = service.createDriver();
    const scheduler = service.createScheduler({
      ownerId: "policy-e2e", driver, driverMode: "tick", tickMs: 60_000,
    });
    try { await scheduler.tick(); } finally { await scheduler.stop(); }

    assert.ok(stub.requests.length >= 1, "应至少发出一次模型请求");
    const system = (stub.requests[0].messages ?? [])
      .filter((message) => message.role === "system")
      .map((message) => (Array.isArray(message.content)
        ? message.content.map((part) => part.text ?? "").join("")
        : String(message.content ?? "")))
      .join("\n");
    assert.match(system, /【操作约束与人类提示/, `system 应含约束块：${system.slice(-800)}`);
    assert.match(system, /E2E-禁止越界探测/, "deny 约束必须出现在 system");
    assert.match(system, /E2E-人类提示内容/, "hints 必须出现在 system");
    // 约束必须排在意图之前（红线优先于任务）
    assert.ok(
      system.indexOf("【操作约束与人类提示") < system.indexOf("【本次意图"),
      "约束块应在意图段之前",
    );
  } finally {
    await ctx.fiber.dispose();
  }
});
