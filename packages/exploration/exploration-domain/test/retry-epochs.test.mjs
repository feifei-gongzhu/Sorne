/**
 * T18 —— 方向重试周期：旧计数留审计、新周期从零开始、只追加。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { createProject, getStore } from "../lib/store/record-service.mjs";
import { listRetryEpochs, startRetryEpoch } from "../lib/store/retry-epochs.mjs";
import { makeTempDir } from "./helpers.mjs";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function setup(t) {
  const dir = makeTempDir("sorne-epoch-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger };
  const { project } = await createProject(pctx, { actor: "t18", name: "T18 周期", scopeRules: { deny: [] } });
  const store = await getStore(pctx);
  await store.runSerial((db) => {
    db.prepare(
      `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
         basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
         deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
         created_at, created_by, created_seq, updated_seq)
       VALUES ('I-EPOCH-1', ?, NULL, '搁置后的方向', '', 'investigate', '[]', '[]', '[]', NULL, '[]', '',
               '[]', 5, '{}', '[]', 'blocked', 1, NULL, ?, 'seed', 1, 0)`,
    ).run(project.id, new Date().toISOString());
  });
  return { pctx, project, store };
}

test("T18：重新开启方向建立新周期，旧计数留在审计行", async (t) => {
  const { pctx, project, store } = await setup(t);
  // 该方向已用掉 3 次预算。
  await store.runSerial((db) => db
    .prepare("UPDATE intents SET retry_count = 3, retry_limit = 3 WHERE project_id = ? AND id = 'I-EPOCH-1'")
    .run(project.id));

  const first = await startRetryEpoch(pctx, {
    projectId: project.id, intentId: "I-EPOCH-1", reason: "用户确认条件已变化", actor: "user",
  });
  assert.equal(first.epoch.epoch, 1);
  assert.equal(first.epoch.previous_retry_count, 3, "旧计数必须留审计");
  assert.equal(first.reset.retry_count, 0);

  const row = await store.runSerial((db) => db
    .prepare("SELECT retry_count FROM intents WHERE project_id = ? AND id = 'I-EPOCH-1'").get(project.id));
  assert.equal(row.retry_count, 0, "新周期从零计数");

  // 新周期再失败两次后再次开启 → epoch 2，审计记 2。
  await store.runSerial((db) => db
    .prepare("UPDATE intents SET retry_count = 2 WHERE project_id = ? AND id = 'I-EPOCH-1'").run(project.id));
  const second = await startRetryEpoch(pctx, {
    projectId: project.id, intentId: "I-EPOCH-1", reason: "补充了新证据", actor: "user",
  });
  assert.equal(second.epoch.epoch, 2);
  assert.equal(second.epoch.previous_retry_count, 2);

  const history = await listRetryEpochs(pctx, { projectId: project.id, intentId: "I-EPOCH-1" });
  assert.equal(history.length, 2, "周期只追加");
  assert.deepEqual(history.map((entry) => entry.epoch), [1, 2]);
  assert.deepEqual(history.map((entry) => entry.previous_retry_count), [3, 2]);

  await assert.rejects(
    () => startRetryEpoch(pctx, { projectId: project.id, intentId: "I-EPOCH-1" }),
    (error) => error.code === "BAD_REQUEST",
    "必须说明重新开启的原因",
  );
});
