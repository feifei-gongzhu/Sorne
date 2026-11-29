/**
 * PTT 与工作记忆（两篇论文的上下文传递机制）。
 *
 * 依据：
 *   - PentestGPT（arXiv:2308.06782 §3.2）Pentesting Task Tree：战局压成「目标→意图→
 *     产出」的树，序列化成嵌套条目；存成固定 token 块（有界）；内部节点给计数、叶子给
 *     细节；结构由程序重建，模型不能改树本身。
 *   - MemWalker（arXiv:2310.05029 §3.3）工作记忆：累积已访问节点的轨迹并注入后续
 *     prompt；有界（截断到上下文窗口）；消融掉会掉准确率，所以它必须有界且真实。
 *
 * 断言的是**行为**：预算内不超限、超限必降级、降级不丢状态计数、轨迹只增不重、
 * 越界（运行结束）后清空。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { createProject } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { makeTaskTree } from "@deepseek-ai/exploration-domain/lib/store/task-tree.mjs";
import { getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { pushWorkingMemory, renderWorkingMemory, clearWorkingMemory } from "@deepseek-ai/exploration-domain/lib/store/working-memory.mjs";
import { createRuntime } from "../lib/runtime.mjs";

import { makeTempDir, seedIntent, QUIET } from "./helpers.mjs";

async function setup(t) {
  const dir = makeTempDir("sorne-papers-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger: QUIET };
  const { project } = await createProject(pctx, {
    actor: "papers", name: "论文机制", scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  return { pctx, project };
}

/** 直接种入意图（PTT 只读这些表，不需要完整派发链）。 */
async function seedIntents(pctx, projectId, list) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    let seq = 100;
    const ids = [];
    for (const item of list) {
      const id = item.id ?? `I-${8000 + ids.length}`;
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES (?, ?, NULL, ?, '', ?, '[]', '[]', '[]', NULL, '[]', '', '[]', 5, '{}', '[]', ?, 1, NULL, ?, 'seed', ?, 0)`,
      ).run(id, projectId, item.question, item.kind ?? "investigate", item.status ?? "queued",
        new Date().toISOString(), seq);
      seq += 1;
      ids.push(id);
    }
    return ids;
  });
}

test("PTT：树包含目标/意图层级，running 在前、已完成折叠", async (t) => {
  const { pctx, project } = await setup(t);
  const store = await getStore(pctx);
  await store.runSerial((db) => db.prepare(
    "INSERT INTO goals (id, project_id, parent_goal_id, statement, status, constraint_refs, created_at, created_by, created_seq) VALUES (?, ?, NULL, ?, 'open', '[]', ?, 'seed', 1)",
  ).run("G-1", project.id, "拿到后台权限", new Date().toISOString()));
  await seedIntents(pctx, project.id, [
    { id: "I-1", question: "运行中的方向", status: "running" },
    { id: "I-2", question: "已完成的旧方向", status: "resolved" },
    { id: "I-3", question: "另一个运行方向", status: "running" },
  ]);

  const tree = makeTaskTree(store.db, { projectId: project.id, budgetTokens: 1200 });
  assert.match(tree.text, /战局树（目标 1 · 意图 3/, "标题应含三类计数");
  assert.match(tree.text, /G-1/, "目标应作为根节点出现");
  // running 意图必须在已完成之前（planner 先看活的方向）
  const runningAt = tree.text.indexOf("I-1");
  const doneAt = tree.text.indexOf("I-2");
  assert.ok(runningAt > 0 && doneAt > 0, "两条意图都应在树里");
  assert.ok(runningAt < doneAt, `running 应排在 resolved 之前：${tree.text}`);
  assert.equal(tree.level, 0, "预算充足应全展开");
});

test("PTT：超预算必须降级，且降级后仍保留状态计数（不静默丢信息）", async (t) => {
  const { pctx, project } = await setup(t);
  const store = await getStore(pctx);
  await seedIntents(pctx, project.id, Array.from({ length: 40 }, (_, i) => ({
    id: `I-${100 + i}`,
    question: `第 ${i} 条很长的意图描述，用来把上下文撑爆以触发降级：${"细节".repeat(30)}`,
    status: i < 5 ? "running" : "resolved",
  })));

  const generous = makeTaskTree(store.db, { projectId: project.id, budgetTokens: 4000 });
  const tight = makeTaskTree(store.db, { projectId: project.id, budgetTokens: 200 });

  assert.ok(thinOk(generous), `宽松预算应放得下：${generous.used_tokens}`);
  assert.ok(tight.used_tokens <= tight.budget_tokens, `紧预算不得超限：${tight.used_tokens} > ${tight.budget_tokens}`);
  assert.ok(tight.level > generous.level, "预算收紧应触发降级");
  // 降级不丢状态：标题行的三类计数与意图总数任何档位都在；最低档另有状态分布。
  assert.match(tight.text, /战局树（目标 0 · 意图 40 · 产出 0/, "降级后仍须保留战局总数");
  if (tight.level >= 3) {
    assert.match(tight.text, /意图状态：/, "降到最低档时必须给状态分布而不是空白");
    assert.match(tight.text, /running 5/, "降级后仍须能看到 running 数量");
  } else {
    // 未到最低档时，running 意图的具体条目仍应在（这是 planner 最需要的部分）
    assert.match(tight.text, /\[running\]/, "降级但仍展开时应保留活的方向");
  }
});

function thinOk(tree) {
  return tree.used_tokens <= tree.budget_tokens;
}

test("工作记忆：轨迹累积、最近优先、有界截断，且显式标注丢弃条数", async (t) => {
  const { pctx, project } = await setup(t);
  for (let i = 0; i < 30; i += 1) {
    await pushWorkingMemory(pctx, {
      projectId: project.id,
      runId: "RUN-TEST-1",
      role: "worker",
      actorId: "w1",
      kind: i % 2 === 0 ? "open" : "children",
      nodeId: `NODE-${i}`,
      summary: `第 ${i} 个节点`,
    });
  }

  const full = await renderWorkingMemory(pctx, {
    projectId: project.id, runId: "RUN-TEST-1", role: "worker", actorId: "w1", maxChars: 100_000,
  });
  assert.equal(full.entries, 30, "预算充足应保留全部轨迹");
  assert.equal(full.dropped, 0);

  const tight = await renderWorkingMemory(pctx, {
    projectId: project.id, runId: "RUN-TEST-1", role: "worker", actorId: "w1", maxChars: 300,
  });
  assert.ok(tight.entries > 0 && tight.entries < 30, `有界截断应只保留一部分：${tight.entries}`);
  assert.ok(tight.dropped > 0, "必须显式报告丢弃条数");
  assert.match(tight.text, /更早的 \d+ 条导航记录已丢弃/, "文本里要写明丢了多少");
  // 保留的是最新的（最近优先）
  assert.ok(tight.text.includes("NODE-29"), `应保留最新轨迹：${tight.text}`);
  assert.ok(!tight.text.includes("NODE-0："), `最早条目应被丢弃：${tight.text}`);
});

test("工作记忆：按运行隔离，run 之间互不串味；清空后为空", async (t) => {
  const { pctx, project } = await setup(t);
  await pushWorkingMemory(pctx, {
    projectId: project.id, runId: "RUN-A", role: "worker", actorId: "w1",
    kind: "open", nodeId: "A-NODE", summary: "A 的轨迹",
  });
  await pushWorkingMemory(pctx, {
    projectId: project.id, runId: "RUN-B", role: "worker", actorId: "w1",
    kind: "open", nodeId: "B-NODE", summary: "B 的轨迹",
  });

  const a = await renderWorkingMemory(pctx, { projectId: project.id, runId: "RUN-A", role: "worker", actorId: "w1" });
  const b = await renderWorkingMemory(pctx, { projectId: project.id, runId: "RUN-B", role: "worker", actorId: "w1" });
  assert.match(a.text, /A-NODE/);
  assert.doesNotMatch(a.text, /B-NODE/, "不同运行的轨迹不得混在一起");
  assert.match(b.text, /B-NODE/);

  await clearWorkingMemory(pctx, { projectId: project.id, runId: "RUN-A", role: "worker", actorId: "w1" });
  const cleared = await renderWorkingMemory(pctx, { projectId: project.id, runId: "RUN-A", role: "worker", actorId: "w1" });
  assert.equal(cleared.entries, 0);
  assert.equal(cleared.text, "");
});

test("运行时内存镜像：appendWorkingMemory 有界保留最近 N 条，终态可清空", async (t) => {
  const dir = makeTempDir("sorne-wm-runtime-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = createRuntime({ logger: QUIET, dataDir: dir });

  for (let i = 0; i < 40; i += 1) {
    service.appendWorkingMemory("RUN-X", { kind: "open", nodeId: `N${i}`, summary: `s${i}` });
  }
  const list = service.workingMemoryOf("RUN-X");
  assert.ok(list.length <= 24, `内存镜像应有界（≤24），实际 ${list.length}`);
  assert.equal(list[list.length - 1].nodeId, "N39", "保留的应是最近一条");

  service.clearWorkingMemory("RUN-X");
  assert.deepEqual(service.workingMemoryOf("RUN-X"), [], "清空后应为空");
  // 未提供 runId 时安全无操作（planner 的 project 模式不写内存镜像）
  service.appendWorkingMemory(null, { kind: "open", nodeId: "NOOP" });
  assert.deepEqual(service.workingMemoryOf(null), []);
});

test("回归：PTT 叶子关联必须走索引（禁止全表 SCAN）", async (t) => {
  const { pctx, project } = await setup(t);
  const store = await getStore(pctx);
  // 0039 的两个索引必须存在——它们是 PTT 能在每次 run 启动时实时渲染的前提。
  // 缺索引时实测：PRJ-0008（3462 提交 / 2272 观察）单次渲染 7.0 秒，而信封构建在
  // runSerial 写锁内，会把整个调度串行段拖死。
  const indexes = store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name IN (?, ?)",
  ).all("idx_observations_project_seq", "idx_vulnerabilities_project_seq").map((row) => row.name);
  assert.deepEqual(
    indexes.sort(),
    ["idx_observations_project_seq", "idx_vulnerabilities_project_seq"],
    "0039 的 PTT 叶子索引必须存在",
  );
  // 查询计划不得出现对 observations 的全表扫描。
  const plan = store.db.prepare(
    `EXPLAIN QUERY PLAN
     SELECT a.intent_id, o.id
       FROM submissions s
       JOIN attempts a ON a.project_id = s.project_id AND a.id = s.attempt_id
       JOIN observations o ON o.project_id = s.project_id AND o.created_seq = s.commit_seq
      WHERE s.project_id = ? AND s.commit_seq IS NOT NULL`,
  ).all(project.id).map((row) => String(row.detail ?? "")).join(" | ");
  assert.doesNotMatch(plan, /SCAN o\b/, `observations 不应全表扫描：${plan}`);
});
