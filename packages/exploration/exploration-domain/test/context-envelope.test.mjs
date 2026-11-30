/**
 * T15 —— 有限上下文包：预算裁剪、省略原因、快照可读。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { createProject } from "../lib/store/record-service.mjs";
import { getStore } from "../lib/store/record-service.mjs";
import { createUserMessage } from "../lib/store/messages.mjs";
import { buildContextEnvelope, readContextEnvelope, ROLE_BUDGETS } from "../lib/store/context-envelope.mjs";
import { openNode } from "../lib/store/reading.mjs";
import { locateRecord } from "../lib/store/records-read.mjs";
import { makeTempDir } from "./helpers.mjs";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function setup(t) {
  const dir = makeTempDir("sorne-env-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger };
  const { project } = await createProject(pctx, { actor: "t15", name: "T15 上下文", scopeRules: { deny: [] } });
  await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "第一条目标：调查登录流程" });
  await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "补充要求：注意 mock 配置" });
  return { pctx, project };
}

test("预算充足：包含授权/任务/依据/变化，且记录实际用量", async (t) => {
  const { pctx, project } = await setup(t);
  const built = await buildContextEnvelope(pctx, { projectId: project.id, role: "worker" });
  assert.ok(built.envelope.used_tokens <= built.envelope.budget_tokens);
  const keys = built.envelope.sections.map((section) => section.key);
  assert.deepEqual(keys, ["scope", "changes", "reading"], `预算内应保留高优先级段：${keys.join(",")}`);
  assert.deepEqual(built.envelope.omitted, []);
  assert.match(built.text, /# 上下文包 ENV-/);
  assert.match(built.text, /授权范围版本/);

  const loaded = await readContextEnvelope(pctx, { envelopeId: built.envelope.id });
  assert.equal(loaded.used_tokens, built.envelope.used_tokens);
  assert.equal(loaded.sections.length, built.envelope.sections.length);
});

test("预算不足：按优先级裁剪并记录遗漏原因与引用数", async (t) => {
  const { pctx, project } = await setup(t);
  const built = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "planner", budgetTokens: 40,
  });
  assert.ok(built.envelope.used_tokens <= 40, `用量不得超预算：${built.envelope.used_tokens}`);
  assert.ok(built.envelope.omitted.length >= 1, "超预算必须记录省略");
  assert.ok(built.envelope.omitted.every((item) => item.reason === "budget_exceeded"));
  assert.match(built.text, /已省略（按下面的入口按需读取，不是丢弃）/);
  // 最高优先级（授权）应被保留。
  assert.ok(built.envelope.sections.some((section) => section.key === "scope"));
  assert.equal(ROLE_BUDGETS.planner, 14_000);
});

test("指针约定：省略段必须把可解引用编号渲染成入口，不能只给条数", async (t) => {
  const { pctx, project } = await setup(t);
  const built = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "planner", budgetTokens: 40,
  });
  const omitted = built.envelope.omitted;
  assert.ok(omitted.length >= 1, "本用例需要至少一段被省略");
  // 被省略的段里有 refs 的，文本必须出现真实编号 + 可执行的读取调用（不是「N 条引用」）。
  const withRefs = omitted.filter((item) => Array.isArray(item.refs) && item.refs.some((ref) => ref?.id));
  assert.ok(withRefs.length >= 1, `应存在带编号引用的省略段：${JSON.stringify(omitted)}`);
  for (const item of withRefs) {
    const firstId = item.refs.find((ref) => ref?.id).id;
    assert.ok(built.text.includes(firstId), `省略段 ${item.key} 的编号 ${firstId} 必须出现在文本里`);
    assert.match(built.text, /read_(record|open)\(/, "省略段必须给出可执行的读取入口");
  }
  assert.doesNotMatch(built.text, /（\d+ 条引用）/, "不应再出现只给条数的旧形态");
});

test("指针约定：信封里每个 refs 都必须真的可解引用（不许计数冒充指针）", async (t) => {
  const { pctx, project } = await setup(t);
  const store = await getStore(pctx);
  // 种一条意图，让 PTT 段出现（PTT 的入口是 root:exploration，需要 openNode 能解）。
  await store.runSerial((db) => db.prepare(
    `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
       basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
       deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
       created_at, created_by, created_seq, updated_seq)
     VALUES ('I-9001', ?, NULL, '指针可解性测试', '', 'investigate', '[]', '[]', '[]', NULL,
             '[]', '', '[]', 5, '{}', '[]', 'queued', 1, NULL, ?, 'seed', 1, 0)`,
  ).run(project.id, new Date().toISOString()));

  const built = await buildContextEnvelope(pctx, {
    projectId: project.id, role: "planner", budgetTokens: 800,
  });
  const ptt = built.envelope.sections.find((section) => section.key === "ptt");
  assert.notEqual(ptt, undefined, "有意图时应出现 ptt 段");
  assert.ok(Array.isArray(ptt.refs) && ptt.refs.length >= 1, "ptt 段必须带入口引用");
  for (const ref of ptt.refs) {
    assert.equal(typeof ref.id, "string", `ref 必须带 id（不能只给 counts）：${JSON.stringify(ref)}`);
  }

  // 把「所有 refs 都能被真实读取工具解引用」作为硬约束逐个验证。
  const allRefs = [
    ...built.envelope.sections.flatMap((section) => section.refs ?? []),
    ...built.envelope.omitted.flatMap((item) => item.refs ?? []),
  ].filter((ref) => ref?.id);
  assert.ok(allRefs.length > 0, "用例需要有引用可验");
  for (const ref of allRefs) {
    if (String(ref.id).includes(":")) {
      // 虚拟节点（root:exploration 等）：必须能 openNode。
      const node = await openNode(pctx, { projectId: project.id, nodeId: ref.id });
      assert.notEqual(node, undefined, `虚拟入口 ${ref.id} 应可打开`);
    } else {
      const located = store.db ? locateRecord(store.db, project.id, ref.id) : null;
      assert.notEqual(located, null, `编号 ${ref.id}（kind=${ref.kind}）必须可解引用`);
    }
  }
});

test("回归：同一毫秒内同项目同角色的多次构建不撞信封主键", async (t) => {
  const { pctx, project } = await setup(t);
  // 复现现场：多个 worker 同时启动，`new Date().toISOString()` 落在同一毫秒。
  // 旧实现只用 projectId|role|ts 做摘要 → 第二个起全部 UNIQUE 失败，而适配器把
  // 信封构建异常吞掉（不阻断运行），这些运行就静默地拿不到上下文包。
  const now = "2026-11-19T10:13:55.305Z";
  const built = [];
  for (let i = 0; i < 8; i += 1) {
    built.push(await buildContextEnvelope(pctx, {
      projectId: project.id, role: "worker", runId: `RUN-${i}`, now,
    }));
  }
  const ids = built.map((item) => item.envelope.id);
  assert.equal(new Set(ids).size, 8, `8 次构建应得到 8 个不同编号：${ids.join(",")}`);
  for (const item of built) {
    const loaded = await readContextEnvelope(pctx, { envelopeId: item.envelope.id });
    assert.notEqual(loaded, undefined, `信封 ${item.envelope.id} 应可读回`);
  }
});
