/**
 * 0040 —— 项目共享凭据 / 有效会话池（Credential / Session Pool）。
 *
 * 实战渗透中，Worker 获取到的有效 Cookie（如 PHPSESSID）、Bearer/JWT、自定义鉴权头
 * 或账号凭据属于项目级高价值共享资产。落入独立表后：
 *   - 任意 Worker 可直接经 credential_id 注入 http_request 复用，避免重复盲注/重复登录；
 *   - 失效时可标记 expired，防止其他 Worker 拿过期会话空跑；
 *   - 前端「凭据池」Tab 提供完整可视化与人工录入/撤销入口。
 */
export const version = 40;
export const description = "项目共享凭据与有效会话池表（project_credentials）";

export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_credentials (
      id               TEXT PRIMARY KEY,
      project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind             TEXT NOT NULL CHECK (kind IN ('cookie', 'bearer', 'header', 'basic', 'account')),
      label            TEXT NOT NULL,
      target_origin    TEXT NOT NULL DEFAULT '',
      privilege_level  TEXT NOT NULL DEFAULT 'user' CHECK (privilege_level IN ('anonymous', 'low', 'user', 'admin', 'root')),
      secret_json      TEXT NOT NULL DEFAULT '{}',
      source_ref       TEXT,
      notes            TEXT NOT NULL DEFAULT '',
      status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
      last_verified_at TEXT,
      expires_at       TEXT,
      created_at       TEXT NOT NULL,
      created_by       TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      created_seq      INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_credentials_identity
      ON project_credentials (project_id, target_origin, kind, label);
    CREATE INDEX IF NOT EXISTS idx_project_credentials_project_status
      ON project_credentials (project_id, status, created_seq DESC);
  `);
}
