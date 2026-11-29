/**
 * 0026 —— 建项需求版本（v1.2「建项一次交代，之后可核对版本」）。
 *
 * 背景：项目表只有 task/description 两段文本，无法回答「Worker 收到的是哪一版
 * 需求」。本迁移把建项四字段固化成不可变版本，并让意图与上下文包引用版本：
 *   - requirement_versions：每次建项（或将来改需求）一行，内容哈希可核对；
 *   - intents.requirement_version_id：任务建立时基于哪一版需求；
 *   - context_envelopes.requirement_version_id：本次运行实际注入的是哪一版。
 *
 * 历史项目没有版本行（不回填猜测）；读取侧以「无版本」显式展示。
 */
export const version = 26;
export const description = "建项需求版本：requirement_versions + 意图/上下文包引用";

export function up(db) {
  db.exec(`
    CREATE TABLE requirement_versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      version INTEGER NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT '',
      deliverables TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      content_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_seq INTEGER NOT NULL,
      UNIQUE (project_id, version)
    );
    CREATE INDEX idx_requirement_versions_project
      ON requirement_versions (project_id, version);

    ALTER TABLE intents
      ADD COLUMN requirement_version_id TEXT REFERENCES requirement_versions(id);
    ALTER TABLE context_envelopes
      ADD COLUMN requirement_version_id TEXT REFERENCES requirement_versions(id);
  `);
}
