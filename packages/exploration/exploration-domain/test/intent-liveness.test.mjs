import test from "node:test";
import assert from "node:assert/strict";

import { withTestServer } from "./helpers.mjs";
import { closeStore, getStore } from "../lib/store/record-service.mjs";
import { applyIntentTransition, reconcileIntentLiveness } from "../lib/store/intents.mjs";
import { reconcileProjectOrphans } from "../lib/store/attempts.mjs";

test("retryable 执行采用持久化有界重试：3 次重派后第 4 次失败自动搁置", () =>
  withTestServer(async (s) => {
    const created = await s.request("POST", "/sorne/projects", { body: { name: "有界重试项目" } });
    const projectId = created.body.project.id;
    const pctx = { dataDir: s.dataDir };
    const store = await getStore(pctx);
    const now = new Date().toISOString();
    store.db.prepare(
      `INSERT INTO intents
       (id, project_id, question, kind, status, created_at, created_by, created_seq)
       VALUES ('I-RETRY-1', ?, '不可达目标是否恢复', 'collect', 'running', ?, 'test', 2)`,
    ).run(projectId, now);

    const results = [];
    for (let n = 1; n <= 4; n += 1) {
      const attemptId = `ATT-RETRY-${n}`;
      store.db.prepare(
        `INSERT INTO attempts
         (id, project_id, intent_id, assignment_id, worker_id, fencing_token, status,
          recovery_note, created_at, created_by, created_seq)
         VALUES (?, ?, 'I-RETRY-1', ?, 'worker-test', ?, 'interrupted', ?, ?, 'test', ?)`,
      ).run(
        attemptId,
        projectId,
        `ASM-RETRY-${n}`,
        n,
        JSON.stringify({ reason_code: "retryable", reason: "target_unreachable" }),
        now,
        n + 2,
      );
      const result = store.runSerial((db) => reconcileIntentLiveness(db, {
        projectId,
        intentId: "I-RETRY-1",
        triggerAttemptId: attemptId,
      }));
      results.push(await result);
      if (n < 4) {
        await store.runSerial((db) => applyIntentTransition(db, {
          projectId,
          actor: "test",
          intentId: "I-RETRY-1",
          action: "start",
          via: "test_retry_cycle",
        }));
      }
    }

    assert.deepEqual(results.map((r) => r.action), ["requeue", "requeue", "requeue", "block"]);
    assert.equal(results[3].retry_exhausted, true);
    const intent = store.db.prepare("SELECT status, retry_count, retry_limit FROM intents WHERE id = 'I-RETRY-1'").get();
    assert.equal(intent.status, "blocked");
    assert.equal(intent.retry_count, 4);
    assert.equal(intent.retry_limit, 3);
    const shelf = store.db.prepare("SELECT status, shelve_reason, reconsider_conditions_json FROM branch_shelving WHERE branch_id = 'I-RETRY-1'").get();
    assert.equal(shelf.status, "shelved");
    assert.equal(shelf.shelve_reason, "blocked");
    assert.match(shelf.reconsider_conditions_json, /目标或依赖恢复可达/);
    await closeStore(pctx);
  }));

test("孤儿对账：attempt 全部终态但意图仍 running 的遗留被分批收口，不会一次全放", () =>
  withTestServer(async (s) => {
    const created = await s.request("POST", "/sorne/projects", { body: { name: "孤儿对账项目" } });
    const projectId = created.body.project.id;
    const pctx = { dataDir: s.dataDir };
    const store = await getStore(pctx);
    const now = new Date().toISOString();
    // 12 条孤儿：意图 running，唯一 attempt 已 completed（无活跃执行）。
    for (let n = 1; n <= 12; n += 1) {
      const intentId = `I-ORPHAN-${n}`;
      store.db.prepare(
        `INSERT INTO intents
         (id, project_id, question, kind, status, created_at, created_by, created_seq)
         VALUES (?, ?, ?, 'collect', 'running', ?, 'test', ?)`,
      ).run(intentId, projectId, `孤儿意图 ${n}`, now, n + 1);
      store.db.prepare(
        `INSERT INTO attempts
         (id, project_id, intent_id, assignment_id, worker_id, fencing_token, status, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, 'worker-test', ?, 'completed', ?, 'test', ?)`,
      ).run(`ATT-ORPHAN-${n}`, projectId, intentId, `ASM-ORPHAN-${n}`, n, now, n + 2);
    }

    // 默认每轮 8 条：一次全放会瞬间打满并发上限、挤掉正常规划流。
    const first = await reconcileProjectOrphans(pctx, projectId);
    assert.equal(first.reconciled.length, 8);
    assert.equal(first.reconciled[0].action, "requeue");

    const stillRunning = store.db
      .prepare("SELECT COUNT(*) AS c FROM intents WHERE project_id = ? AND status = 'running'")
      .get(projectId).c;
    assert.equal(stillRunning, 4);

    // 第二轮把剩下的收完；已 queued 的不再被重复迁移。
    const second = await reconcileProjectOrphans(pctx, projectId);
    assert.equal(second.reconciled.length, 4);
    const queued = store.db
      .prepare("SELECT COUNT(*) AS c FROM intents WHERE project_id = ? AND status = 'queued'")
      .get(projectId).c;
    assert.equal(queued, 12);
    const idle = await reconcileProjectOrphans(pctx, projectId);
    assert.equal(idle.reconciled.length, 0);
    await closeStore(pctx);
  }));

test("孤儿对账：按交付物证明校验决定 resolve / awaiting_review / requeue", () =>
  withTestServer(async (s) => {
    const created = await s.request("POST", "/sorne/projects", { body: { name: "完成后对账项目" } });
    const projectId = created.body.project.id;
    const pctx = { dataDir: s.dataDir };
    const store = await getStore(pctx);
    const now = new Date().toISOString();
    // 四条对照：
    // A：未声明交付物 + 有 completion 汇报 → awaiting_review（§10.1 绝不直接 resolved）
    // B：completed 但无汇报（异常态）→ requeue
    // C：声明了交付物 + completion 汇报已校验（completion_verified=true）→ resolved
    // D：声明了交付物 + completion 汇报未校验（无证明）→ requeue（禁止虚假 resolved）
    const seed = (suffix, { withReport, deliverables = "[]", content = "{}" }) => {
      const intentId = `I-DONE-${suffix}`;
      const attemptId = `ATT-DONE-${suffix}`;
      const seqBase = suffix.charCodeAt(0);
      store.db.prepare(
        `INSERT INTO intents (id, project_id, question, kind, deliverables, status, created_at, created_by, created_seq)
         VALUES (?, ?, ?, 'collect', ?, 'running', ?, 'test', ?)`,
      ).run(intentId, projectId, `已完成意图 ${suffix}`, deliverables, now, seqBase);
      store.db.prepare(
        `INSERT INTO attempts (id, project_id, intent_id, assignment_id, worker_id, fencing_token,
           status, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, 'worker-test', ?, 'completed', ?, 'test', ?)`,
      ).run(attemptId, projectId, intentId, `ASM-DONE-${suffix}`, seqBase, now, seqBase + 10);
      if (withReport) {
        store.db.prepare(
          `INSERT INTO worker_reports (id, project_id, intent_id, attempt_id, kind, task_question,
             actual_outcome, execution_status, content, omitted_sections, delivery_status,
             handling_status, created_at, created_by, created_seq)
           VALUES (?, ?, ?, ?, 'completion', '', '完成', 'leased', ?, '[]', 'delivered',
             'handled', ?, 'test', ?)`,
        ).run(`WR-DONE-${suffix}`, projectId, intentId, attemptId, content, now, seqBase + 20);
      }
    };
    seed("A", { withReport: true });
    seed("B", { withReport: false });
    seed("C", {
      withReport: true,
      deliverables: '["一条观察记录"]',
      content: JSON.stringify({ completion_verified: true }),
    });
    seed("D", {
      withReport: true,
      deliverables: '["一条观察记录"]',
      content: "{}",
    });

    const out = await reconcileProjectOrphans(pctx, projectId);
    const byIntent = new Map(out.reconciled.map((row) => [row.intent_id, row]));
    assert.equal(byIntent.get("I-DONE-A")?.action, "submit_review", "未声明交付物 → awaiting_review");
    assert.equal(byIntent.get("I-DONE-B")?.action, "requeue", "无汇报的 completed → 退回重派");
    assert.equal(byIntent.get("I-DONE-C")?.action, "resolve", "有交付物且已校验 → resolved");
    assert.equal(byIntent.get("I-DONE-D")?.action, "requeue", "有交付物但未校验 → 退回重派");

    assert.equal(store.db.prepare("SELECT status FROM intents WHERE id = 'I-DONE-A'").get().status, "awaiting_review");
    assert.equal(store.db.prepare("SELECT status FROM intents WHERE id = 'I-DONE-B'").get().status, "queued");
    assert.equal(store.db.prepare("SELECT status FROM intents WHERE id = 'I-DONE-C'").get().status, "resolved");
    assert.equal(store.db.prepare("SELECT status FROM intents WHERE id = 'I-DONE-D'").get().status, "queued");

    // 幂等：已收口的不会被再次迁移。
    const again = await reconcileProjectOrphans(pctx, projectId);
    assert.equal(again.reconciled.length, 0);
    await closeStore(pctx);
  }));
