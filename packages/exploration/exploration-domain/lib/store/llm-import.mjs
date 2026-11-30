/**
 * T08 —— llm.json 导入器（设计报告 §14.5：现有 llm.json 不直接复制到源码或
 * 群消息。若提供导入器，只读取所需字段，写入原生安全存储后返回脱敏结果）。
 *
 * 解析格式与 Sorne lib/agents/model.mjs:241-245 完全同源——model.mjs 经
 * lib/store/llm-settings.mjs 的 readLlmSettings/resolveEffectiveConfig 解析
 * <dataDir>/llm.json（camelCase：provider/baseUrl/anthropicBaseUrl/model/apiKey
 * + 可选 per_role 角色覆盖；resolveEffectiveConfig 的 per_role 优先级即 model.mjs
 * 的角色覆盖语义）。本导入器复用已逐字节迁入的同一解析器，不重写解析。
 *
 * 密钥边界（本文件的核心契约）：
 *   - llm.json 的 apiKey 明文只流经注入的原生安全存储 sink（writeCredential，
 *     T08 适配器提供——原生 .credentials.yaml 等）；本包自身不持久化、不返回、
 *     不打日志输出任何密钥明文。
 *   - 落库内容：role_model_bindings（provider/model/options_json），options 只含
 *     baseUrl 等非密钥字段；绑定经 setRoleModelBinding 写入，revision 随之
 *     持久递增（configuration_revision），并因 revision 推进而解除旧凭据阻断。
 *   - 返回内容：credentialRef（sink 产出的引用句柄）+ 密钥指纹（SHA-256 前 12
 *     位，单向摘要非明文）+ 脱敏后的绑定与来源摘要；出口前做含密自检。
 */
import { createHash } from "node:crypto";

import { apiError } from "../errors.mjs";
import { readLlmSettings, resolveEffectiveConfig } from "./llm-settings.mjs";
import { setRoleModelBinding } from "./model-bindings.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);

function fingerprint(secret) {
  return createHash("sha256").update(String(secret), "utf8").digest("hex").slice(0, 12);
}

/** 递归确认值里不出现密钥明文（防御性自检；命中即抛错而不是带着明文出去）。 */
function assertNoSecret(value, secret, path = "$") {
  if (secret && typeof secret === "string" && secret.length >= 4) {
    if (typeof value === "string" && value.includes(secret)) {
      throw apiError("INTERNAL_ERROR", "导入结果含密钥明文，已拦截", { path });
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) assertNoSecret(v, secret, `${path}.${k}`);
    }
  }
  return value;
}

/**
 * 读 <dataDir>/llm.json → 项目四角色绑定 + 凭据引用（脱敏返回）。
 *
 * @param {object} pctx { dataDir, logger? }
 * @param {object} opts
 * @param {string} opts.projectId 角色绑定按 (project_id, role) 落库
 * @param {string} [opts.actor]
 * @param {({ apiKey: string }) => (string|Promise<string>)} [opts.writeCredential]
 *   注入的原生安全存储 sink：llm.json 的 apiKey 明文唯一去处；返回凭据引用句柄。
 *   llm.json 含 apiKey 而未注入 sink 时拒绝导入（不做任何落库）。
 */
export async function importLlmJson(pctx, { projectId, actor = "t08", writeCredential = null } = {}) {
  if (!pctx || !pctx.dataDir) throw apiError("BAD_REQUEST", "importLlmJson 需要 pctx.dataDir");
  if (!projectId) throw apiError("BAD_REQUEST", "importLlmJson 需要 projectId（角色绑定按 project+role 落库）");

  const { config } = readLlmSettings(pctx.dataDir);
  if (!config || !config.baseUrl || !config.model) {
    return { imported: false, reason: "no_usable_llm_json", project_id: projectId, bindings: [] };
  }
  if (config.apiKey && typeof writeCredential !== "function") {
    throw apiError("PRECONDITION_INVALID", "llm.json 含 apiKey 但未注入原生凭据存储 sink（writeCredential）；拒绝导入以避免密钥落库", {
      llm_file: "llm.json",
    });
  }

  // 凭据：明文只交给注入 sink；本函数只保留单向指纹与引用句柄。
  let credentialRef = null;
  let keyFingerprint = null;
  if (config.apiKey) {
    keyFingerprint = fingerprint(config.apiKey);
    const ref = await writeCredential({ apiKey: config.apiKey });
    if (!ref || typeof ref !== "string") {
      throw apiError("INTERNAL_ERROR", "凭据 sink 未返回引用句柄");
    }
    credentialRef = assertNoSecret(ref, config.apiKey, "credentialRef");
  }

  // 角色绑定：基础配置应用到四角色，per_role 覆盖对应角色（同 model.mjs 的
  // resolveEffectiveConfig 优先级）。
  const bindings = [];
  for (const role of ROLES) {
    const effective = resolveEffectiveConfig(config, role);
    const options = {};
    if (effective.baseUrl) options.baseUrl = effective.baseUrl;
    if (effective.anthropicBaseUrl) options.anthropicBaseUrl = effective.anthropicBaseUrl;
    const { binding } = await setRoleModelBinding(pctx, {
      projectId,
      role,
      provider: effective.provider || "openai-compatible",
      model: effective.model,
      options,
      actor,
    });
    bindings.push(binding);
  }

  const result = {
    imported: true,
    project_id: projectId,
    credential_ref: credentialRef,
    api_key_fingerprint: keyFingerprint,
    bindings,
    redacted_source: {
      provider: config.provider || null,
      base_url: config.baseUrl,
      model: config.model,
      per_role_roles: config.per_role ? Object.keys(config.per_role) : [],
      has_api_key: Boolean(config.apiKey),
    },
  };
  return assertNoSecret(result, config.apiKey, "$");
}
