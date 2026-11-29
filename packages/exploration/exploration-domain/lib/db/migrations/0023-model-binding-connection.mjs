/**
 * 0023 —— 角色模型绑定的连接信息（用户自配 Provider / Base URL / 凭据引用）。
 *
 * 产品只使用用户自行配置的 OpenAI 兼容端点：Provider 标签、Base URL、模型名与
 * **凭据引用**（密钥本体存 dsh credentials，不落业务库，迁移/备份不会带走明文）。
 */
export const version = 23;
export const description = "角色模型绑定补充 base_url / provider_label / api_key_ref";

export function up(db) {
  db.exec(`
    ALTER TABLE role_model_bindings ADD COLUMN base_url TEXT;
    ALTER TABLE role_model_bindings ADD COLUMN provider_label TEXT;
    ALTER TABLE role_model_bindings ADD COLUMN api_key_ref TEXT;
  `);
}
