/**
 * T14 —— 持久调度：工作项队列与项目执行所有权。
 *
 * 覆盖（报告 §5.2、§8.1、§11.4、§12.5、§18.3 R14/R15）：
 *   - 工作项按「项目+角色+工作对象」去重：活动态唯一，完成后可再入队；
 *   - 认领只取到期项，attempt_count 递增并记 owner_generation；
 *   - 旧 generation 的完成/放回被拒绝（迟到提交）；
 *   - 所有权：同 owner 续租不换代；他人持有效租约 OWNER_HELD；过期接管 generation+1；
 *     旧 generation 的 assertOwner 拒绝。
 *
 * 真实 SQLite 临时目录，无 mock；只依赖持久层，因此没有可用模型也能运行（§22.1）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { createProject } from "../lib/store/record-service.mjs";
import {
  acquireOwner,
  assertOwner,
  claimWorkItems,
  completeWorkItem,
  enqueueWorkItem,
  listWorkItems,
  readOwner,
  releaseOwner,
  releaseWorkItem,
} from "../lib/store/work-items.mjs";
import { makeTempDir } from "./helpers.mjs";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function setup(t) {
  const dir = makeTempDir("sorne-t14-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger };
  const { project } = await createProject(pctx, { actor: "t14", name: "T14 调度" });
  return { pctx, project };
}

test("工作项去重：活动态唯一，完成后可再次入队", async (t) => {
  const { pctx, project } = await setup(t);
  const source = { projectId: project.id, role: "worker", sourceKind: "attempt", sourceRef: "ATT-1" };

  const first = await enqueueWorkItem(pctx, source);
  assert.equal(first.created, true);
  const again = await enqueueWorkItem(pctx, source);
  assert.equal(again.created, false);
  assert.equal(again.item.id, first.item.id);

  await claimWorkItems(pctx, { projectId: project.id, role: "worker", ownerGeneration: 1 });
  await completeWorkItem(pctx, { itemId: first.item.id, ownerGeneration: 1, status: "done" });

  const third = await enqueueWorkItem(pctx, source);
  assert.equal(third.created, true, "完成后再入队应创建新项（活动态唯一只约束 pending/claimed）");
  assert.notEqual(third.item.id, first.item.id);
});

test("认领只取到期项；旧 generation 的完成与放回被拒绝", async (t) => {
  const { pctx, project } = await setup(t);
  const base = { projectId: project.id, role: "worker" };
  const due = await enqueueWorkItem(pctx, { ...base, sourceKind: "attempt", sourceRef: "ATT-DUE" });
  const later = await enqueueWorkItem(pctx, {
    ...base,
    sourceKind: "attempt",
    sourceRef: "ATT-LATER",
    nextEligibleAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  const claimed = await claimWorkItems(pctx, { projectId: project.id, role: "worker", ownerGeneration: 7 });
  assert.deepEqual(claimed.items.map((item) => item.id), [due.item.id], "只应认领到期项");
  assert.equal(claimed.items[0].attempt_count, 1);
  assert.equal(claimed.items[0].owner_generation, 7);

  await assert.rejects(
    () => completeWorkItem(pctx, { itemId: due.item.id, ownerGeneration: 6, status: "done" }),
    (error) => error.code === "STALE_STATE",
    "旧 generation 的完成必须被拒绝",
  );
  await assert.rejects(
    () => releaseWorkItem(pctx, { itemId: due.item.id, ownerGeneration: 8 }),
    (error) => error.code === "STALE_STATE",
    "非认领者的放回必须被拒绝",
  );

  const released = await releaseWorkItem(pctx, { itemId: due.item.id, ownerGeneration: 7, nextEligibleAt: null });
  assert.equal(released.item.status, "pending");
  assert.equal(released.item.owner_generation, null);

  const all = await listWorkItems(pctx, { projectId: project.id, role: "worker" });
  assert.equal(all.items.length, 2);
  assert.equal(later.item.status, "pending");
});

test("执行所有权：续租不换代、他人被拒、过期接管换代、旧代次被拒", async (t) => {
  const { pctx, project } = await setup(t);
  const projectId = project.id;

  const first = await acquireOwner(pctx, { projectId, ownerId: "runtime-a", ttlMs: 60_000 });
  assert.equal(first.owner.generation, 1);

  const renew = await acquireOwner(pctx, { projectId, ownerId: "runtime-a", ttlMs: 60_000 });
  assert.equal(renew.owner.generation, 1, "同 owner 续租不换代");

  await assert.rejects(
    () => acquireOwner(pctx, { projectId, ownerId: "runtime-b", ttlMs: 60_000 }),
    (error) => error.code === "OWNER_HELD",
    "他人持有效租约时不得抢占",
  );

  // 过期接管：把租约到期写成过去（真实库行，不用 mock）。
  const store = await (await import("../lib/store/record-service.mjs")).getStore(pctx);
  store.runSerial((db) => db
    .prepare("UPDATE runtime_owners SET expires_at = ? WHERE project_id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), projectId));

  const takeover = await acquireOwner(pctx, { projectId, ownerId: "runtime-b", ttlMs: 60_000 });
  assert.equal(takeover.owner.generation, 2, "过期接管 generation+1");
  assert.equal(takeover.owner.owner_id, "runtime-b");

  await assert.rejects(
    () => assertOwner(pctx, { projectId, generation: 1 }),
    (error) => error.code === "STALE_STATE",
    "旧代次的调度权必须被拒绝",
  );
  const ok = await assertOwner(pctx, { projectId, generation: 2 });
  assert.equal(ok.owner.owner_id, "runtime-b");

  const released = await releaseOwner(pctx, { projectId, ownerId: "runtime-b", generation: 2 });
  assert.equal(released.released, true);
  const after = await readOwner(pctx, { projectId });
  assert.equal(after.generation, 2, "释放不删除代次（保留审计）");
});

test("没有模型也能运行：入队/认领/完成全链只依赖持久层", async (t) => {
  const { pctx, project } = await setup(t);
  // 本用例不创建任何 Agent、不注册任何 LLM：只用持久调度面。
  const owner = await acquireOwner(pctx, { projectId: project.id, ownerId: "maintenance", ttlMs: 30_000 });
  const item = await enqueueWorkItem(pctx, {
    projectId: project.id,
    role: "main",
    sourceKind: "user_message",
    sourceRef: "MSG-X",
  });
  const claimed = await claimWorkItems(pctx, {
    projectId: project.id,
    role: "main",
    ownerGeneration: owner.owner.generation,
  });
  assert.equal(claimed.items.length, 1);
  const done = await completeWorkItem(pctx, {
    itemId: claimed.items[0].id,
    ownerGeneration: owner.owner.generation,
    status: "done",
  });
  assert.equal(done.item.status, "done");
  assert.equal(done.item.id, item.item.id);
});

test("认领优先级：用户消息先于汇报与意图，避免长期饿死", async (t) => {
  const { pctx, project } = await setup(t);
  // 刻意先入队汇报与意图，再入队用户消息（FIFO 下消息会排最后）。
  await enqueueWorkItem(pctx, { projectId: project.id, role: "main", sourceKind: "intent", sourceRef: "I-001" });
  await enqueueWorkItem(pctx, { projectId: project.id, role: "main", sourceKind: "worker_report", sourceRef: "WR-001" });
  await enqueueWorkItem(pctx, { projectId: project.id, role: "main", sourceKind: "coverage_gap", sourceRef: "A-001" });
  await enqueueWorkItem(pctx, { projectId: project.id, role: "main", sourceKind: "user_message", sourceRef: "MSG-001" });

  const owner = await acquireOwner(pctx, { projectId: project.id, ownerId: "prio-owner" });
  const claimed = await claimWorkItems(pctx, {
    projectId: project.id, role: "main", ownerGeneration: owner.owner.generation, limit: 4,
  });
  assert.deepEqual(
    claimed.items.map((item) => item.source_kind),
    ["user_message", "coverage_gap", "worker_report", "intent"],
    `应优先认领用户消息：${JSON.stringify(claimed.items.map((i) => i.source_kind))}`,
  );
});
