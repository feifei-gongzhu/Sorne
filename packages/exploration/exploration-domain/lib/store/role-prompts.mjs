/**
 * 角色系统提示词版本化存取（ARTEX agent_prompts 同构，§移植备注）：
 *   - 默认正文由运行时幂等播种为 version 1（seedRolePrompt）；
 *   - UI 编辑 = 插入新版本（setRolePrompt），当前生效 = 最大版本行；
 *   - reset = 以默认正文再插一版（历史不删，可回看）；
 *   - 代码固定段（开场供给面）不落库，由运行时在渲染后追加。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

export const ROLE_PROMPT_ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);
const MAX_CONTENT_CHARS = 200_000;

function assertRole(role) {
  if (!ROLE_PROMPT_ROLES.includes(role)) {
    throw apiError("BAD_REQUEST", `未知角色：${role}（允许：${ROLE_PROMPT_ROLES.join(" / ")}）`);
  }
}

function rowView(row) {
  return {
    id: row.id,
    role: row.role,
    version: row.version,
    content: row.content,
    note: row.note ?? null,
    updated_by: row.updated_by,
    created_at: row.created_at,
  };
}

/** 幂等播种：该角色无任何版本时，以默认正文插入 version 1。 */
export async function seedRolePrompt(pctx, { role, content, actor = "system" }) {
  assertRole(role);
  if (typeof content !== "string" || content.trim() === "") {
    throw apiError("BAD_REQUEST", "播种正文不得为空");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const existing = db
      .prepare("SELECT COUNT(*) AS c FROM role_prompts WHERE role = ?")
      .get(role).c;
    if (existing > 0) return { seeded: false, version: null };
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO role_prompts (id, role, version, content, note, updated_by, created_at)
       VALUES (?, ?, 1, ?, '内置默认（播种）', ?, ?)`,
    ).run(`RP-${role}-v1`, role, content, actor, now);
    return { seeded: true, version: 1 };
  });
}

/** 当前生效版本（最大版本行）；无任何版本时返回 null（调用方回退内置默认）。 */
export async function getCurrentRolePrompt(pctx, role) {
  assertRole(role);
  const store = await getStore(pctx);
  const db = store.db;
  const row = db
    .prepare("SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT 1")
    .get(role);
  return row ? rowView(row) : null;
}

/** 版本历史（新→旧）。 */
export async function listRolePromptVersions(pctx, role) {
  assertRole(role);
  const store = await getStore(pctx);
  return store.db
    .prepare("SELECT * FROM role_prompts WHERE role = ? ORDER BY version DESC LIMIT 50")
    .all(role)
    .map(rowView);
}

/** 插入新版本（成为当前生效版本）。 */
export async function setRolePrompt(pctx, { role, content, note = null, actor }) {
  assertRole(role);
  if (typeof content !== "string" || content.trim() === "") {
    throw apiError("BAD_REQUEST", "提示词正文不得为空");
  }
  if (content.length > MAX_CONTENT_CHARS) {
    throw apiError("BAD_REQUEST", `提示词正文过长（>${MAX_CONTENT_CHARS} 字符）`);
  }
  if (note !== null && note !== undefined && typeof note !== "string") {
    throw apiError("BAD_REQUEST", "备注必须是字符串");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const next = db
      .prepare("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM role_prompts WHERE role = ?")
      .get(role).v;
    const now = new Date().toISOString();
    const id = `RP-${role}-v${next}`;
    db.prepare(
      `INSERT INTO role_prompts (id, role, version, content, note, updated_by, created_at)
       VALUES (?, ?, ?, ?, NULLIF(?, ''), ?, ?)`,
    ).run(id, role, next, content, note ?? "", actor ?? "user", now);
    return rowView(db.prepare("SELECT * FROM role_prompts WHERE id = ?").get(id));
  });
}
