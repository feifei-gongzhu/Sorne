/**
 * T17 —— 失败域分类（设计报告 §12.3；T17）。
 *
 * 目的：把「模型服务不可用」与「探索方向失败」分开。现行实现把 provider_error 归为
 * reassign，绕开了方向预算的真实含义（报告 §4.3 缺口）；本模块给出确定性分类，
 * 只有 executor / target 计入方向执行预算。
 *
 * 分类表（§12.3）：
 *   provider —— 429 / 5xx / 模型网络超时 / 凭据或配置错误（不计入方向预算；
 *               配置级退避与探测，凭据错误需要用户处理）
 *   executor —— Worker 进程崩溃、租约丢失、被宿主取消（计入，按策略重派）
 *   target   —— 目标不可达、工具明确失败（计入，有界重试或条件搁置）
 *   control  —— 用户暂停/停止/换执行者（不计入）
 *   domain   —— 前提失效、方向被否定（不以机械次数推断，搁置/修正/重规划）
 *
 * 未识别错误落到 executor（本地执行失败）并带 unclassified 标记，避免把未知错误
 * 当成"模型抖动"无限重试。
 */
import { apiError } from "../errors.mjs";

export const FAILURE_DOMAINS = Object.freeze([
  "provider", "executor", "target", "control", "domain",
]);

/** 计入方向执行预算的失败域（§12.3 第三列）。 */
export const BUDGET_DOMAINS = Object.freeze(new Set(["executor", "target"]));

const PROVIDER_CODES = new Set([
  "rate_limit", "rate_limited", "429", "overloaded", "server_error", "5xx",
  "network_timeout", "provider_error", "timeout", "upstream_error",
  "auth_error", "invalid_credential", "config_error", "authentication_failed",
]);
const AUTH_CODES = new Set(["auth_error", "invalid_credential", "config_error", "authentication_failed"]);
const CONTROL_CODES = new Set(["user_cancel", "cancelled_by_user", "stopped", "reassign", "control"]);
const DOMAIN_CODES = new Set([
  "premise_invalid", "precondition_invalid", "direction_refuted", "unreachable_goal", "dead_end",
]);
const EXECUTOR_CODES = new Set([
  "lease_expired", "stale_state", "session_already_owned", "executor_crash", "process_crash",
  "interrupted", "fencing_mismatch", "stage_failed",
]);
const TARGET_CODES = new Set([
  "tool_failed", "target_unreachable", "upstream_target_error", "http_error", "connection_refused",
]);

function normalize(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * 确定性分类。
 * @param {{ code?: string, kind?: string, status?: number, message?: string }} input
 * @returns {{ domain: string, countsTowardBudget: boolean, needsUser: boolean, unclassified: boolean }}
 */
export function classifyFailure(input = {}) {
  const code = normalize(input.code ?? input.kind);
  const status = Number(input.status);
  const message = normalize(input.message);

  if (AUTH_CODES.has(code)) {
    return { domain: "provider", countsTowardBudget: false, needsUser: true, unclassified: false };
  }
  if (PROVIDER_CODES.has(code) || (Number.isFinite(status) && (status === 429 || status >= 500))) {
    return { domain: "provider", countsTowardBudget: false, needsUser: false, unclassified: false };
  }
  if (CONTROL_CODES.has(code)) {
    return { domain: "control", countsTowardBudget: false, needsUser: false, unclassified: false };
  }
  if (DOMAIN_CODES.has(code)) {
    return { domain: "domain", countsTowardBudget: false, needsUser: false, unclassified: false };
  }
  if (EXECUTOR_CODES.has(code)) {
    return { domain: "executor", countsTowardBudget: true, needsUser: false, unclassified: false };
  }
  if (TARGET_CODES.has(code) || Number.isFinite(status)) {
    return { domain: "target", countsTowardBudget: true, needsUser: false, unclassified: false };
  }
  if (/rate limit|quota|overloaded/i.test(message)) {
    return { domain: "provider", countsTowardBudget: false, needsUser: false, unclassified: false };
  }
  return { domain: "executor", countsTowardBudget: true, needsUser: false, unclassified: true };
}

/** 该失败是否计入方向执行预算。 */
export function countsTowardDirectionBudget(domain) {
  return BUDGET_DOMAINS.has(String(domain));
}

/** 失败域的可读说明（主群系统卡与诊断使用）。 */
export function describeFailureDomain(domain) {
  switch (domain) {
    case "provider": return "模型服务不可用（配置级退避与探测，不消耗探索方向预算）";
    case "executor": return "执行器故障（进程/租约），按策略重派并计入方向预算";
    case "target": return "目标或工具明确失败，有界重试后按条件搁置";
    case "control": return "用户或控制命令导致的中止（不计入预算，由明确恢复命令重建）";
    case "domain": return "方向/前提判定（不以机械次数推断，需搁置、修正或重规划）";
    default: return "未识别失败域";
  }
}

/** 校验失败域取值（写库前的门）。 */
export function requireFailureDomain(domain) {
  if (!FAILURE_DOMAINS.includes(domain)) {
    throw apiError("BAD_REQUEST", `非法失败域：${domain}`, { allowed: [...FAILURE_DOMAINS] });
  }
  return domain;
}
