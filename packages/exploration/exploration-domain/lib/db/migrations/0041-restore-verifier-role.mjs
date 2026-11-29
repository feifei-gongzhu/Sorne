/**
 * 0041 —— 恢复独立复验角色 verifier：
 *
 * 为支持独立 PoC 自动化复验闭环（发现者与复验者上下文隔离），把五张带 role CHECK 的表
 * 扩展为允许 'verifier'：
 *   agent_runs.role、role_model_bindings.role、context_envelopes.role、
 *   runtime_work_items.role、role_prompts.role。
 */
export const version = 41;
export const description = "角色链恢复 verifier（独立 PoC 复验角色）";
export const rebuildsReferencedTable = true;

const NEW_ROLES = `('main','goals','planner','worker','reporter','verifier')`;

export function up(db) {
  db.exec("PRAGMA foreign_keys = OFF");

  const rebuild = (table, createSql) => {
    const tmp = `${table}__new`;
    db.exec(createSql.replaceAll(`${table}__new`, tmp));
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    db.exec(`INSERT INTO ${tmp} (${cols.join(", ")}) SELECT ${cols.join(", ")} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
  };

  rebuild("agent_runs", `
    CREATE TABLE agent_runs__new (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ${NEW_ROLES}),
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
  `);
  db.exec("CREATE INDEX idx_agent_runs_project ON agent_runs (project_id, status)");
  db.exec("CREATE INDEX idx_agent_runs_work ON agent_runs (project_id, work_ref)");

  rebuild("role_model_bindings", `
    CREATE TABLE role_model_bindings__new (
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ${NEW_ROLES}),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      base_url TEXT,
      provider_label TEXT,
      api_key_ref TEXT,
      PRIMARY KEY (project_id, role)
    );
  `);

  rebuild("context_envelopes", `
    CREATE TABLE context_envelopes__new (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ${NEW_ROLES}),
      run_id TEXT,
      budget_tokens INTEGER NOT NULL,
      used_tokens INTEGER NOT NULL,
      sections TEXT NOT NULL DEFAULT '[]',
      omitted TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      requirement_version_id TEXT REFERENCES requirement_versions(id)
    );
  `);

  rebuild("runtime_work_items", `
    CREATE TABLE runtime_work_items__new (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      role TEXT NOT NULL CHECK (role IN ${NEW_ROLES}),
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
  `);

  rebuild("role_prompts", `
    CREATE TABLE role_prompts__new (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ${NEW_ROLES}),
      version INTEGER NOT NULL CHECK (version >= 1),
      content TEXT NOT NULL CHECK (length(content) > 0),
      note TEXT,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (role, version)
    );
  `);
  db.exec("CREATE INDEX idx_role_prompts_current ON role_prompts (role, version DESC)");
  db.exec("CREATE INDEX idx_context_envelopes_project ON context_envelopes (project_id, created_at)");
  db.exec(`CREATE INDEX idx_runtime_work_items_due
             ON runtime_work_items (project_id, role, status, next_eligible_at)`);
  db.exec(`CREATE UNIQUE INDEX uq_runtime_work_items_active
             ON runtime_work_items (project_id, role, source_kind, source_ref)
            WHERE status IN ('pending','claimed')`);

  db.exec("PRAGMA foreign_keys = ON");
}
