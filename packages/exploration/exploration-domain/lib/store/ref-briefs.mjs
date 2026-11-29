/**
 * 引用摘要解析 —— 把「编号」变成「一行可读摘要 + 指针」。
 *
 * 为什么需要它：planner 提交计划时在每条意图上声明了 `target_asset_ids`（打哪些资产）
 * 与 `basis_refs`（依据哪些记录），这就是「这条意图需要哪些信息」的**显式答案**。
 * 但此前装配层从不读这两个字段——精确指针由 planner 生产、由数据库保存，却从不到达
 * 执行者，worker 只能拿 `root:exploration` 这种泛指针自己摸索。
 *
 * 本模块只做只读解析：给定编号列表 → 每条的 kind / 标题 / 状态。正文不展开
 * （正文仍按编号 read_record / read_evidence_slice 取，符合「摘要 + 指针」纪律）。
 *
 * 标题列按「最能说明这是什么」的优先级挑选：canonical_key（资产）> question（意图）
 * > statement（观察/事实/假设）> category（漏洞）> actual_outcome（汇报）> id。
 */
import { locateRecord } from "./records-read.mjs";

/** materializeRefs 每条摘要的字符上限（保证一份锚点清单不会自己撑爆上下文）。 */
const REF_TITLE_CHARS = 120;

/** 每类记录挑哪个字段当「一行摘要」。缺省退回 id。 */
const TITLE_FIELDS = Object.freeze({
  assets: ["canonical_key", "original_input"],
  intents: ["question"],
  observations: ["statement"],
  hypotheses: ["statement"],
  facts: ["statement"],
  vulnerabilities: ["category", "impact"],
  worker_reports: ["actual_outcome", "task_question"],
  captures: ["request_url_exact"],
  resources: ["url", "canonical_key"],
  check_records: ["check_method", "note"],
  blobs: ["sha256"],
  endpoint_templates: ["template", "canonical_key"],
});

function truncate(text, max = REF_TITLE_CHARS) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : value.slice(0, max) + "…";
}

function titleOf(table, row, titleChars = REF_TITLE_CHARS) {
  const fields = TITLE_FIELDS[table] ?? [];
  for (const field of fields) {
    const value = row?.[field];
    if (typeof value === "string" && value.trim() !== "") return truncate(value, titleChars);
  }
  return truncate(row?.id ?? "", titleChars);
}

/**
 * 批量把编号解析成摘要条目（保持入参顺序，无法定位的计入 missing 而不是静默丢弃）。
 *
 * @param {object} db - 域层数据库句柄。
 * @param {{ projectId: string, refs: string[], limit?: number, titleChars?: number }} input
 * @returns {{ items: Array<{id: string, kind: string, title: string, status: string|null}>,
 *             missing: string[], omitted: number }}
 *   - omitted：超过 limit 未展开的条数（调用方应在文本里写明「等 N 条」）。
 */
export function briefRefs(db, { projectId, refs, limit = 10, titleChars = REF_TITLE_CHARS } = {}) {
  const list = (Array.isArray(refs) ? refs : [])
    .filter((ref) => typeof ref === "string" && ref.trim() !== "")
    .map((ref) => ref.trim());
  const unique = [...new Set(list)];
  const cap = Math.max(1, Number(limit) || 10);
  const items = [];
  const missing = [];
  for (const ref of unique.slice(0, cap)) {
    const located = locateRecord(db, projectId, ref);
    if (!located) { missing.push(ref); continue; }
    const row = db.prepare(`SELECT * FROM ${located.table} WHERE id = ? AND project_id = ?`)
      .get(ref, projectId);
    if (!row) { missing.push(ref); continue; }
    items.push({
      id: ref,
      kind: located.table,
      title: titleOf(located.table, { ...row, id: ref }, titleChars),
      status: row.status ?? row.state ?? null,
    });
  }
  // 超出上限的也点名，让模型知道「还有哪些没列出来」。
  const omitted = Math.max(0, unique.length - Math.min(unique.length, cap));
  return { items, missing, omitted };
}

/**
 * 批量解析资产编号（意图的 target_asset_ids）。
 * @returns {{ items: Array<{id, asset_type, title}>, missing: string[], omitted: number }}
 */
export function briefAssets(db, { projectId, ids, limit = 8 } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [])
    .filter((id) => typeof id === "string" && id.trim() !== "")
    .map((id) => id.trim()))];
  const cap = Math.max(1, Number(limit) || 8);
  const items = [];
  const missing = [];
  for (const id of list.slice(0, cap)) {
    const row = db.prepare(
      "SELECT id, asset_type, canonical_key, original_input FROM assets WHERE project_id = ? AND id = ?",
    ).get(projectId, id);
    if (!row) { missing.push(id); continue; }
    items.push({
      id: row.id,
      asset_type: row.asset_type,
      title: truncate(row.canonical_key || row.original_input || row.id),
    });
  }
  return { items, missing, omitted: Math.max(0, list.length - Math.min(list.length, cap)) };
}

/**
 * 渲染「本意图锚点」文本块（system prompt 用）。
 *
 * 与 ARTEX agent/worker.go:400-417 同位置：那里把 `intent.asset_ids` 对应的资产实体
 * 直接拼进 worker 的 sysBody；这里把资产与依据记录渲染成一行一条的清单，
 * 正文仍按编号取（不复制全文）。
 *
 * @returns {string} 空锚点时返回空串（不产生空段落）。
 */
export function renderAnchorsBlock(db, { projectId, targetAssetIds, basisRefs } = {}) {
  const assets = briefAssets(db, { projectId, ids: targetAssetIds });
  const refs = briefRefs(db, { projectId, refs: basisRefs });
  if (assets.items.length === 0 && refs.items.length === 0) return "";
  const lines = ["", "", "【本意图锚点（规划者声明的目标与依据，优先看这些）】"];
  if (assets.items.length > 0) {
    lines.push("目标资产：");
    for (const asset of assets.items) {
      lines.push(`  - ${asset.id}（${asset.asset_type}）${asset.title}`);
    }
    if (assets.omitted > 0) lines.push(`  - …另有 ${assets.omitted} 个目标资产未列出`);
  }
  if (refs.items.length > 0) {
    lines.push("依据记录（正文按编号 read_record 取，此处只给摘要）：");
    for (const ref of refs.items) {
      lines.push(`  - ${ref.id}（${ref.kind}${ref.status ? ` · ${ref.status}` : ""}）${ref.title}`);
    }
    if (refs.omitted > 0) lines.push(`  - …另有 ${refs.omitted} 条依据未列出（read_search 按关键词回查）`);
  }
  if (assets.missing.length > 0 || refs.missing.length > 0) {
    lines.push(`  - 注：${assets.missing.length + refs.missing.length} 个编号无法定位（已删除或跨项目）`);
  }
  return lines.join("\n");
}

/**
 * 渲染「操作约束 + 人类提示」文本块（system prompt 用）。
 *
 * 为什么必须进 system：`project_constraints` 是人明确设下的**安全红线**
 * （真实样例：「禁止对 oa.jou.edu.cn 之外的主机/域名/IP 发起任何探测或攻击」），
 * `project_hints` 是人给的临时方向。此前两者都只存在库里：
 *   - 信封不含 constraints/hints；
 *   - system prompt 也不含；
 *   - goals 的提示词却写着「约束会在下一轮规划时注入提示词」——没有任何代码兑现。
 * 结果：模型必须自己想到调 read_steering 才看得到红线，而 worker 提示词从未要求它先调。
 *
 * ARTEX 对照：agent/worker.go:398 与 planner.go:395 都每轮 `constraintBlock(ts)`
 * 拼进 system。这里同构。
 *
 * 渲染顺序：deny 在前（红线优先），再 allow，最后 hints（最近在前）。
 * @returns {string} 都没有时返回空串。
 */
export function renderPolicyBlock(db, { projectId, hintLimit = 8, constraintLimit = 20 } = {}) {
  let constraints = [];
  let hints = [];
  try {
    constraints = db.prepare(
      `SELECT id, constraint_type AS type, statement FROM project_constraints
        WHERE project_id = ? AND active = 1 ORDER BY created_seq DESC LIMIT ?`,
    ).all(projectId, Math.max(1, constraintLimit));
  } catch { constraints = []; }
  try {
    hints = db.prepare(
      `SELECT id, content FROM project_hints
        WHERE project_id = ? AND active = 1 ORDER BY created_seq DESC LIMIT ?`,
    ).all(projectId, Math.max(1, hintLimit));
  } catch { hints = []; }
  if (constraints.length === 0 && hints.length === 0) return "";

  const lines = ["", "", "【操作约束与人类提示（约束是最高优先级红线；违反即停，不得以效率为由跳过）】"];
  const deny = constraints.filter((row) => row.type === "deny");
  const allow = constraints.filter((row) => row.type !== "deny");
  if (deny.length > 0) {
    lines.push("禁止（deny）：");
    for (const row of deny) lines.push(`  - [${row.id}] ${truncate(row.statement, 200)}`);
  }
  if (allow.length > 0) {
    lines.push("允许 / 限定（allow）：");
    for (const row of allow) lines.push(`  - [${row.id}] ${truncate(row.statement, 200)}`);
  }
  if (hints.length === 0) return lines.join("\n");
  lines.push("人类提示（最近在前，用于调整方向；不覆盖上面的约束）：");
  for (const row of hints) lines.push(`  - ${truncate(row.content, 200)}`);
  return lines.join("\n");
}

/**
 * 列出「从未被任何意图锚定」的资产（planner 判断还差什么的主依据）。
 *
 * 为什么 planner 需要它：意图的 `target_asset_ids` 是覆盖度的唯一显式依据。
 * 真实数据（PRJ-0011）：54 个有效资产里 **41 个从未被任何意图锚定**——但此前
 * planner 完全看不到这件事，只能凭 PTT 里的意图文本猜哪些面还没碰。
 *
 * @returns {{ items: Array<{id, asset_type, title}>, total: number, omitted: number }}
 */
export function listUnanchoredAssets(db, { projectId, limit = 12 } = {}) {
  const cap = Math.max(1, Number(limit) || 12);
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT a.id, a.asset_type, a.canonical_key, a.original_input
         FROM assets a
        WHERE a.project_id = ? AND a.merged_into IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM intents i, json_each(i.target_asset_ids) t
             WHERE i.project_id = a.project_id AND t.value = a.id)
        ORDER BY a.created_seq`,
    ).all(projectId);
  } catch {
    return { items: [], total: 0, omitted: 0 };
  }
  return {
    items: rows.slice(0, cap).map((row) => ({
      id: row.id,
      asset_type: row.asset_type,
      title: truncate(row.canonical_key || row.original_input || row.id),
    })),
    total: rows.length,
    omitted: Math.max(0, rows.length - cap),
  };
}
