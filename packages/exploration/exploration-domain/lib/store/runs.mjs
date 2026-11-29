/**
 * T10 —— 跨存储运行身份与命令回执（设计报告 §8.1 §9.3 §23.1）。
 *
 * 职责：把「派发决定 → 原生 start → 启动回执 → 终态收口」的跨边界命令
 * 半端持久化在业务库内（§9.3：每次跨边界命令先写本地请求记录，再执行原生
 * 操作，最后登记回执）。原生侧不在本包内——原生观测经注入函数进入
 * reconcileRuns（§9.3 崩溃窗口逐行对账），原生 start 调用本身由适配器执行，
 * 本服务只落库事务 B / 事务 C 的业务侧（§23.1）。
 *
 * 事务 B（registerPlannedRun）：command_id 幂等——同键同载荷返回原回执，
 * 同键异载荷 IDEMPOTENCY_KEY_REUSED（§23.1：记录 native_start command 与
 * planned agent_run）；pending_verification 的运行阻止同 work_ref 的新外部
 * 动作（§9.3「阻止重复外部动作」）。
 * 事务 C（markRunStarted）：回写 native_session_id（UNIQUE 承载映射唯一）与
 * 启动观测，校验 generation 与 fencing 仍有效（§23.1：原生启动较慢导致租约
 * 过期时，不允许拿旧 fencing 开始工具动作）。
 * 终态（markRunEnded / cancelRun）：turn/end reason 落库（end_reason 列）。
 * 对账（reconcileRuns）：按 §9.3 表逐行——请求未启动→确认后以 command_id
 * 幂等重试；已启动未回执→按 sessionId 补映射；无法确认→pending_verification；
 * 已终止未收口→补录终态。
 *
 * 事件：run.* 写入 outbox（与业务变更同事务，§14.1），event 序号与 A1/M2
 * 共用 "event" 项目序列（messages.allocateEventSeq），commit_seq 沿用
 * projects.next_commit_seq 惯例（与 record-service.allocateCommitSeq 同表同义，
 * 因其未导出而在本文件按同表同义实现，不改已迁文件）。
 */
import { createHash } from "node:crypto";

import { apiError } from "../errors.mjs";
import { EVENT_SCHEMA_VERSION, getStore } from "./record-service.mjs";
import { allocateEventSeq } from "./messages.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);
const RUN_STATUSES = Object.freeze(["planned", "running", "pending_verification", "ended", "cancelled"]);
const RECEIPT_STATUSES = Object.freeze(["pending", "started", "unknown", "failed", "cancelled"]);
const PRODUCER_ID = "sorne.t10.runs";

const RUN_ID_PREFIX = "RUN";
const ATTEMPT_WORK_REF_PREFIX = "attempt:";

function hashRequest(payload) {
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

/** 运行 id：项目级 "run" 序列（record-service.allocateSeq 同表同义的本地实现）。 */
function allocateRunSeq(db, projectId) {
  db.prepare(
    "INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, ?, 2) ON CONFLICT(project_id, kind) DO NOTHING",
  ).run(projectId, "run");
  const row = db
    .prepare("SELECT next_val AS n FROM id_sequences WHERE project_id = ? AND kind = ?")
    .get(projectId, "run");
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = ? AND kind = ?").run(
    row.n + 1,
    projectId,
    "run",
  );
  return row.n;
}

function formatRunId(projectId, n) {
  // 运行编号必须带项目维度：序列是按项目分配的，若只拼序号会导致跨项目 ID 冲突
  // （实测错误：UNIQUE constraint failed: agent_runs.id）。
  return `${RUN_ID_PREFIX}-${projectId}-${String(n).padStart(4, "0")}`;
}

/** 项目级 commit_seq：事务内取出并推进（projects.next_commit_seq，§14.1）。 */
function allocateCommitSeq(db, projectId) {
  const row = db.prepare("SELECT next_commit_seq AS n FROM projects WHERE id = ?").get(projectId);
  db.prepare("UPDATE projects SET next_commit_seq = ? WHERE id = ?").run(row.n + 1, projectId);
  return row.n;
}

/** run.* 事件与业务变更同事务落 outbox（event_id 形如 EVT-<projectId>-nnnnnn）。 */
function emitRunEvent(db, { projectId, eventType, subjectIds, payload, causeRef, now, workRef = null }) {
  // 任务链：Worker 运行按 work_ref=attempt:<id> 建立，事件同时引用 Attempt 与
  // 意图，主群卡片才能从「Worker 接收」直接回到任务详情。
  const subjects = [...subjectIds];
  if (typeof workRef === "string" && workRef.startsWith("attempt:")) {
    const attemptId = workRef.slice("attempt:".length);
    const attempt = db
      .prepare("SELECT intent_id FROM attempts WHERE project_id = ? AND id = ?")
      .get(projectId, attemptId);
    if (attempt) {
      if (!subjects.includes(attemptId)) subjects.push(attemptId);
      if (!subjects.includes(attempt.intent_id)) subjects.push(attempt.intent_id);
    }
  }
  const n = allocateEventSeq(db, projectId);
  const commitSeq = allocateCommitSeq(db, projectId);
  db.prepare(
    `INSERT INTO outbox (event_id, project_id, commit_seq, event_index, event_type,
       subject_ids, changed_fields, cause_refs, producer_id, schema_version, payload,
       delivery_status, delivery_attempts, created_at)
     VALUES (?, ?, ?, 1, ?, ?, '[]', ?, ?, ?, ?, 'pending', 0, ?)`,
  ).run(
    `EVT-${projectId}-${String(n).padStart(6, "0")}`,
    projectId,
    commitSeq,
    eventType,
    JSON.stringify(subjects),
    JSON.stringify(causeRef ? [causeRef] : []),
    PRODUCER_ID,
    EVENT_SCHEMA_VERSION,
    JSON.stringify(payload),
    now,
  );
}

function viewRun(row) {
  return row
    ? {
        id: row.id,
        project_id: row.project_id,
        role: row.role,
        actor_id: row.actor_id,
        work_ref: row.work_ref,
        native_session_id: row.native_session_id,
        status: row.status,
        generation: row.generation,
        started_at: row.started_at,
        ended_at: row.ended_at,
        end_reason: row.end_reason,
        created_at: row.created_at,
      }
    : null;
}

function viewReceipt(row) {
  return row
    ? {
        command_id: row.command_id,
        business_ref: row.business_ref,
        native_ref: row.native_ref,
        status: row.status,
        request_hash: row.request_hash,
        updated_at: row.updated_at,
      }
    : null;
}

function getRun(db, { runId, nativeSessionId } = {}) {
  if (runId) return db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(runId);
  if (nativeSessionId) {
    return db.prepare("SELECT * FROM agent_runs WHERE native_session_id = ?").get(nativeSessionId);
  }
  return null;
}

function getReceiptByRun(db, runId) {
  return db.prepare("SELECT * FROM native_command_receipts WHERE business_ref = ?").get(runId);
}

/** 首版频道：kind=main，项目与 kind 唯一（§8.1）；存在即复用。 */
function ensureMainChannel(db, projectId, now) {
  const existing = db
    .prepare("SELECT id FROM project_channels WHERE project_id = ? AND kind = 'main'")
    .get(projectId);
  if (existing) return existing.id;
  const id = `CHANNEL-${projectId}-main`;
  db.prepare(
    "INSERT INTO project_channels (id, project_id, kind, created_at) VALUES (?, ?, 'main', ?)",
  ).run(id, projectId, now);
  return id;
}

function requireProjectDispatchable(db, projectId) {
  const project = db.prepare("SELECT id, status FROM projects WHERE id = ?").get(projectId);
  if (!project) throw apiError("INVALID_REFERENCE", `项目不存在：${projectId}`, { project_id: projectId });
  if (project.status !== "active") {
    throw apiError("PRECONDITION_INVALID", `项目当前不可派发（${project.status}）`, {
      project_id: projectId,
      project_status: project.status,
    });
  }
  return project;
}

/** pending_verification 的运行阻止同 work_ref 的新外部动作（§9.3）。 */
function rejectIfWorkRefUnverified(db, projectId, workRef) {
  if (!workRef) return;
  const unverified = db
    .prepare(
      "SELECT id FROM agent_runs WHERE project_id = ? AND work_ref = ? AND status = 'pending_verification'",
    )
    .get(projectId, workRef);
  if (unverified) {
    throw apiError("PRECONDITION_INVALID", "存在待核对运行，阻止重复外部动作", {
      run_id: unverified.id,
      work_ref: workRef,
    });
  }
}

/* ── 事务 B：登记 native_start command 与 planned agent_run（§23.1） ── */

export async function registerPlannedRun(pctx, {
  projectId,
  role,
  actorId,
  workRef = null,
  commandId,
  request = {},
  generation = 1,
  actor = "t10",
} = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  if (!commandId || typeof commandId !== "string") {
    throw apiError("BAD_REQUEST", "registerPlannedRun 需要 commandId");
  }
  if (!actorId || typeof actorId !== "string") {
    throw apiError("BAD_REQUEST", "registerPlannedRun 需要 actorId");
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw apiError("BAD_REQUEST", "generation 必须为正整数", { generation });
  }
  const requestHash = hashRequest({ projectId, role, actorId, workRef, generation, request });
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireProjectDispatchable(db, projectId);
    rejectIfWorkRefUnverified(db, projectId, workRef);

    const existing = db
      .prepare("SELECT * FROM native_command_receipts WHERE command_id = ?")
      .get(commandId);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw apiError("IDEMPOTENCY_KEY_REUSED", "相同 command_id 携带不同载荷", {
          command_id: commandId,
          business_ref: existing.business_ref,
        });
      }
      return {
        idempotent: true,
        receipt: viewReceipt(existing),
        run: viewRun(db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(existing.business_ref)),
      };
    }

    const now = new Date().toISOString();
    ensureMainChannel(db, projectId, now);
    const id = formatRunId(projectId, allocateRunSeq(db, projectId));
    db.prepare(
      `INSERT INTO agent_runs (id, project_id, role, actor_id, work_ref, native_session_id,
         status, generation, started_at, ended_at, end_reason, created_at, created_by, created_seq)
       VALUES (?, ?, ?, ?, ?, NULL, 'planned', ?, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(id, projectId, role, actorId, workRef, generation, now, actor, 1);
    db.prepare(
      `INSERT INTO native_command_receipts (command_id, business_ref, native_ref, status,
         request_hash, created_at, updated_at)
       VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
    ).run(commandId, id, requestHash, now, now);
    return {
      idempotent: false,
      run: viewRun(db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(id)),
      receipt: viewReceipt(db.prepare("SELECT * FROM native_command_receipts WHERE command_id = ?").get(commandId)),
    };
  });
}

/* ── 事务 C：回写原生映射与启动观测（§23.1） ───────────────────────── */

export async function markRunStarted(pctx, {
  commandId,
  nativeSessionId,
  startedAt = null,
  generation,
  fencingToken = null,
} = {}) {
  if (!commandId || typeof commandId !== "string") {
    throw apiError("BAD_REQUEST", "markRunStarted 需要 commandId");
  }
  if (!nativeSessionId || typeof nativeSessionId !== "string") {
    throw apiError("BAD_REQUEST", "markRunStarted 需要 nativeSessionId（运行身份即 SessionId，契约二.3）");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const receipt = db.prepare("SELECT * FROM native_command_receipts WHERE command_id = ?").get(commandId);
    if (!receipt) {
      throw apiError("INVALID_REFERENCE", `command 回执不存在：${commandId}`, { command_id: commandId });
    }
    if (receipt.status === "started") {
      if (receipt.native_ref === nativeSessionId) {
        return {
          idempotent: true,
          receipt: viewReceipt(receipt),
          run: viewRun(db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(receipt.business_ref)),
        };
      }
      throw apiError("IDEMPOTENCY_KEY_REUSED", "command 已绑定其他原生会话", {
        command_id: commandId,
        known_native_ref: receipt.native_ref,
      });
    }
    if (receipt.status === "cancelled" || receipt.status === "failed") {
      throw apiError("STALE_STATE", `command 已终态（${receipt.status}），迟到的启动回执被拒绝`, {
        command_id: commandId,
      });
    }

    const run = db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(receipt.business_ref);
    if (!run) throw apiError("INVALID_REFERENCE", `运行不存在：${receipt.business_ref}`);
    if (run.status === "ended" || run.status === "cancelled") {
      throw apiError("STALE_STATE", "运行已终态，迟到的启动回执被拒绝", { run_id: run.id, status: run.status });
    }
    if (Number(generation) !== run.generation) {
      throw apiError("STALE_STATE", "generation 已过期：运行请求属于旧代次", {
        run_id: run.id,
        run_generation: run.generation,
        got_generation: generation,
      });
    }
    // fencing：绑定 Attempt 的运行必须携带与当前 Attempt 一致的 fencing token
    // （§23.1：租约过期导致原生启动较慢时，不允许拿旧 fencing 开始工具动作）。
    if (run.work_ref && run.work_ref.startsWith(ATTEMPT_WORK_REF_PREFIX)) {
      const attemptId = run.work_ref.slice(ATTEMPT_WORK_REF_PREFIX.length);
      const att = db
        .prepare("SELECT id, fencing_token FROM attempts WHERE id = ? AND project_id = ?")
        .get(attemptId, run.project_id);
      if (!att) {
        throw apiError("INVALID_REFERENCE", `work_ref 指向的 Attempt 不存在：${attemptId}`, { attempt_id: attemptId });
      }
      if (fencingToken == null || Number(fencingToken) !== att.fencing_token) {
        throw apiError("LEASE_EXPIRED", "fencing 不匹配：不允许以旧 fencing 开始工具动作", {
          run_id: run.id,
          attempt_id: attemptId,
          expected_fencing: att.fencing_token,
        });
      }
    }

    const now = new Date().toISOString();
    const started = startedAt || now;
    try {
      db.prepare(
        "UPDATE agent_runs SET native_session_id = ?, status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?",
      ).run(nativeSessionId, started, run.id);
    } catch (error) {
      if (/UNIQUE/i.test(String(error && error.message))) {
        throw apiError("INVALID_REFERENCE", "native session 已映射到其他运行", {
          native_session_id: nativeSessionId,
        });
      }
      throw error;
    }
    db.prepare(
      "UPDATE native_command_receipts SET status = 'started', native_ref = ?, updated_at = ? WHERE command_id = ?",
    ).run(nativeSessionId, now, commandId);
    emitRunEvent(db, {
      projectId: run.project_id,
      eventType: "run.started",
      subjectIds: [run.id],
      causeRef: commandId,
      payload: { run_id: run.id, role: run.role, actor_id: run.actor_id, native_session_id: nativeSessionId, generation: run.generation },
      workRef: run.work_ref,
      now,
    });
    return {
      idempotent: false,
      receipt: viewReceipt(db.prepare("SELECT * FROM native_command_receipts WHERE command_id = ?").get(commandId)),
      run: viewRun(db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(run.id)),
    };
  });
}

/* ── 终态收口（§23.1 turn/end reason；§9.3 补录终态） ───────────────── */

function finalizeRunInTx(db, run, { endedAt, reason, actor }) {
  if (run.status === "ended" || run.status === "cancelled") return { changed: false, run };
  const now = new Date().toISOString();
  db.prepare(
    "UPDATE agent_runs SET status = 'ended', ended_at = ?, end_reason = ? WHERE id = ?",
  ).run(endedAt || now, reason, run.id);
  const receipt = getReceiptByRun(db, run.id);
  // 已映射会话而回执未落（§9.3 行 2 变体）：按 sessionId 补记映射。
  if (receipt && receipt.status !== "started" && receipt.status !== "cancelled" && run.native_session_id) {
    db.prepare(
      "UPDATE native_command_receipts SET status = 'started', native_ref = ?, updated_at = ? WHERE command_id = ?",
    ).run(run.native_session_id, now, receipt.command_id);
  }
  emitRunEvent(db, {
    projectId: run.project_id,
    eventType: "run.ended",
    subjectIds: [run.id],
    causeRef: receipt ? receipt.command_id : null,
    payload: { run_id: run.id, role: run.role, reason, ended_at: endedAt || now, finalized_by: actor },
    workRef: run.work_ref,
    now,
  });
  return { changed: true, run: db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(run.id) };
}

export async function markRunEnded(pctx, {
  runId = null,
  nativeSessionId = null,
  reason,
  endedAt = null,
  actor = "t10",
} = {}) {
  if (!reason || typeof reason !== "string") {
    throw apiError("BAD_REQUEST", "markRunEnded 需要 reason（turn/end reason）");
  }
  if (!runId && !nativeSessionId) {
    throw apiError("BAD_REQUEST", "markRunEnded 需要 runId 或 nativeSessionId");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const run = getRun(db, { runId, nativeSessionId });
    if (!run) throw apiError("INVALID_REFERENCE", "运行不存在", { run_id: runId, native_session_id: nativeSessionId });
    const { changed, run: fresh } = finalizeRunInTx(db, run, { endedAt, reason, actor });
    return { idempotent: !changed, run: viewRun(fresh) };
  });
}

export async function cancelRun(pctx, { runId, reason = "user", cancelledAt = null, actor = "t10" } = {}) {
  if (!runId) throw apiError("BAD_REQUEST", "cancelRun 需要 runId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const run = db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(runId);
    if (!run) throw apiError("INVALID_REFERENCE", `运行不存在：${runId}`, { run_id: runId });
    if (run.status === "cancelled") {
      return { idempotent: true, run: viewRun(run) };
    }
    if (run.status === "ended") {
      throw apiError("STALE_STATE", "运行已 ended，不能改为取消", { run_id: runId });
    }
    const now = cancelledAt || new Date().toISOString();
    db.prepare(
      "UPDATE agent_runs SET status = 'cancelled', ended_at = ?, end_reason = ? WHERE id = ?",
    ).run(now, `cancelled:${reason}`, runId);
    const receipt = getReceiptByRun(db, runId);
    if (receipt && receipt.status !== "started") {
      db.prepare(
        "UPDATE native_command_receipts SET status = 'cancelled', updated_at = ? WHERE command_id = ?",
      ).run(now, receipt.command_id);
    }
    emitRunEvent(db, {
      projectId: run.project_id,
      eventType: "run.cancelled",
      subjectIds: [run.id],
      causeRef: receipt ? receipt.command_id : null,
      payload: { run_id: run.id, role: run.role, reason, cancelled_at: now },
      workRef: run.work_ref,
      now,
    });
    return { idempotent: false, run: viewRun(db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(runId)) };
  });
}

/* ── 崩溃窗口对账（§9.3 逐行） ──────────────────────────────────────── */

/**
 * queryNativeRun：注入的原生观测函数（适配器提供）。
 *   入参 { commandId, nativeRef, run }
 *   出参 { known: true, started: true, sessionId, startedAt?, ended?, reason? }
 *       | { known: true, started: false }
 *       | { known: false }   —— 无法确认原生是否已执行
 * 对账两段式：先在事务外逐行观测（原生查询是异步外部 I/O），再在各自事务内
 * 重读状态后应用迁移，状态已变化则跳过该行（不覆盖并发进展）。
 */
export async function reconcileRuns(pctx, { now = null, queryNativeRun } = {}) {
  if (typeof queryNativeRun !== "function") {
    throw apiError("BAD_REQUEST", "reconcileRuns 需要注入 queryNativeRun 原生观测函数");
  }
  const store = await getStore(pctx);
  const candidates = store.db
    .prepare(
      `SELECT r.id, r.project_id, r.role, r.status AS run_status, r.generation, r.work_ref,
              r.native_session_id, c.command_id, c.status AS receipt_status, c.native_ref
       FROM agent_runs r
       LEFT JOIN native_command_receipts c ON c.business_ref = r.id
       WHERE r.status IN ('planned','running','pending_verification')
       ORDER BY r.id`,
    )
    .all();

  const rows = [];
  for (const cand of candidates) {
    if (!cand.command_id) {
      rows.push({ run_id: cand.id, window: "no_command", action: "none" });
      continue;
    }
    const observation = await queryNativeRun({
      commandId: cand.command_id,
      nativeRef: cand.native_ref,
      run: { id: cand.id, status: cand.run_status, work_ref: cand.work_ref },
    });
    const outcome = await store.runSerial((db) => {
      const run = db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(cand.id);
      const receipt = db.prepare("SELECT * FROM native_command_receipts WHERE command_id = ?").get(cand.command_id);
      if (!run || !receipt) return { action: "skipped_missing" };
      if (run.status !== cand.run_status || receipt.status !== cand.receipt_status) {
        return { action: "skipped_state_changed", run_id: run.id, command_id: cand.command_id };
      }
      const ts = now || new Date().toISOString();

      // §9.3 行 1：请求落库，原生尚未启动 → 确认没有执行后以 command_id 幂等重试。
      if (run.status === "planned" && receipt.status === "pending") {
        if (!observation.known) return applyPendingVerification(db, run, receipt, ts, "start_unverifiable");
        if (observation.started && !observation.sessionId) {
          return applyPendingVerification(db, run, receipt, ts, "started_without_session_id");
        }
        if (observation.started && observation.sessionId) {
          return applyStartMapping(db, run, receipt, observation, ts, "started_no_receipt", observation.ended === true);
        }
        return { action: "retry_start", run_id: run.id, command_id: cand.command_id, window: "request_not_started" };
      }

      // §9.3 行 4 之后：先前无法确认 → 现已可确认的收敛路径。
      if (run.status === "pending_verification" && receipt.status === "unknown") {
        if (!observation.known) {
          return { action: "still_unverified", run_id: run.id, command_id: cand.command_id, window: "unverifiable" };
        }
        if (observation.started && !observation.sessionId) {
          return { action: "still_unverified", run_id: run.id, command_id: cand.command_id, window: "unverifiable" };
        }
        if (observation.started && observation.sessionId) {
          return applyStartMapping(db, run, receipt, observation, ts, "unverified_confirmed_started", observation.ended === true);
        }
        // 行 3：原生支持查询但不存在该运行 → 在确认没有执行后重试启动。
        db.prepare("UPDATE agent_runs SET status = 'planned' WHERE id = ?").run(run.id);
        db.prepare(
          "UPDATE native_command_receipts SET status = 'pending', updated_at = ? WHERE command_id = ?",
        ).run(ts, receipt.command_id);
        return { action: "retry_start", run_id: run.id, command_id: cand.command_id, window: "confirmed_not_executed" };
      }

      // §9.3 行 5：原生已终止，业务尚未收口 → 补录终态。
      if (run.status === "running") {
        if (observation.known && observation.started && observation.ended) {
          const { changed } = finalizeRunInTx(db, run, {
            endedAt: observation.endedAt || ts,
            reason: observation.reason || "native_ended",
            actor: "reconcile",
          });
          return {
            action: changed ? "finalize" : "none",
            run_id: run.id,
            command_id: cand.command_id,
            window: "ended_not_finalized",
          };
        }
        if (receipt.status === "unknown" && observation.known && observation.started && observation.sessionId) {
          return applyStartMapping(db, run, receipt, observation, ts, "receipt_recovered", observation.ended === true);
        }
        return { action: "none", run_id: run.id, command_id: cand.command_id, window: "still_running" };
      }

      return { action: "none", run_id: run.id, command_id: cand.command_id, window: "no_match" };
    });
    rows.push({ run_id: cand.id, command_id: cand.command_id, observed_known: observation.known === true, ...outcome });
  }
  return { at: now || new Date().toISOString(), rows };
}

/** 已启动未回执 → 按 sessionId 补映射（可选连体补录终态）。 */
function applyStartMapping(db, run, receipt, observation, ts, window, alsoFinalize) {
  if (Number(observation.generation ?? run.generation) !== run.generation) {
    return {
      action: "skipped_generation_stale",
      run_id: run.id,
      command_id: receipt.command_id,
      window,
      run_generation: run.generation,
      observed_generation: observation.generation,
    };
  }
  db.prepare(
    "UPDATE agent_runs SET native_session_id = ?, status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?",
  ).run(observation.sessionId, observation.startedAt || ts, run.id);
  db.prepare(
    "UPDATE native_command_receipts SET status = 'started', native_ref = ?, updated_at = ? WHERE command_id = ?",
  ).run(observation.sessionId, ts, receipt.command_id);
  emitRunEvent(db, {
    projectId: run.project_id,
    eventType: "run.started",
    subjectIds: [run.id],
    causeRef: receipt.command_id,
    payload: { run_id: run.id, role: run.role, native_session_id: observation.sessionId, reconciled: true },
    workRef: run.work_ref,
    now: ts,
  });
  if (alsoFinalize) {
    const fresh = db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(run.id);
    const { changed } = finalizeRunInTx(db, fresh, {
      endedAt: observation.endedAt || ts,
      reason: observation.reason || "native_ended",
      actor: "reconcile",
    });
    return {
      action: changed ? "map_started_and_finalize" : "map_started",
      run_id: run.id,
      command_id: receipt.command_id,
      window,
    };
  }
  return { action: "map_started", run_id: run.id, command_id: receipt.command_id, window };
}

/** 无法确认原生是否已执行 → 待核对并阻止重复外部动作（§9.3 行 4）。 */
function applyPendingVerification(db, run, receipt, ts, cause) {
  db.prepare("UPDATE agent_runs SET status = 'pending_verification' WHERE id = ?").run(run.id);
  db.prepare(
    "UPDATE native_command_receipts SET status = 'unknown', updated_at = ? WHERE command_id = ?",
  ).run(ts, receipt.command_id);
  emitRunEvent(db, {
    projectId: run.project_id,
    eventType: "run.pending_verification",
    subjectIds: [run.id],
    causeRef: receipt.command_id,
    payload: { run_id: run.id, role: run.role, cause },
    workRef: run.work_ref,
    now: ts,
  });
  return { action: "mark_pending_verification", run_id: run.id, command_id: receipt.command_id, window: "unverifiable" };
}

/** 只读查询：按 runId 或 nativeSessionId 取一条运行（适配器 inspect/cancel/events 用）。 */
export async function readRun(pctx, { runId = null, nativeSessionId = null } = {}) {
  if (!runId && !nativeSessionId) {
    throw apiError("BAD_REQUEST", "readRun 需要 runId 或 nativeSessionId");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => viewRun(getRun(db, { runId, nativeSessionId })));
}

export const RUN_STATUS_VALUES = RUN_STATUSES;
export const RECEIPT_STATUS_VALUES = RECEIPT_STATUSES;
