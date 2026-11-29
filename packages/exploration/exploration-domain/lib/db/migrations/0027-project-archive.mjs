/**
 * 0027 —— 项目归档（v1.3 项目管理）。
 *
 * 归档不是运行状态：项目可能已停止但需要长期保留，也可能从暂停直接归档。
 * 因此不改 projects.status 的 CHECK 约束，只加两列：
 *   - archived_at：归档时间（NULL = 未归档）；
 *   - archived_from_status：归档前状态，取消归档时恢复（只允许 paused/stopped）。
 *
 * 列表默认隐藏已归档项目；归档视图按 archived_at 倒序。
 */
export const version = 27;
export const description = "项目归档：archived_at / archived_from_status";

export function up(db) {
  db.exec(`
    ALTER TABLE projects ADD COLUMN archived_at TEXT;
    ALTER TABLE projects ADD COLUMN archived_from_status TEXT;
    CREATE INDEX idx_projects_archived ON projects (archived_at);
  `);
}
