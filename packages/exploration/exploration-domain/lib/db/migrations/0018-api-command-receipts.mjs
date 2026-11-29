/**
 * 0018 —— 主群写入命令回执（设计报告 §10「写命令有 client_message_id 或 command_id」；T24）。
 *
 * 只承载**项目交互面**的写命令幂等（发消息、控制命令）。角色运行的原生命令回执在
 * 0015 的 native_command_receipts（两者语义不同：这里是用户命令，那里是原生启动命令）。
 *
 *   - command_id 唯一：同键同载荷返回原回执；同键异载荷 conflict（§10）；
 *   - business_ref 指向该命令产生的业务记录（如 MSG-…）。
 */
export const version = 18;
export const description = "主群写入命令回执（client_message_id 幂等）";

export function up(db) {
  db.exec(`
    CREATE TABLE api_command_receipts (
      command_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      kind TEXT NOT NULL,
      business_ref TEXT,
      request_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_api_command_receipts_project ON api_command_receipts (project_id, kind);
  `);
}
