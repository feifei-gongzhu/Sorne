/**
 * 0029 —— 资产合并标记（v1.5 资产图纠偏）。
 *
 * 语义重复的资产不删除、不改 ID（观察/关系/证据仍引用它们），只记录
 * `merged_into` 指向保留节点；读取视图隐藏被合并节点，关系用 equivalent_to 审计。
 * 历史数据不自动迁移，合并在用户明确操作时发生。
 */
export const version = 29;
export const description = "资产合并：assets.merged_into";

export function up(db) {
  db.exec(`
    ALTER TABLE assets ADD COLUMN merged_into TEXT;
    CREATE INDEX idx_assets_merged ON assets (project_id, merged_into);
  `);
}
