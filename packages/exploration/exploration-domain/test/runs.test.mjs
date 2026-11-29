/**
 * T10 —— 跨存储运行身份与命令回执测试（设计报告 §8.1 §9.3 §23.1）。
 *
 * 覆盖：
 *   - 事务 B / 事务 C 语义（registerPlannedRun / markRunStarted）；
 *   - §9.3 崩溃窗口逐行注入：请求未启动 / 已启动未回执 / 无法确认 / 已终止未收口；
 *   - 同 command_id 重放幂等与同键异载荷冲突；
 *   - generation / fencing 校验（§23.1：不允许拿旧 fencing 开始工具动作）；
 *   - 终态收口与 run.* outbox 事件同事务落库。
 *
 * 原生观测经注入的 queryNativeRun 模拟（适配器边界），不访问真实原生侧。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { makeTempDir } from "./helpers.mjs";
import { createProject, getStore } from "../lib/store/record-service.mjs";
import {
  registerPlannedRun,
  markRunStarted,
  markRunEnded,
  cancelRun,
  reconcileRuns,
} from "../lib/store/runs.mjs";

async function setup(name) {
  const dataDir = makeTempDir(`sorne-t10-${name}-`);
  const pctx = { dataDir, logger: { info() {}, warn() {}, error() {} } };
  const created = await createProject(pctx, { actor: "t10", name });
  const projectId = created.project.id;
  return {
    pctx,
    projectId,
    store: await getStore(pctx),
    cleanup() {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** 种子 Attempt（fencing 校验用）：真实库行，同 intent-liveness 测试的种法。 */
async function seedAttempt(env, { intentId, attemptId, fencing }) {
  const now = new Date().toISOString();
  await env.store.runSerial((db) => {
    db.prepare(
      "INSERT INTO intents (id, project_id, question, kind, status, created_at, created_by, created_seq) VALUES (?, ?, 'T10 测试意图', 'collect', 'running', ?, 'test', 1)",
    ).run(intentId, env.projectId, now);
    db.prepare(
      "INSERT INTO attempts (id, project_id, intent_id, assignment_id, worker_id, fencing_token, status, recovery_note, created_at, created_by, created_seq) VALUES (?, ?, ?, 'ASM-T10', 'worker-t10', ?, 'running', '', ?, 'test', 1)",
    ).run(attemptId, env.projectId, intentId, fencing, now);
  });
}

function queryReturning(map) {
  return async ({ commandId }) => map[commandId] ?? { known: false };
}

test("事务 B：planned 运行 + pending 回执 + main 频道；同 command_id 同载荷幂等返回原回执，异载荷报 IDEMPOTENCY_KEY_REUSED", async () => {
  const env = await setup("txnB");
  try {
    const first = await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-a",
      workRef: `attempt:ATT-T10-1`,
      commandId: "CMD-B-1",
      request: { intent_id: "I-1", generation: 1 },
      generation: 1,
    });
    assert.equal(first.idempotent, false);
    assert.equal(first.run.status, "planned");
    assert.equal(first.run.native_session_id, null);
    assert.equal(first.receipt.status, "pending");
    assert.match(first.run.id, /^RUN-PRJ-\d{4}-\d{4}$/);
    const channel = env.store.db
      .prepare("SELECT id, kind FROM project_channels WHERE project_id = ?")
      .get(env.projectId);
    assert.equal(channel.kind, "main");

    const replay = await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-a",
      workRef: `attempt:ATT-T10-1`,
      commandId: "CMD-B-1",
      request: { intent_id: "I-1", generation: 1 },
      generation: 1,
    });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.run.id, first.run.id);
    assert.equal(replay.receipt.command_id, "CMD-B-1");

    await assert.rejects(
      () =>
        registerPlannedRun(env.pctx, {
          projectId: env.projectId,
          role: "worker",
          actorId: "worker-a",
          workRef: `attempt:ATT-T10-1`,
          commandId: "CMD-B-1",
          request: { intent_id: "I-1", generation: 2 },
          generation: 1,
        }),
      (err) => {
        assert.equal(err.code, "IDEMPOTENCY_KEY_REUSED");
        return true;
      },
    );
  } finally {
    env.cleanup();
  }
});

test("事务 C：启动回执回写 native_session_id；fencing 不匹配 LEASE_EXPIRED；generation 过期 STALE_STATE；同会话重放幂等；同会话再绑他运行拒绝", async () => {
  const env = await setup("txnC");
  try {
    await seedAttempt(env, { intentId: "I-C1", attemptId: "ATT-C1", fencing: 7 });
    const planned = await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-c",
      workRef: "attempt:ATT-C1",
      commandId: "CMD-C-1",
      generation: 1,
    });

    await assert.rejects(
      () =>
        markRunStarted(env.pctx, {
          commandId: "CMD-C-1",
          nativeSessionId: "sess-late",
          generation: 1,
          fencingToken: 6,
        }),
      (err) => { assert.equal(err.code, "LEASE_EXPIRED"); return true; },
    );
    await assert.rejects(
      () =>
        markRunStarted(env.pctx, {
          commandId: "CMD-C-1",
          nativeSessionId: "sess-c",
          generation: 2,
          fencingToken: 7,
        }),
      (err) => { assert.equal(err.code, "STALE_STATE"); return true; },
    );

    const started = await markRunStarted(env.pctx, {
      commandId: "CMD-C-1",
      nativeSessionId: "sess-c-1",
      generation: 1,
      fencingToken: 7,
    });
    assert.equal(started.idempotent, false);
    assert.equal(started.run.status, "running");
    assert.equal(started.run.native_session_id, "sess-c-1");
    assert.equal(started.receipt.status, "started");
    assert.equal(started.receipt.native_ref, "sess-c-1");

    const replay = await markRunStarted(env.pctx, {
      commandId: "CMD-C-1",
      nativeSessionId: "sess-c-1",
      generation: 1,
      fencingToken: 7,
    });
    assert.equal(replay.idempotent, true);

    // 同一原生会话映射到另一个运行：映射唯一拒绝。
    const second = await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "reporter",
      actorId: "reporter-c",
      commandId: "CMD-C-2",
      generation: 1,
    });
    assert.equal(second.idempotent, false);
    await assert.rejects(
      () =>
        markRunStarted(env.pctx, {
          commandId: "CMD-C-2",
          nativeSessionId: "sess-c-1",
          generation: 1,
        }),
      (err) => { assert.equal(err.code, "INVALID_REFERENCE"); return true; },
    );
  } finally {
    env.cleanup();
  }
});

test("§9.3 行1：请求落库原生尚未启动 → 确认没有执行后以 command_id 幂等重试（本地状态不变）", async () => {
  const env = await setup("win1");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "planner",
      actorId: "planner-1",
      commandId: "CMD-W1",
      generation: 1,
    });
    const report = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({ CMD_W1: undefined, "CMD-W1": { known: true, started: false } }),
    });
    const row = report.rows.find((r) => r.command_id === "CMD-W1");
    assert.equal(row.action, "retry_start");
    assert.equal(row.window, "request_not_started");
    const run = env.store.db.prepare("SELECT status FROM agent_runs WHERE id = ?").get(row.run_id);
    assert.equal(run.status, "planned", "确认未执行后保持 planned，由适配器以同 command_id 重试");
    const receipt = env.store.db
      .prepare("SELECT status FROM native_command_receipts WHERE command_id = 'CMD-W1'")
      .get();
    assert.equal(receipt.status, "pending");
  } finally {
    env.cleanup();
  }
});

test("§9.3 行2：原生已启动、映射回执未落库 → 按 sessionId 查证后补映射", async () => {
  const env = await setup("win2");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "main",
      actorId: "orch-1",
      commandId: "CMD-W2",
      generation: 1,
    });
    const report = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({
        "CMD-W2": { known: true, started: true, sessionId: "sess-recovered", startedAt: "2026-11-11T00:00:00.000Z" },
      }),
    });
    const row = report.rows.find((r) => r.command_id === "CMD-W2");
    assert.equal(row.action, "map_started");
    assert.equal(row.window, "started_no_receipt");
    const run = env.store.db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(row.run_id);
    assert.equal(run.status, "running");
    assert.equal(run.native_session_id, "sess-recovered");
    const receipt = env.store.db
      .prepare("SELECT status, native_ref FROM native_command_receipts WHERE command_id = 'CMD-W2'")
      .get();
    assert.equal(receipt.status, "started");
    assert.equal(receipt.native_ref, "sess-recovered");
  } finally {
    env.cleanup();
  }
});

test("§9.3 行4：无法确认原生是否已执行 → pending_verification 并阻止重复外部动作", async () => {
  const env = await setup("win4");
  try {
    const workRef = "attempt:ATT-W4";
    await seedAttempt(env, { intentId: "I-W4", attemptId: "ATT-W4", fencing: 3 });
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-w4",
      workRef,
      commandId: "CMD-W4",
      generation: 1,
    });
    const report = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({ "CMD-W4": { known: false } }),
    });
    const row = report.rows.find((r) => r.command_id === "CMD-W4");
    assert.equal(row.action, "mark_pending_verification");
    assert.equal(row.window, "unverifiable");
    const run = env.store.db.prepare("SELECT status FROM agent_runs WHERE id = ?").get(row.run_id);
    assert.equal(run.status, "pending_verification");
    const receipt = env.store.db
      .prepare("SELECT status FROM native_command_receipts WHERE command_id = 'CMD-W4'")
      .get();
    assert.equal(receipt.status, "unknown");

    // 阻止重复外部动作：同 work_ref 的新派发被拒绝。
    await assert.rejects(
      () =>
        registerPlannedRun(env.pctx, {
          projectId: env.projectId,
          role: "worker",
          actorId: "worker-w4b",
          workRef,
          commandId: "CMD-W4B",
          generation: 1,
        }),
      (err) => { assert.equal(err.code, "PRECONDITION_INVALID"); return true; },
    );

    // 再次无法确认 → 保持待核对。
    const again = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({ "CMD-W4": { known: false } }),
    });
    assert.equal(again.rows.find((r) => r.command_id === "CMD-W4").action, "still_unverified");
  } finally {
    env.cleanup();
  }
});

test("§9.3 行3：待核对后确认原生不存在该运行 → 恢复 planned 并以 command_id 重试启动", async () => {
  const env = await setup("win3");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "reporter",
      actorId: "reporter-1",
      commandId: "CMD-W3",
      generation: 1,
    });
    await reconcileRuns(env.pctx, { queryNativeRun: queryReturning({ "CMD-W3": { known: false } }) });
    const report = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({ "CMD-W3": { known: true, started: false } }),
    });
    const row = report.rows.find((r) => r.command_id === "CMD-W3");
    assert.equal(row.action, "retry_start");
    assert.equal(row.window, "confirmed_not_executed");
    const run = env.store.db.prepare("SELECT status FROM agent_runs WHERE id = ?").get(row.run_id);
    assert.equal(run.status, "planned", "确认没有执行后回到 planned 待重试");
    const receipt = env.store.db
      .prepare("SELECT status FROM native_command_receipts WHERE command_id = 'CMD-W3'")
      .get();
    assert.equal(receipt.status, "pending");
  } finally {
    env.cleanup();
  }
});

test("§9.3 行5：原生已终止、业务尚未收口 → 补录终态（turn/end reason 落库）", async () => {
  const env = await setup("win5");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-w5",
      commandId: "CMD-W5",
      generation: 1,
    });
    await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({
        "CMD-W5": { known: true, started: true, sessionId: "sess-w5", startedAt: "2026-11-11T01:00:00.000Z" },
      }),
    });
    const report = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({
        "CMD-W5": {
          known: true, started: true, sessionId: "sess-w5",
          ended: true, endedAt: "2026-11-11T01:05:00.000Z", reason: "completed",
        },
      }),
    });
    const row = report.rows.find((r) => r.command_id === "CMD-W5");
    assert.equal(row.action, "finalize");
    assert.equal(row.window, "ended_not_finalized");
    const run = env.store.db.prepare("SELECT status, ended_at, end_reason FROM agent_runs WHERE id = ?").get(row.run_id);
    assert.equal(run.status, "ended");
    assert.equal(run.end_reason, "completed");
    assert.equal(run.ended_at, "2026-11-11T01:05:00.000Z");

    // 已收口后再对账：终态运行不进入候选（无新行、不重复外部动作）。
    const again = await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({
        "CMD-W5": { known: true, started: true, sessionId: "sess-w5", ended: true, reason: "completed" },
      }),
    });
    assert.equal(
      again.rows.find((r) => r.command_id === "CMD-W5"),
      undefined,
      "终态运行不再参与崩溃窗口对账",
    );
  } finally {
    env.cleanup();
  }
});

test("终态：markRunEnded 落 turn/end reason 且幂等（可按 nativeSessionId 定位）；cancelRun 落取消回执；ended 后取消拒绝", async () => {
  const env = await setup("terminal");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-t",
      commandId: "CMD-T1",
      generation: 1,
    });
    await markRunStarted(env.pctx, { commandId: "CMD-T1", nativeSessionId: "sess-t1", generation: 1 });
    const ended = await markRunEnded(env.pctx, {
      nativeSessionId: "sess-t1",
      reason: "completed",
      endedAt: "2026-11-11T02:00:00.000Z",
    });
    assert.equal(ended.idempotent, false);
    assert.equal(ended.run.status, "ended");
    assert.equal(ended.run.end_reason, "completed");
    const again = await markRunEnded(env.pctx, { nativeSessionId: "sess-t1", reason: "completed" });
    assert.equal(again.idempotent, true);

    await assert.rejects(
      () => cancelRun(env.pctx, { runId: ended.run.id, reason: "user" }),
      (err) => { assert.equal(err.code, "STALE_STATE"); return true; },
    );

    const planned2 = await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "planner",
      actorId: "planner-t",
      commandId: "CMD-T2",
      generation: 1,
    });
    const cancelled = await cancelRun(env.pctx, { runId: planned2.run.id, reason: "user_stop" });
    assert.equal(cancelled.idempotent, false);
    assert.equal(cancelled.run.status, "cancelled");
    assert.equal(cancelled.run.end_reason, "cancelled:user_stop");
    const receipt = env.store.db
      .prepare("SELECT status FROM native_command_receipts WHERE command_id = 'CMD-T2'")
      .get();
    assert.equal(receipt.status, "cancelled");
  } finally {
    env.cleanup();
  }
});

test("run.* 事件与业务变更同事务落 outbox（run.started / run.ended / run.pending_verification）", async () => {
  const env = await setup("events");
  try {
    await registerPlannedRun(env.pctx, {
      projectId: env.projectId,
      role: "worker",
      actorId: "worker-e",
      commandId: "CMD-E1",
      generation: 1,
    });
    await reconcileRuns(env.pctx, { queryNativeRun: queryReturning({ "CMD-E1": { known: false } }) });
    await reconcileRuns(env.pctx, {
      queryNativeRun: queryReturning({ "CMD-E1": { known: true, started: true, sessionId: "sess-e1" } }),
    });
    await markRunEnded(env.pctx, { nativeSessionId: "sess-e1", reason: "completed" });
    const types = env.store.db
      .prepare("SELECT event_type FROM outbox WHERE project_id = ? ORDER BY commit_seq, event_index")
      .all(env.projectId)
      .map((r) => r.event_type);
    assert.deepEqual(types, ["run.pending_verification", "run.started", "run.ended"]);
  } finally {
    env.cleanup();
  }
});
