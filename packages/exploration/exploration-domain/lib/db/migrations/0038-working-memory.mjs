/**
 * 0038 —— 工作记忆 + PTT 叶子关联索引。
 *
 * **工作记忆**（MemWalker 工作记忆）：导航式记忆里「树是静态的，工作记忆是动态的」——
 * 模型沿轨迹访问节点时，把访问过的节点摘要累积起来注入后续 prompt；论文实测消融这项
 * 会让准确率掉 5–13%，可见轨迹记录本身在起作用（尤其回溯后保持方向感）。
 *
 * 我们此前的导航读取（read_open / read_children / read_search / read_follow / read_parent）
 * 是无状态的：读完即忘，下一轮模型不记得自己走过哪些分支。本表补上这段轨迹。
 *
 * 与 material_read_logs 的分工：
 *   - material_read_logs：证据切片读取（read_evidence_slice）的审计与定位；
 *   - working_memory    ：结构导航轨迹（读了哪棵树、哪个分支、哪次检索），供注入 prompt。
 *
 * memory_key 是作用域：有 run 按 run 隔离（worker 一次执行），无 run（planner 的 project
 * 模式）按「角色 × actor」共享——同一 planner 的多次唤醒共享轨迹，正是论文的语义。
 *
 * **PTT 叶子索引**：PTT（PentestGPT 战局树）把「意图 → 产出」串起来靠
 * `submissions.commit_seq = observations.created_seq`。该关联此前无索引：
 * EXPLAIN QUERY PLAN 实测为 `SCAN o`（每条 submission 全表扫观察），
 * PRJ-0008（3462 提交 / 2272 观察）单次渲染 **7 秒**，而 PTT 在每次 run 启动时都要
 * 渲染一次（信封构建）。补 `(project_id, created_seq)` 后走 SEARCH。
 * 同一索引对 vulnerabilities 也同样必要。
 */
export const version = 38;
export const description = "工作记忆：working_memory（导航轨迹累积，MemWalker 同构）";

export function up(db) {
  db.prepare(
    `CREATE TABLE IF NOT EXISTS working_memory (
       id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL REFERENCES projects(id),
       memory_key TEXT NOT NULL,
       run_id TEXT,
       attempt_id TEXT,
       role TEXT NOT NULL,
       actor_id TEXT NOT NULL,
       kind TEXT NOT NULL,
       node_id TEXT NOT NULL,
       summary TEXT NOT NULL DEFAULT '',
       cursor TEXT,
       seq INTEGER NOT NULL,
       created_at TEXT NOT NULL
     )`,
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_working_memory_key
       ON working_memory (project_id, memory_key, seq)`,
  ).run();
  db.prepare(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_working_memory_seq
       ON working_memory (project_id, memory_key, seq)`,
  ).run();
}
