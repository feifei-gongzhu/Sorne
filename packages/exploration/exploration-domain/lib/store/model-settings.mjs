/**
 * 产品级模型设置：默认通道 + 四角色覆盖（用户自配 OpenAI 兼容 Provider）。
 *
 * 解析顺序：角色覆盖 → 默认通道。密钥只存引用；未配置时明确报错，不回落到任何内置模型。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);
const DEFAULT_SCOPE = "default";

/** 支持的 LLM 接口协议类型。 */
export const MODEL_API_TYPES = Object.freeze(["openai_chat", "openai_responses", "anthropic_messages"]);
export const DEFAULT_MODEL_API_TYPE = "openai_chat";

const API_TYPE_ALIASES = Object.freeze({
  openai_chat: "openai_chat",
  "openai-chat": "openai_chat",
  openai: "openai_chat",
  "openai-compatible": "openai_chat",
  chat_completions: "openai_chat",
  "chat-completions": "openai_chat",
  "chat/completions": "openai_chat",
  openai_responses: "openai_responses",
  "openai-responses": "openai_responses",
  responses: "openai_responses",
  anthropic_messages: "anthropic_messages",
  "anthropic-messages": "anthropic_messages",
  anthropic: "anthropic_messages",
  claude: "anthropic_messages",
  messages: "anthropic_messages",
});

/** 归一化接口协议类型；空值回落默认 openai_chat，非法值显式报错。 */
export function normalizeModelApiType(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MODEL_API_TYPE;
  if (typeof raw !== "string") {
    throw apiError("BAD_REQUEST", `非法接口协议类型：${String(raw)}`, { allowed: MODEL_API_TYPES });
  }
  const key = raw.trim().toLowerCase();
  if (key === "") return DEFAULT_MODEL_API_TYPE;
  const canonical = API_TYPE_ALIASES[key];
  if (!canonical) {
    throw apiError("BAD_REQUEST", `不支持的接口协议类型：${raw}`, { allowed: MODEL_API_TYPES });
  }
  return canonical;
}

function viewSetting(row) {
  return row
    ? {
        role: row.role,
        provider_label: row.provider_label ?? null,
        api_type: row.api_type || DEFAULT_MODEL_API_TYPE,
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
  apiType,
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
  const normalizedApiType = apiType !== undefined ? normalizeModelApiType(apiType) : null;
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const now = new Date().toISOString();
    const prev = db.prepare("SELECT * FROM model_settings WHERE role = ?").get(role);
    const revision = prev ? prev.revision + 1 : 1;
    const effectiveApiType = normalizedApiType ?? prev?.api_type ?? DEFAULT_MODEL_API_TYPE;
    db.prepare(
      `INSERT INTO model_settings (role, provider_label, api_type, base_url, model, api_key_ref, revision, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(role) DO UPDATE SET
         provider_label = excluded.provider_label,
         api_type = excluded.api_type,
         base_url = excluded.base_url,
         model = excluded.model,
         api_key_ref = excluded.api_key_ref,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(role, providerLabel, effectiveApiType, baseUrl, model, apiKeyRef ?? prev?.api_key_ref ?? null, revision, now, actor);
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
