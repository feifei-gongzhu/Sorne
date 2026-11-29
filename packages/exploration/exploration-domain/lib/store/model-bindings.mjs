/**
 * T08 —— 角色模型绑定与持久 configuration_revision（设计报告 §12.4 §14.5）。
 *
 * 契约依据（二.7）：dsh settings revision 是内存计数、重启归零、仅覆盖
 * settings 命名空间（packages/settings/settings/src/index.ts:225,313-318），
 * 报告 14.5 的 configuration_revision 须业务自建持久版本——本表 role_model_bindings
 * 的 revision 列即为该持久版本，随行持久化、重启不丢。
 *
 * 语义：
 *   - get/set 按 (project_id, role) 唯一；set 为 upsert，revision 单调递增
 *     （首版 1，其后逐次 +1）。
 *   - providerKey 采用「配置身份 + 版本引用」（§12.4：避免以可读名称识别配置）：
 *     `<projectId>/<role>/<provider>@rev<revision>`。配置更新推进 revision 后，
 *     新 providerKey 是全新健康行——旧凭据错误造成的阻断不会继承到新配置
 *     （§14.5：解除旧凭据错误所造成的阻断），旧行作为历史观测保留
 *     （§12.4：旧配置的成功/失败仍作历史观测，不能覆盖新配置健康）。
 *   - options_json 只承载非密钥配置（baseUrl 等）；密钥经原生凭据设施管理
 *     （llm-import.mjs 的注入 sink），任何落库路径不得含密钥明文。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";
import { DEFAULT_MODEL_API_TYPE, normalizeModelApiType } from "./model-settings.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);

/** 配置身份 + 版本引用（§12.4 Provider key 约定在本包的落地形态）。 */
export function providerKeyFor({ projectId, role, provider, revision }) {
  return `${projectId}/${role}/${provider}@rev${revision}`;
}

function viewBinding(row) {
  return row
    ? {
        project_id: row.project_id,
        role: row.role,
        provider: row.provider,
        api_type: row.api_type || DEFAULT_MODEL_API_TYPE,
        model: row.model,
        base_url: row.base_url ?? null,
        provider_label: row.provider_label ?? null,
        api_key_ref: row.api_key_ref ?? null,
        options: JSON.parse(row.options_json || "{}"),
        revision: row.revision,
        created_at: row.created_at,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
        provider_key: providerKeyFor({
          projectId: row.project_id,
          role: row.role,
          provider: row.provider,
          revision: row.revision,
        }),
      }
    : null;
}

export async function getRoleModelBinding(pctx, { projectId, role } = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db
      .prepare("SELECT * FROM role_model_bindings WHERE project_id = ? AND role = ?")
      .get(projectId, role);
    return { binding: viewBinding(row) };
  });
}

export async function listRoleModelBindings(pctx, { projectId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const rows = db
      .prepare("SELECT * FROM role_model_bindings WHERE project_id = ? ORDER BY role")
      .all(projectId);
    return { bindings: rows.map(viewBinding) };
  });
}

/**
 * upsert 角色模型绑定：revision 持久递增；返回新旧 providerKey 供调用方
 * 做 provider_health 收口（新 key 无继承阻断 = §14.5 的「解除旧凭据阻断」）。
 */
export async function setRoleModelBinding(pctx, {
  projectId,
  role,
  provider,
  apiType,
  model,
  baseUrl = null,
  providerLabel = null,
  apiKeyRef = null,
  options = {},
  actor = "t08",
} = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  if (!provider || typeof provider !== "string") throw apiError("BAD_REQUEST", "setRoleModelBinding 需要 provider");
  if (!model || typeof model !== "string") throw apiError("BAD_REQUEST", "setRoleModelBinding 需要 model");
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw apiError("BAD_REQUEST", "options 必须是对象");
  }
  const normalizedApiType = apiType !== undefined ? normalizeModelApiType(apiType) : null;
  const optionsJson = JSON.stringify(options);
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("INVALID_REFERENCE", `项目不存在：${projectId}`, { project_id: projectId });
    const now = new Date().toISOString();
    const prev = db
      .prepare("SELECT * FROM role_model_bindings WHERE project_id = ? AND role = ?")
      .get(projectId, role);
    const revision = prev ? prev.revision + 1 : 1;
    const effectiveApiType = normalizedApiType ?? prev?.api_type ?? DEFAULT_MODEL_API_TYPE;
    db.prepare(
      `INSERT INTO role_model_bindings (project_id, role, provider, api_type, model, base_url, provider_label,
         api_key_ref, options_json, revision, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, role) DO UPDATE SET
         provider = excluded.provider,
         api_type = excluded.api_type,
         model = excluded.model,
         base_url = excluded.base_url,
         provider_label = excluded.provider_label,
         api_key_ref = excluded.api_key_ref,
         options_json = excluded.options_json,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(projectId, role, provider, effectiveApiType, model, baseUrl, providerLabel, apiKeyRef, optionsJson, revision, now, now, actor);
    const row = db
      .prepare("SELECT * FROM role_model_bindings WHERE project_id = ? AND role = ?")
      .get(projectId, role);
    return {
      binding: viewBinding(row),
      previous_revision: prev ? prev.revision : null,
      previous_provider_key: prev
        ? providerKeyFor({ projectId, role, provider: prev.provider, revision: prev.revision })
        : null,
      // 新 revision 的新 providerKey 不继承任何阻断（§14.5 解除旧凭据阻断的机制）。
      unblocked: true,
    };
  });
}
