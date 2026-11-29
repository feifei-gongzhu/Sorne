/**
 * 0024 —— 产品级模型设置（用户自配 Provider；先配置后建项目）。
 *
 * role='default' 是默认通道；role=planner/orchestrator/worker/verifier 为角色覆盖。
 * 每行独立 revision：配置变更推进版本，旧凭据错误阻断按新版本重测（§14.5）。
 * 密钥不入本表：只存 credentials 引用（api_key_ref）。
 */
export const version = 24;
export const description = "产品级模型设置（默认通道 + 四角色覆盖）";

export function up(db) {
  db.exec(`
    CREATE TABLE model_settings (
      role TEXT PRIMARY KEY,
      provider_label TEXT,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      api_key_ref TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );
  `);
}
