/**
 * 0030 —— 去重索引排除已合并资产。
 *
 * 合并只写 merged_into，不删除旧行；旧行仍占用 0012 的唯一索引，导致把子节点
 * 迁到目标父节点时与“已合并的同名行”冲突。改为部分唯一索引：只约束未合并
 * 资产，已合并行保留作审计但不参与身份冲突。
 */
export const version = 30;
export const description = "资产同父去重索引排除 merged_into";

export function up(db) {
  db.exec(`
    DROP INDEX IF EXISTS idx_assets_parent_dedup;
    CREATE UNIQUE INDEX idx_assets_parent_dedup
      ON assets (project_id, COALESCE(parent_asset_id, ''), asset_type,
                 canonicalization_version, canonical_key)
      WHERE merged_into IS NULL;
  `);
}
