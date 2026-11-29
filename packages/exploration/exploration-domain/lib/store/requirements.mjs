/**
 * 需求版本（v1.2）：建项时四字段固化为不可变版本，供任务与 Worker 上下文核对。
 *
 * 一版需求 = 目标 / 范围与约束 / 交付与验收 三段文本 + 内容哈希。版本号按项目
 * 单调递增；历史项目没有版本行时读取侧返回 null（不猜、不回填）。
 */
import { createHash } from "node:crypto";

import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function requirementIdFor(projectId, version) {
  return `REQ-${projectId}-${String(version).padStart(4, "0")}`;
}

/** 在已有事务内写入一版需求（调用方负责 commitSeq/now）。 */
export function insertRequirementVersion(db, {
  projectId, goal = "", scope = "", deliverables = "", note = "", actor, commitSeq, now,
}) {
  const latest = db
    .prepare("SELECT COALESCE(MAX(version), 0) AS v FROM requirement_versions WHERE project_id = ?")
    .get(projectId);
  const version = latest.v + 1;
  const id = requirementIdFor(projectId, version);
  const contentSha256 = createHash("sha256")
    .update(canonicalJson({ goal, scope, deliverables }), "utf8")
    .digest("hex");
  db.prepare(
    `INSERT INTO requirement_versions (id, project_id, version, goal, scope, deliverables, note,
       content_sha256, created_at, created_by, created_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, projectId, version, goal, scope, deliverables, note, contentSha256, now, actor, commitSeq);
  return {
    id, project_id: projectId, version, goal, scope, deliverables, note,
    content_sha256: contentSha256, created_at: now, created_by: actor, created_seq: commitSeq,
  };
}

/** 事务内读取最新一版。 */
export function latestRequirementRow(db, projectId) {
  return db
    .prepare("SELECT * FROM requirement_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1")
    .get(projectId) ?? null;
}

/**
 * 正式修订需求：写入下一版并把项目当前目标/描述同步到最新版。
 * 已有任务/上下文包继续引用各自创建时的版本（历史可查）。
 */
export async function createRequirementVersion(pctx, {
  projectId, actor = "user", goal = "", scope = "", deliverables = "", note = "需求修订",
} = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "需要 projectId");
  for (const [field, value] of [["goal", goal], ["scope", scope], ["deliverables", deliverables]]) {
    if (typeof value !== "string" || value.trim() === "") {
      throw apiError("BAD_REQUEST", `需求字段 ${field} 不得为空（建项/修订都要求目标、范围、交付齐全）`);
    }
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT id, next_commit_seq FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    const commitSeq = project.next_commit_seq;
    const now = new Date().toISOString();
    const description = `范围与约束：${scope.trim()}\n交付与验收：${deliverables.trim()}`;
    db.prepare(
      `UPDATE projects SET task = ?, description = ?, next_commit_seq = ?, updated_seq = ?,
         state_version = state_version + 1 WHERE id = ?`,
    ).run(goal.trim(), description, commitSeq + 1, commitSeq, projectId);
    const requirement = insertRequirementVersion(db, {
      projectId,
      goal: goal.trim(),
      scope: scope.trim(),
      deliverables: deliverables.trim(),
      note,
      actor,
      commitSeq,
      now,
    });
    return { requirement, commit_seq: commitSeq };
  });
}

/** 读需求版本列表（1..N，供项目面展示）。 */
export async function listRequirementVersions(pctx, { projectId } = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "需要 projectId");
  const store = await getStore(pctx);
  return store.runSerial((db) => db
    .prepare(`SELECT id, project_id, version, goal, scope, deliverables, note, content_sha256,
                     created_at, created_by
                FROM requirement_versions WHERE project_id = ? ORDER BY version`)
    .all(projectId)
    .map((row) => ({ ...row })));
}

/** 读单个版本（编号或 vN）。 */
export async function readRequirementVersion(pctx, { projectId, requirementId } = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "需要 projectId");
  if (!requirementId) throw apiError("BAD_REQUEST", "需要 requirementId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = /^v\d+$/.test(requirementId)
      ? db.prepare("SELECT * FROM requirement_versions WHERE project_id = ? AND version = ?")
        .get(projectId, Number(requirementId.slice(1)))
      : db.prepare("SELECT * FROM requirement_versions WHERE project_id = ? AND id = ?")
        .get(projectId, requirementId);
    if (!row) throw apiError("INVALID_REFERENCE", `需求版本不存在：${requirementId}`);
    return { ...row };
  });
}
