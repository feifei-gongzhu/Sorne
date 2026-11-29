/**
 * 0039 —— PTT 叶子关联索引（性能修复）。
 *
 * PTT（PentestGPT 战局树）把「意图 → 产出」串起来靠
 * `submissions.commit_seq = observations.created_seq`（同事务写入记录的序号口径，
 * 见 port/docs/task-chain.md §2）。该关联此前**没有任何索引**：
 *
 *   EXPLAIN QUERY PLAN 实测 → `SCAN o`（每条 submission 全表扫观察表）
 *   PRJ-0008（3462 提交 / 2272 观察 / 307 意图）单次渲染 = **7.0 秒**
 *
 * 而 PTT 在**每次 run 启动时**都会渲染一次（作为上下文信封的 ptt 段），一次探索
 * 有数百个 run —— 7 秒 × 数百次会让整个调度瘫住（还会和写锁抢 runSerial 串行段）。
 *
 * 补两条 `(project_id, created_seq)` 后走 SEARCH。索引名与 0001 的既有命名风格一致
 * （idx_<table>_<cols>）；全部 IF NOT EXISTS，旧库升级幂等。
 */
export const version = 39;
export const description = "PTT 叶子关联索引：observations/vulnerabilities 按 (project_id, created_seq)";

export function up(db) {
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_observations_project_seq ON observations (project_id, created_seq)",
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_vulnerabilities_project_seq ON vulnerabilities (project_id, created_seq)",
  ).run();
}
