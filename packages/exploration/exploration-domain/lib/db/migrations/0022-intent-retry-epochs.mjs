/**
 * 0022 —— 方向重试周期（retry_epoch，设计报告 §12.3；T18）。
 *
 * 预算按恢复周期管理：人工重新开启搁置方向或确认条件变化后建立新周期，
 * **旧计数保留审计**，新周期计数重新开始；成功完成一个问题不自动清零其他问题的预算。
 *
 * 只追加：每次开启新周期写一行，永不改写历史。
 */
export const version = 22;
export const description = "方向重试周期（retry_epoch：旧计数审计 + 新周期重置）";

export function up(db) {
  db.exec(`
    CREATE TABLE intent_retry_epochs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      intent_id TEXT NOT NULL,
      epoch INTEGER NOT NULL CHECK (epoch >= 1),
      previous_retry_count INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      actor TEXT NOT NULL,
      started_at TEXT NOT NULL,
      UNIQUE (project_id, intent_id, epoch)
    );
    CREATE INDEX idx_intent_retry_epochs_intent ON intent_retry_epochs (project_id, intent_id, epoch);
  `);
}
