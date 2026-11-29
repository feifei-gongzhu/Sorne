/**
 * 产品级模型设置：默认通道 + 四角色覆盖（用户自配 OpenAI 兼容 Provider）。
 *
 * 解析顺序：角色覆盖 → 默认通道。密钥只存引用；未配置时明确报错，不回落到任何内置模型。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);
const DEFAULT_SCOPE = "default";

function viewSetting(row) {
  return row
    ? {
        role: row.role,
        provider_label: row.provider_label ?? null,
        base_url: row.base_url,
        model: row.model,
        api_key_ref: row.api_key_ref ?? null,
        has_api_key: typeof row.api_key_ref === "string" && row.api_key_ref !== "",
        revision: row.revision,
        updated_at: row.updated_at,
      }
    : null;
}

export async function listModelSettings(pctx) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const rows = db.prepare("SELECT * FROM model_settings ORDER BY role").all();
    const byRole = {};
    for (const row of rows) byRole[row.role] = viewSetting(row);
    return {
      default: byRole[DEFAULT_SCOPE] ?? null,
      roles: Object.fromEntries(ROLES.map((role) => [role, byRole[role] ?? null])),
    };
  });
}

/** 写入一条设置（默认通道或角色覆盖）；revision 递增。 */
export async function saveModelSetting(pctx, {
  role = DEFAULT_SCOPE,
  providerLabel = null,
  baseUrl,
  model,
  apiKeyRef = null,
  actor = "user",
} = {}) {
  if (role !== DEFAULT_SCOPE && !ROLES.includes(role)) {
    throw apiError("BAD_REQUEST", `非法角色：${role}`, { allowed: [DEFAULT_SCOPE, ...ROLES] });
  }
  if (!baseUrl || typeof baseUrl !== "string") throw apiError("BAD_REQUEST", "缺少 Base URL");
  if (!model || typeof model !== "string") throw apiError("BAD_REQUEST", "缺少模型名称");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const now = new Date().toISOString();
    const prev = db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role);
    const revision = prev ? prev.revision + 1 : 1;
    db.prepare(
      `INSERT INTO model_settings (role, provider_label, base_url, model, api_key_ref, revision, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(role) DO UPDATE SET
         provider_label = excluded.provider_label,
         base_url = excluded.base_url,
         model = excluded.model,
         api_key_ref = excluded.api_key_ref,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(role, providerLabel, baseUrl, model, apiKeyRef ?? prev?.api_key_ref ?? null, revision, now, actor);
    return viewSetting(db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role));
  });
}

/** 清除某角色的密钥引用（凭据值由调用方 unset；这里只断引用）。 */
export async function clearModelApiKey(pctx, { role = DEFAULT_SCOPE, actor = "user" } = {}) {
  if (role !== DEFAULT_SCOPE && !ROLES.includes(role)) {
    throw apiError("BAD_REQUEST", `非法角色：${role}`, { allowed: [DEFAULT_SCOPE, ...ROLES] });
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const prev = db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role);
    if (!prev) throw apiError("NOT_FOUND", `角色 ${role} 尚未保存模型设置`);
    db.prepare(
      `UPDATE model_settings SET api_key_ref = NULL, revision = revision + 1,
         updated_at = ?, updated_by = ? WHERE role = ?`,
    ).run(new Date().toISOString(), actor, role);
    return {
      setting: viewSetting(db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role)),
      previous_api_key_ref: prev.api_key_ref ?? null,
    };
  });
}

/** 解析某个角色的有效通道：角色覆盖 → 默认通道。 */
export async function resolveModelSetting(pctx, { role } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const own = db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role);
    if (own) return { scope: role, setting: viewSetting(own) };
    const fallback = db.prepare("SELECT * FROM model_settings WHERE role = ?").get(DEFAULT_SCOPE);
    return fallback ? { scope: DEFAULT_SCOPE, setting: viewSetting(fallback) } : null;
  });
}
