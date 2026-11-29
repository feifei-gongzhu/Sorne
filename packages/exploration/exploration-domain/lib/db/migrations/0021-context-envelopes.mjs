/**
 * 0021 —— 角色运行的有限上下文包（设计报告 §11.1；T15）。
 *
 * 每次角色运行建立 ContextEnvelope，并**保存所用引用及版本**：
 *   - 目标、授权范围版本、当前角色问题/身份、当前意图/plan_run/verification_job；
 *   - 分层阅读入口与最近检查点、定向消息与增量边界；
 *   - 少量直接依据（带版本）、未覆盖/被截断提示、允许的工具目录。
 *
 * 预算在调用前计算：超预算时按优先级保留授权/任务/直接前提/最新变化，其余只留
 * ID 与读取入口，并记录遗漏原因（§11.3）。本表保存信封快照，便于审计"模型看到了什么"。
 */
export const version = 21;
export const description = "角色运行的有限上下文包（ContextEnvelope 快照）";

export function up(db) {
  db.exec(`
    CREATE TABLE context_envelopes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ('planner','orchestrator','worker','verifier')),
      run_id TEXT,
      budget_tokens INTEGER NOT NULL,
      used_tokens INTEGER NOT NULL,
      sections TEXT NOT NULL DEFAULT '[]',
      omitted TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_context_envelopes_project ON context_envelopes (project_id, created_at);
  `);
}
