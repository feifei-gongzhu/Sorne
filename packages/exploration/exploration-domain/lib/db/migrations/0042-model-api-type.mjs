/**
 * 0042 —— 为模型配置增加接口协议类型（api_type）。
 *
 * 支持：
 *   - openai_chat（默认）：OpenAI Chat Completions 兼容协议（/chat/completions）
 *   - openai_responses：OpenAI Responses 协议（/responses）
 *   - anthropic_messages：Anthropic Messages 协议（/messages 或 /v1/messages）
 */
export const version = 42;
export const description = "add api_type column to model_settings and role_model_bindings";

function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row.name === column);
}

export function up(db) {
  if (!hasColumn(db, "model_settings", "api_type")) {
    db.exec(`ALTER TABLE model_settings ADD COLUMN api_type TEXT NOT NULL DEFAULT 'openai_chat'`);
  }
  if (!hasColumn(db, "role_model_bindings", "api_type")) {
    db.exec(`ALTER TABLE role_model_bindings ADD COLUMN api_type TEXT NOT NULL DEFAULT 'openai_chat'`);
  }
}
