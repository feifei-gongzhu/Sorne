/**
 * 0043 —— 持久化 Planner 跨唤醒待办、intent_target_assets 覆盖索引、以及双速模式字段。
 *
 *   1. planner_todos：把原本仅存在 runtime 内存的跨唤醒待办持久化到 SQLite，重启不失忆；
 *   2. intent_target_assets：以触发器自动维护的 (project_id, asset_id, intent_id) 索引表，
 *      消除 listUnanchoredAssets / coverage_gap 高频 json_each 全表扫；
 *   3. projects.execution_mode / projects.auto_expand：支持 direct（1–2 步直通）与
 *      campaign（长程战役）双速自适应执行。
 */
export const version = 43;
export const description = "persistent planner todos, intent_target_assets index, and project execution_mode";

function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row.name === column);
}

export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS planner_todos (
      project_id TEXT NOT NULL PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      todos_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS intent_target_assets (
      project_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      intent_id TEXT NOT NULL,
      PRIMARY KEY (project_id, asset_id, intent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_intent_target_assets_lookup
      ON intent_target_assets(project_id, asset_id);

    INSERT OR IGNORE INTO intent_target_assets (project_id, asset_id, intent_id)
    SELECT i.project_id, t.value, i.id
      FROM intents i, json_each(CASE WHEN json_valid(i.target_asset_ids) THEN i.target_asset_ids ELSE '[]' END) t
     WHERE typeof(t.value) = 'text' AND t.value != '';

    DROP TRIGGER IF EXISTS trg_intent_target_assets_ai;
    CREATE TRIGGER trg_intent_target_assets_ai AFTER INSERT ON intents
    BEGIN
      INSERT OR IGNORE INTO intent_target_assets (project_id, asset_id, intent_id)
      SELECT NEW.project_id, t.value, NEW.id
        FROM json_each(CASE WHEN json_valid(NEW.target_asset_ids) THEN NEW.target_asset_ids ELSE '[]' END) t
       WHERE typeof(t.value) = 'text' AND t.value != '';
    END;

    DROP TRIGGER IF EXISTS trg_intent_target_assets_au;
    CREATE TRIGGER trg_intent_target_assets_au AFTER UPDATE OF target_asset_ids ON intents
    BEGIN
      DELETE FROM intent_target_assets WHERE project_id = OLD.project_id AND intent_id = OLD.id;
      INSERT OR IGNORE INTO intent_target_assets (project_id, asset_id, intent_id)
      SELECT NEW.project_id, t.value, NEW.id
        FROM json_each(CASE WHEN json_valid(NEW.target_asset_ids) THEN NEW.target_asset_ids ELSE '[]' END) t
       WHERE typeof(t.value) = 'text' AND t.value != '';
    END;

    DROP TRIGGER IF EXISTS trg_intent_target_assets_ad;
    CREATE TRIGGER trg_intent_target_assets_ad AFTER DELETE ON intents
    BEGIN
      DELETE FROM intent_target_assets WHERE project_id = OLD.project_id AND intent_id = OLD.id;
    END;
  `);

  if (!hasColumn(db, "projects", "execution_mode")) {
    db.exec(`ALTER TABLE projects ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'campaign'`);
  }
  if (!hasColumn(db, "projects", "auto_expand")) {
    db.exec(`ALTER TABLE projects ADD COLUMN auto_expand INTEGER NOT NULL DEFAULT 1`);
  }
}
