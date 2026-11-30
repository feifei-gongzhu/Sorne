/**
 * 角色目录（T07 主段）—— 四个 AI 角色的工具目录数据、已接线条目与角色 origin。
 *
 * 目录数据来源（Sorne 角色文件的 tools 数组，工具名逐字）：
 *   - planner    lib/agents/planner.mjs（15 项）
 *   - orchestrator lib/agents/orchestrator.mjs（18 项）
 *   - worker     lib/agents/worker.mjs（20 项）
 *   - verifier   lib/agents/verifier.mjs（12 项）
 * 角色名与 exploration-domain lib/store/sessions.mjs ROLES 一致
 * （planner/orchestrator/worker/verifier/runtime/projection/user）。
 *
 * 已接线条目（WIRED_ENTRIES）在 lib/roles/entries.mjs（T07 扩充为 29 条，
 * WIRED_ENTRIES.length 实测 29）；
 * 本文件保留目录聚合、未接线清单与角色 origin 常量。
 */

export { WIRED_ENTRIES } from "./roles/entries.mjs";

/** 角色 → 工具名目录（数据；逐字来自 Sorne 角色文件 grep 'name: "'）。 */
export const ROLE_TOOLS = Object.freeze({
  planner: Object.freeze([
    "read_changes", "read_record", "submit_plan", "get_branch_summary",
    "list_pending_refreshes", "begin_summary_refresh", "publish_summary_refresh",
    "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read", "list_credentials",
  ]),
  main: Object.freeze([
    "read_record", "add_hint", "add_intent", "set_goals", "set_constraints", "read_steering",
    "read_asset_tree", "read_search", "read_children",
    "submit_decision", "shelve_branch", "resume_branch", "list_shelved",
    "check_wake_conditions", "save_checkpoint", "recover_context", "read_changes", "read_blob",
    "list_credentials",
  ]),
  goals: Object.freeze([
    "read_asset_tree", "set_goals", "set_constraints", "read_steering", "read_record", "read_search",
  ]),
  worker: Object.freeze([
    "read_record", "register_tool_call", "http_request", "http_batch_probe", "store_evidence",
    "complete_tool_call", "resolve_tool_call", "submit_findings",
    "propose_endpoint_template", "report_progress", "save_extraction_batch",
    "extract_from_evidence", "save_check_record", "read_open", "read_children",
    "read_search", "read_follow", "read_parent", "read_evidence_slice",
    "bookmark_save", "bookmark_read",
    "save_credential", "list_credentials", "mark_credential_status",
  ]),
  reporter: Object.freeze([
    "read_record", "read_children", "read_search", "read_asset_tree", "submit_report",
  ]),
  verifier: Object.freeze([
    "read_record", "read_children", "read_search", "read_evidence_slice", "read_blob",
    "http_request", "http_batch_probe", "list_credentials", "mark_credential_status", "submit_verification_result",
  ]),
});

/** 未接线（采集执行层/网关承担）的工具名；语义出处见 notes。 */
export const DEFERRED_TOOLS = Object.freeze([
  // 网关承担：登记与落定由全局 pre-execute/result 网关统一执行（lib/gateway.mjs），
  // 不再是模型可见工具（§10.2 一调用一 TC 编号）。
  "register_tool_call", "complete_tool_call", "resolve_tool_call",
  // 采集执行层：http_request 已接入受限采集（roles/entries.mjs）；其余待接入。
  "store_evidence", "extract_from_evidence",
]);

/**
 * 角色运行标识（业务记录侧；T09 验收实测修正）。
 *
 * 注意：dsh 会话头 origin 仅接受 'subagent'/undefined（core/session/src/index.ts:126-127
 * `session header origin must be "subagent"`）——契约第二章 5 的「角色会话用自定义
 * origin 值」在 session 层不可行。角色会话 = 不带 origin 的顶层会话，角色身份由
 * 会话头 agentPreset（exploration-* 预设 id）承载；本组常量用作业务记录侧的运行
 * 标识（attempts/submissions 的 created_by、业务事件 producer 等场景的角色 tag），
 * 并作为「不写 origin:'subagent'」的显式声明（session-controller/src/agent.ts:305-311
 * 对 subagent 归属会话拒绝 API 复用/恢复——角色会话天然避开）。
 */
export const ROLE_ORIGINS = Object.freeze({
  planner: "exploration-planner",
  main: "exploration-main",
  goals: "exploration-goals",
  worker: "exploration-worker",
  reporter: "exploration-reporter",
  verifier: "exploration-verifier",
});

/** 角色名清单。 */
export const ROLE_NAMES = Object.freeze(Object.keys(ROLE_TOOLS));

/** 目录中尚未接线、随采集执行层接入的工具名（全集 − 已接线 − 网关承担）。 */
export function unwiredToolNames(role) {
  const wired = new Set(WIRED_ENTRIES.map((entry) => entry.name));
  const deferred = new Set(DEFERRED_TOOLS);
  return (ROLE_TOOLS[role] ?? []).filter((name) => !wired.has(name) && !deferred.has(name));
}

/** 按角色过滤已接线条目（角色插件构造挂载清单的输入）。 */
export function wiredEntriesFor(role) {
  return WIRED_ENTRIES.filter((entry) => entry.roles.includes(role));
}
