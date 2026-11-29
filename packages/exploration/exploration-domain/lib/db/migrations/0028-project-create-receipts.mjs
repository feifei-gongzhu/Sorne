/**
 * 0028 —— 建项幂等回执（产品验收 C03）。
 *
 * 建项请求带 request_id 时，同 id 重试返回第一次创建的项目，避免超时重试
 * 建出重复项目。回执与项目同事务写入；request_id 由客户端每次表单会话生成。
 */
export const version = 28;
export const description = "建项幂等回执：project_create_receipts";

export function up(db) {
  db.exec(`
    CREATE TABLE project_create_receipts (
      request_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_project_create_receipts_project ON project_create_receipts (project_id);
  `);
}
