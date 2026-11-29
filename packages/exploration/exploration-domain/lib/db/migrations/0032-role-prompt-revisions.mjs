/**
 * 0032 —— 角色系统提示词版本化（ARTEX agent_prompts 同构）。
 *
 * 默认提示词由运行时幂等播种为 version 1；UI 编辑=插入新版本，当前生效=
 * 最大版本行。代码固定段（开场供给面）不落库、不可编辑，与 DB 正文分离。
 */
export const version = 32;
export const description = "角色提示词版本表 role_prompts";

export function up(db) {
  db.exec(`
    CREATE TABLE role_prompts (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('planner','orchestrator','worker','verifier')),
      version INTEGER NOT NULL CHECK (version >= 1),
      content TEXT NOT NULL CHECK (length(content) > 0),
      note TEXT,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (role, version)
    );
    CREATE INDEX idx_role_prompts_current ON role_prompts (role, version DESC);
  `);
}
