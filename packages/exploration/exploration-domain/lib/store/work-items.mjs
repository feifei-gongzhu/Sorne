/**
 * T14 —— 持久调度：工作项（runtime_work_items）与项目执行所有权（runtime_owners）。
 *
 * 依据设计报告：
 *   - §8.1 runtime_work_items：活动工作去重键唯一；按「项目、角色、工作对象和输入修订」
 *     去重（§11.4），next_eligible_at 承载退避到期；
 *   - §5.2 单一执行所有者：同一项目同一时刻只有一个有权调度的 generation，续租/释放/
 *     接管经比较更新；旧进程持过期 generation 时业务写入与新工具启动被拒绝；
 *   - §12.5 启动恢复顺序第 2 步：获取 runtime owner generation。
 *
 * 本服务只做持久事实（入队、认领、放回、完成、所有权 CAS）；何时调用是
 * exploration-runtime 的调度器职责（lib/scheduler.mjs），这里不依赖任何模型能力，
 * 因此没有可用模型时仍可运行（报告 §22.1「先拆开确定性维护和模型驱动」）。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);
const ITEM_STATUSES = Object.freeze(["pending", "claimed", "done", "blocked"]);

function viewItem(row) {
  return row
    ? {
        id: row.id,
        project_id: row.project_id,
        role: row.role,
        source_kind: row.source_kind,
        source_ref: row.source_ref,
        status: row.status,
        next_eligible_at: row.next_eligible_at,
        attempt_count: row.attempt_count,
        owner_generation: row.owner_generation,
        claimed_at: row.claimed_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }
    : null;
}

function viewOwner(row) {
  return row
    ? {
        project_id: row.project_id,
        owner_id: row.owner_id,
        generation: row.generation,
        expires_at: row.expires_at,
        updated_at: row.updated_at,
      }
    : null;
}

/** 工作项编号：项目级 "work_item" 序列（与 runs.mjs 的 id_sequences 用法同表同义）。 */
function allocateItemSeq(db, projectId) {
  db.prepare(
    "INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, ?, 2) ON CONFLICT(project_id, kind) DO NOTHING",
  ).run(projectId, "work_item");
  const row = db
    .prepare("SELECT next_val AS n FROM id_sequences WHERE project_id = ? AND kind = ?")
    .get(projectId, "work_item");
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = ? AND kind = ?").run(
    row.n + 1,
    projectId,
    "work_item",
  );
  return row.n;
}

function requireProject(db, projectId) {
  const project = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
  if (!project) throw apiError("INVALID_REFERENCE", `项目不存在：${projectId}`, { project_id: projectId });
}

/**
 * 入队（去重）：同 (project, role, source_kind, source_ref) 已有 pending/claimed 时返回既有项。
 * @returns {{ item: object, created: boolean }}
 */
export async function enqueueWorkItem(pctx, {
  projectId,
  role,
  sourceKind,
  sourceRef,
  nextEligibleAt = null,
  now = null,
  actor = "t14",
} = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  if (!sourceKind || typeof sourceKind !== "string") throw apiError("BAD_REQUEST", "enqueueWorkItem 需要 sourceKind");
  if (!sourceRef || typeof sourceRef !== "string") throw apiError("BAD_REQUEST", "enqueueWorkItem 需要 sourceRef");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireProject(db, projectId);
    const active = db
      .prepare(
        `SELECT * FROM runtime_work_items
          WHERE project_id = ? AND role = ? AND source_kind = ? AND source_ref = ?
            AND status IN ('pending','claimed')`,
      )
      .get(projectId, role, sourceKind, sourceRef);
    if (active) return { item: viewItem(active), created: false };

    const ts = now || new Date().toISOString();
    const id = `WI-${projectId}-${String(allocateItemSeq(db, projectId)).padStart(4, "0")}`;
    db.prepare(
      `INSERT INTO runtime_work_items (id, project_id, role, source_kind, source_ref, status,
         next_eligible_at, attempt_count, owner_generation, claimed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, NULL, NULL, ?, ?)`,
    ).run(id, projectId, role, sourceKind, sourceRef, nextEligibleAt, ts, ts);
    void actor;
    const row = db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(id);
    return { item: viewItem(row), created: true };
  });
}

/**
 * 认领到期工作项（事务内原子）：只认领 next_eligible_at 为空或已到期的 pending 项。
 * ownerGeneration 记入项上，完成/放回时校验，防止旧 generation 的迟到提交（§5.2、§18.3 R15）。
 * @returns {{ items: object[] }}
 */
export async function claimWorkItems(pctx, {
  projectId,
  role,
  ownerGeneration,
  now = null,
  limit = 10,
} = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  if (!Number.isInteger(ownerGeneration) || ownerGeneration < 1) {
    throw apiError("BAD_REQUEST", "claimWorkItems 需要正整数 ownerGeneration");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireProject(db, projectId);
    const ts = now || new Date().toISOString();
    const rows = db
      .prepare(
        `SELECT * FROM runtime_work_items
          WHERE project_id = ? AND role = ? AND status = 'pending'
            AND (next_eligible_at IS NULL OR next_eligible_at <= ?)
          ORDER BY
            -- 用户消息优先：协调器单飞时一次只处理一条，纯 FIFO 会让持续涌入的
            -- worker 汇报把用户指令长期饿死（实测消息排队永不执行）。
            CASE source_kind
              WHEN 'user_message' THEN 0
              WHEN 'coverage_gap' THEN 1
              WHEN 'worker_report' THEN 2
              ELSE 3
            END,
            next_eligible_at IS NOT NULL, next_eligible_at, created_at
          LIMIT ?`,
      )
      .all(projectId, role, ts, Math.max(1, Math.min(200, Number(limit) || 10)));
    const claimed = [];
    for (const row of rows) {
      db.prepare(
        `UPDATE runtime_work_items
            SET status = 'claimed', owner_generation = ?, claimed_at = ?, updated_at = ?,
                attempt_count = attempt_count + 1
          WHERE id = ? AND status = 'pending'`,
      ).run(ownerGeneration, ts, ts, row.id);
      claimed.push(viewItem(db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(row.id)));
    }
    return { items: claimed };
  });
}

function requireClaimedBy(db, itemId, ownerGeneration) {
  const row = db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(itemId);
  if (!row) throw apiError("INVALID_REFERENCE", `工作项不存在：${itemId}`, { item_id: itemId });
  if (row.status !== "claimed") {
    throw apiError("STALE_STATE", `工作项不是 claimed（${row.status}）`, { item_id: itemId, status: row.status });
  }
  if (Number(row.owner_generation) !== Number(ownerGeneration)) {
    throw apiError("STALE_STATE", "owner generation 已过期：迟到的工作项提交被拒绝", {
      item_id: itemId,
      item_generation: row.owner_generation,
      got_generation: ownerGeneration,
    });
  }
  return row;
}

/** 完成工作项（done/blocked）。旧 generation 的提交被拒绝（§18.3 R15）。 */
export async function completeWorkItem(pctx, { itemId, ownerGeneration, status = "done", now = null } = {}) {
  if (!itemStatusIsTerminal(status)) throw apiError("BAD_REQUEST", `非终态状态：${status}`);
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireClaimedBy(db, itemId, ownerGeneration);
    const ts = now || new Date().toISOString();
    db.prepare("UPDATE runtime_work_items SET status = ?, updated_at = ? WHERE id = ?").run(status, ts, itemId);
    return { item: viewItem(db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(itemId)) };
  });
}

/** 放回待办（可带下一次可执行时间；attempt_count 在认领时已递增）。 */
export async function releaseWorkItem(pctx, { itemId, ownerGeneration, nextEligibleAt = null, now = null } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireClaimedBy(db, itemId, ownerGeneration);
    const ts = now || new Date().toISOString();
    db.prepare(
      `UPDATE runtime_work_items SET status = 'pending', next_eligible_at = ?, owner_generation = NULL,
         claimed_at = NULL, updated_at = ? WHERE id = ?`,
    ).run(nextEligibleAt, ts, itemId);
    return { item: viewItem(db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(itemId)) };
  });
}

function itemStatusIsTerminal(status) {
  return status === "done" || status === "blocked";
}

/**
 * 回收陈旧认领：同一项目当前 owner generation 之外的 claimed 项（旧进程遗弃）
 * 放回 pending。只在持有项目执行所有权时调用。
 */
export async function reclaimStaleClaims(pctx, { projectId, ownerGeneration } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const changed = db.prepare(
      `UPDATE runtime_work_items
          SET status = 'pending', owner_generation = NULL, claimed_at = NULL, updated_at = ?
        WHERE project_id = ? AND status = 'claimed'
          AND (owner_generation IS NULL OR owner_generation != ?)`,
    ).run(new Date().toISOString(), projectId, ownerGeneration).changes;
    return { reclaimed: changed };
  });
}

/** 读工作项（诊断/测试用）。 */
export async function readWorkItem(pctx, { itemId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => viewItem(db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(itemId)));
}

/** 列工作项（可选按状态/角色过滤）。 */
export async function listWorkItems(pctx, { projectId, role = null, statuses = null, limit = 100 } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const clauses = ["project_id = ?"];
    const params = [projectId];
    if (role) { clauses.push("role = ?"); params.push(role); }
    if (Array.isArray(statuses) && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    }
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)));
    const rows = db
      .prepare(`SELECT * FROM runtime_work_items WHERE ${clauses.join(" AND ")} ORDER BY created_at LIMIT ?`)
      .all(...params);
    return { items: rows.map(viewItem) };
  });
}

/**
 * 获取项目执行所有权（§5.2）：
 *   - 无行 → 建立 generation 1；
 *   - 同 owner 且未过期 → 续租（generation 不变）；
 *   - 其他 owner 持有效租约 → OWNER_HELD；
 *   - 租约过期 → 接管，generation + 1（旧进程的后续提交按 STALE_STATE 拒绝）。
 * @returns {{ owner: object, acquired: boolean, previous: object|null }}
 */
export async function acquireOwner(pctx, { projectId, ownerId, ttlMs = 60_000, now = null } = {}) {
  if (!ownerId || typeof ownerId !== "string") throw apiError("BAD_REQUEST", "acquireOwner 需要 ownerId");
  const ttl = Math.max(1_000, Number(ttlMs) || 60_000);
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    requireProject(db, projectId);
    const ts = now ? Date.parse(now) : Date.now();
    const at = new Date(ts).toISOString();
    const expires = new Date(ts + ttl).toISOString();
    const current = db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId);

    if (!current) {
      db.prepare(
        "INSERT INTO runtime_owners (project_id, owner_id, generation, expires_at, updated_at) VALUES (?, ?, 1, ?, ?)",
      ).run(projectId, ownerId, expires, at);
      return { owner: viewOwner(db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId)), acquired: true, previous: null };
    }
    const previous = viewOwner(current);
    const live = Date.parse(current.expires_at) > ts;
    if (live && current.owner_id !== ownerId) {
      throw apiError("OWNER_HELD", "项目已有有效的执行所有者", {
        project_id: projectId,
        owner_id: current.owner_id,
        generation: current.generation,
        expires_at: current.expires_at,
      });
    }
    if (live) {
      db.prepare("UPDATE runtime_owners SET expires_at = ?, updated_at = ? WHERE project_id = ?").run(expires, at, projectId);
      return { owner: viewOwner(db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId)), acquired: true, previous };
    }
    // 过期接管：generation + 1。
    db.prepare(
      "UPDATE runtime_owners SET owner_id = ?, generation = generation + 1, expires_at = ?, updated_at = ? WHERE project_id = ?",
    ).run(ownerId, expires, at, projectId);
    return { owner: viewOwner(db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId)), acquired: true, previous };
  });
}

/** 释放所有权（主动退出；他 owner 不能释放）。 */
export async function releaseOwner(pctx, { projectId, ownerId, generation, now = null } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const current = db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId);
    if (!current) return { released: false, reason: "no-owner" };
    if (current.owner_id !== ownerId || Number(current.generation) !== Number(generation)) {
      throw apiError("STALE_STATE", "释放被拒绝：owner/generation 不匹配", {
        project_id: projectId,
        current_owner: current.owner_id,
        current_generation: current.generation,
      });
    }
    const at = now || new Date().toISOString();
    db.prepare("UPDATE runtime_owners SET expires_at = ?, updated_at = ? WHERE project_id = ?").run(at, at, projectId);
    return { released: true, owner: viewOwner(db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId)) };
  });
}

/** 校验所有权（调度与工具启动前的门）：不存在/过期/代次不符均拒绝。 */
export async function assertOwner(pctx, { projectId, generation, now = null } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const current = db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId);
    if (!current) throw apiError("OWNER_REQUIRED", "项目没有执行所有者", { project_id: projectId });
    const ts = now ? Date.parse(now) : Date.now();
    if (Date.parse(current.expires_at) <= ts) {
      throw apiError("STALE_STATE", "执行所有权已过期", { project_id: projectId, expires_at: current.expires_at });
    }
    if (Number(current.generation) !== Number(generation)) {
      throw apiError("STALE_STATE", "执行所有权代次已变更", {
        project_id: projectId,
        current_generation: current.generation,
        got_generation: generation,
      });
    }
    return { owner: viewOwner(current) };
  });
}

/** 读所有权（诊断/测试用）。 */
export async function readOwner(pctx, { projectId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => viewOwner(db.prepare("SELECT * FROM runtime_owners WHERE project_id = ?").get(projectId)));
}

export const WORK_ITEM_STATUS_VALUES = ITEM_STATUSES;
