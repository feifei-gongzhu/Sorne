/**
 * 0015 —— 跨存储运行身份与命令回执（设计报告 §8.1 / §9.3 / §23.1；T10/T08 领域段）。
 *
 * 四张表（字段以报告 §8.1 表为基准 + §6.1 通用字段惯例）：
 *   - project_channels：项目主群频道（首版 kind=main，project+kind 唯一）；
 *   - agent_runs：角色的一次原生执行周期（§8.1）。偏离记录（契约二.3 已证）：
 *     不设报告原文的 native_run_id 字段——原生运行身份就是 SessionId
 *     （packages/core/session/src/types.ts:21），跨会话稳定引用键为
 *     (sessionId, seq)；映射唯一由 UNIQUE(native_session_id) 承载
 *     （SQLite UNIQUE 对 NULL 不去重，planned 态可多条）。
 *     end_reason 为 §8.1 清单外补充列，承载 turn/end reason（§23.1 事务 C
 *     与 §9.3「补录终态」的落库点）。
 *   - native_command_receipts：跨边界命令回执（§9.3 先落请求、再原生、后回执）；
 *   - role_model_bindings：角色模型绑定（T08：project+role 唯一；revision 为
 *     业务自建持久 configuration_revision——契约二.7 已证 settings revision 是
 *     内存计数重启归零；provider key 含版本引用（报告 §12.4））。
 *
 * 本迁移只建表与索引；外键开关由 lib/db.mjs runner 统一管理（事务内执行，
 * schema_version 同事务落账）。
 */
export const version = 15;
export const description = "跨存储运行身份：agent_runs/命令回执/主群频道/角色模型绑定";

export function up(db) {
  db.exec(`
    CREATE TABLE project_channels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      kind TEXT NOT NULL CHECK (kind IN ('main')),
      created_at TEXT NOT NULL,
      UNIQUE (project_id, kind)
    );

    CREATE TABLE agent_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ('planner','orchestrator','worker','verifier')),
      actor_id TEXT NOT NULL,
      work_ref TEXT,
      native_session_id TEXT,
      status TEXT NOT NULL DEFAULT 'planned'
        CHECK (status IN ('planned','running','pending_verification','ended','cancelled')),
      generation INTEGER NOT NULL DEFAULT 1,
      started_at TEXT,
      ended_at TEXT,
      end_reason TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_seq INTEGER NOT NULL,
      UNIQUE (native_session_id)
    );
    CREATE INDEX idx_agent_runs_project ON agent_runs (project_id, status);
    CREATE INDEX idx_agent_runs_work ON agent_runs (project_id, work_ref);

    CREATE TABLE native_command_receipts (
      command_id TEXT PRIMARY KEY,
      business_ref TEXT NOT NULL,
      native_ref TEXT,
      status TEXT NOT NULL
        CHECK (status IN ('pending','started','unknown','failed','cancelled')),
      request_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_command_receipts_business ON native_command_receipts (business_ref);

    CREATE TABLE role_model_bindings (
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ('planner','orchestrator','worker','verifier')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (project_id, role)
    );
  `);
}
