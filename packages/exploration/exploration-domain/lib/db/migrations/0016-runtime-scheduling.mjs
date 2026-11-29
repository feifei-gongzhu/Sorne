/**
 * 0016 —— 持久调度：工作项队列与运行所有权（设计报告 §8.1 / §12.5 / §5.2；T14）。
 *
 * 两张表：
 *   - runtime_work_items：按「项目 + 角色 + 工作对象」去重的持久待办（§8.1）。
 *     取代现行 runtime 的内存 Map/Set 去重（报告 §4.3 缺口「去重与唤醒部分依赖内存」）。
 *     活动态唯一：同 (project, role, source_kind, source_ref) 只允许一条 pending/claimed，
 *     完成或阻塞后可再次入队（attempt_count 递增，配合 §12.3 的预算与 retry_epoch）。
 *   - runtime_owners：项目级单一执行所有者（§5.2）。generation 单调递增，
 *     旧进程持有过期 generation 时业务写入与新工具启动被拒绝（§12.5 启动恢复顺序第 2 步）。
 *
 * 只建表与索引；外键开关与 schema_version 由 lib/db.mjs runner 统一管理。
 */
export const version = 16;
export const description = "持久调度：runtime_work_items 与 runtime_owners（owner generation）";

export function up(db) {
  db.exec(`
    CREATE TABLE runtime_work_items (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ('planner','orchestrator','worker','verifier')),
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','claimed','done','blocked')),
      next_eligible_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      owner_generation INTEGER,
      claimed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX idx_runtime_work_items_due
      ON runtime_work_items (project_id, role, status, next_eligible_at);

    -- 活动态唯一：同工作对象在 pending/claimed 时不可重复入队（§8.1「活动工作去重键唯一」）。
    CREATE UNIQUE INDEX uq_runtime_work_items_active
      ON runtime_work_items (project_id, role, source_kind, source_ref)
      WHERE status IN ('pending','claimed');

    CREATE TABLE runtime_owners (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),
      owner_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
