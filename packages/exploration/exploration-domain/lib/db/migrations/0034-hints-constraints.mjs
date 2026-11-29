/**
 * 0034 —— ARTEX 操舵面：hints（规划提示）与 constraints（操作约束）。
 *
 * 对应 ARTEX 主 agent 的 add_hint / set_constraints：
 *   - hints 由人机接口写入，规划者在下一次唤醒时读取并作为方向提示；
 *   - constraints 是操作行为边界（allow / deny），注入规划与执行提示词。
 * 两者都只追加，不覆盖历史；读取取最新有效集。
 */
export const version = 34;
export const description = "操舵面：hints 与 constraints 表";

export function up(db) {
  db.exec(`
    CREATE TABLE project_hints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      content TEXT NOT NULL CHECK (length(content) > 0),
      source TEXT NOT NULL DEFAULT 'user',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_seq INTEGER NOT NULL
    );
    CREATE INDEX idx_project_hints_active ON project_hints (project_id, active, created_seq DESC);

    CREATE TABLE project_constraints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      constraint_type TEXT NOT NULL CHECK (constraint_type IN ('allow','deny')),
      statement TEXT NOT NULL CHECK (length(statement) > 0),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_seq INTEGER NOT NULL
    );
    CREATE INDEX idx_project_constraints_active ON project_constraints (project_id, active, created_seq DESC);
  `);
}
