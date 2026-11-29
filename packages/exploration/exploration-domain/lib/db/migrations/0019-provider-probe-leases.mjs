/**
 * 0019 —— provider 探测租约（设计报告 §12.4 第 4/5 步；T17）。
 *
 * 退避结束后的探测必须**有界**：只允许一个必要调用探测，避免多个 Worker 同时打满
 * 恢复窗口；探测结果带递增 generation，迟到回执不得改变当前断路状态（§23.5）。
 *
 * provider_health（0013）继续承载状态；本表只承载"谁在探测、哪一代"。
 */
export const version = 19;
export const description = "provider 探测租约（单探测 + generation 防迟到覆盖）";

export function up(db) {
  db.exec(`
    CREATE TABLE provider_probe_leases (
      provider_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
