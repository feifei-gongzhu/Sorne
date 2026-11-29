/**
 * 0025 —— 提交回执与执行尝试的稳定关联（任务链展示的数据前提）。
 *
 * 背景：`submit()` 的信封本来就带 `attempt_id`（用于幂等摘要与引用校验），
 * 但此前只校验不落库。任务链要把「Worker 接收 → 阶段交付」串起来，就必须
 * 能从一个 Attempt 精确反查它提交过的记录；靠 `created_by` 或时间窗猜测会在
 * 同一执行者多次执行时误挂。
 *
 * 本迁移只加一列与一个索引：历史提交保持 NULL（不回溯猜测归属）。
 */
export const version = 25;
export const description = "提交回执关联执行尝试：submissions.attempt_id";

export function up(db) {
  db.exec(`
    ALTER TABLE submissions ADD COLUMN attempt_id TEXT REFERENCES attempts(id);
    CREATE INDEX idx_submissions_attempt ON submissions (project_id, attempt_id);
  `);
}
