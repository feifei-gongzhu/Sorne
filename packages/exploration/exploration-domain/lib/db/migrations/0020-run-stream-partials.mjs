/**
 * 0020 —— 流式可见文本的持久边界（设计报告 §8.5；T22）。
 *
 * 原生 assistant 流是进程内瞬时帧（core/agent/src/runtime-types.ts:155-190，
 * 注释明确 chunk frames are transient）。报告要求：
 *   - 界面可显示正在输出的可见文本，但任务状态仍来自业务记录；
 *   - 进程在最终提交前退出时记录为 partial，并给出最后持久片段边界；
 *   - 历史回放保留已持久内容，界面能区分完整输出与中断输出。
 *
 * 本表只存**未提交**的可见文本边界（每个 run+attempt 一行，upsert）；attempt 以
 * committed 结束时删除该行（完整文本已由 session 的 assistant/message 事件承载，
 * 不再重复保存）。
 */
export const version = 20;
export const description = "流式可见文本的持久边界（partial 语义）";

export function up(db) {
  db.exec(`
    CREATE TABLE run_stream_partials (
      run_id TEXT NOT NULL REFERENCES agent_runs(id),
      attempt_id TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      chunk_index INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, attempt_id)
    );
    CREATE INDEX idx_run_stream_partials_run ON run_stream_partials (run_id);
  `);
}
