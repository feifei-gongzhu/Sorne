/**
 * A1 —— 统一记录服务（Record Service）。
 *
 * 规范落点：§3(Record Service 职责) §5.1(受控串行短事务) §6.1(编号与通用字段)
 * §6.2/§6.3(基础表与约束的使用方) §11.1(统一提交信封) §11.3(追加与修改分流)
 * §13(数据库侧：业务记录与 Outbox 同事务) §16.4(项目生命周期) §17(范围版本表)
 * §20.1(机器可区分错误) §14.1(commit_seq / event_index / Outbox 事件)。
 *
 * 对外导出（后续阶段模块只允许 import 调用，不得改本文件）：
 *   - getStore(pctx)/closeStore(pctx)：受控数据库句柄（runSerial 串行短事务，§5.1）；
 *   - submit(pctx, {session, envelope})：幂等统一提交（§11.1/§11.3）；
 *   - createProject / updateProjectLifecycle / createScopeRevision /
 *     listProjects / getProjectDetail / getProjectScope：项目面（§16.4/§17）；
 *   - registerSubmissionOps(owner, ops)：提交操作注册表。后续模块（C1/D1/E1…）
 *     在自己的文件内向信封注册新操作，无需修改本文件；每个操作声明
 *     { name, kind: "append"|"modify", roles: [...], handler }，角色越权由引擎拒绝。
 *
 * 程序只做规范交给程序的校验与保障（权限、必要前提、幂等、可靠投递、原子性）；
 * 探索策略与语义判断留给 AI 角色（§3.2）。
 */
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { openDatabase } from "../db.mjs";
import { apiError } from "../errors.mjs";
import { isValidAssetParentType, normalizeAssetKey, splitProductVersion } from "./asset-identity.mjs";
import { revokeSessionsForProject } from "./sessions.mjs";
import { insertRequirementVersion } from "./requirements.mjs";
import { extractScopeTargets } from "./scope.mjs";

/* ── 常量 ─────────────────────────────────────────────────────────── */

/** 事件信封 schema 版本（§14.1 Event.schema_version；随 payload 结构演进递增）。 */
export const EVENT_SCHEMA_VERSION = 1;

/** §9.1 九类关系 + §7.3 duplicate_of/equivalent_to（与冻结 DDL CHECK 一致）。 */
export const RELATION_TYPES = Object.freeze([
  "discovered_from",
  "derived_from",
  "requires",
  "supports",
  "contradicts",
  "targets",
  "produced_by",
  "verifies",
  "supersedes",
  "retracts",
  "related_to",
  "duplicate_of",
  "equivalent_to",
]);

/** 拥有 evidence_revision 的判断类对象（§6.1 结论类对象；evidence_revision 的归属）。 */
const JUDGEMENT_TABLES = new Set(["hypotheses", "facts", "vulnerabilities"]);

/** 编号前缀 → 物理表（存在性校验与多态引用解析；§6.1 程序分配稳定 ID）。 */
const PREFIX_TABLES = Object.freeze({
  A: "assets",
  B: "blobs",
  CAP: "captures",
  EM: "evidence_memberships",
  F: "facts",
  G: "goals",
  H: "hypotheses",
  I: "intents",
  O: "observations",
  PRJ: "projects",
  R: "relations",
  SR: "scope_revisions",
  T: "endpoint_templates",
  V: "vulnerabilities",
});

/** 前缀无法识别时的兜底扫描表（覆盖后续模块可能引入的编号格式）。 */
const FALLBACK_TABLES = Object.freeze([
  "assets",
  "observations",
  "hypotheses",
  "facts",
  "vulnerabilities",
  "relations",
  "goals",
  "intents",
  "captures",
  "blobs",
]);

/** §16.4 项目生命周期迁移表：局部目标可达成，长期目标继续存在；停止不结束项目。 */
const LIFECYCLE_TRANSITIONS = Object.freeze({
  pause: { to: "paused", from: ["active", "waiting_for_change"] },
  wait: { to: "waiting_for_change", from: ["active"] },
  resume: { to: "active", from: ["paused", "waiting_for_change", "stopped"] },
  stop: { to: "stopped", from: ["active", "waiting_for_change", "paused"] },
});

/* ── 受控句柄（§5.1：所有变更经本服务进入串行短事务） ──────────────── */

const storeCache = new Map(); // 绝对库文件路径 → openDatabase promise

function storeFile(pctx) {
  return resolve(join(pctx.dataDir, "state", "sorne.sqlite"));
}

/** 打开（或复用）数据根下的受控句柄；进程内同文件单一串行写队列。 */
export function getStore(pctx) {
  const file = storeFile(pctx);
  if (!storeCache.has(file)) {
    storeCache.set(file, openDatabase({ file }));
  }
  return storeCache.get(file);
}

/** 关闭并丢弃缓存句柄（进程退出/重启演练用；F2 恢复流程可复用）。 */
export async function closeStore(pctx) {
  const file = storeFile(pctx);
  const pending = storeCache.get(file);
  if (!pending) return;
  storeCache.delete(file);
  const store = await pending;
  store.close();
}

/* ── 基础工具 ─────────────────────────────────────────────────────── */

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** 规范化 JSON（键递归排序）：请求摘要与 result_hash 的确定性基础。 */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function truncate(text, max = 160) {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function toJsonArr(value, field, opName) {
  if (value === undefined || value === null) return "[]";
  if (Array.isArray(value)) return JSON.stringify(value);
  throw apiError("BAD_REQUEST", `操作 ${opName} 的字段 ${field} 必须是数组`);
}

function reqStr(op, field) {
  const v = op[field];
  if (typeof v !== "string" || !v.trim()) {
    throw apiError("BAD_REQUEST", `操作 ${op.op} 缺少必填字段 ${field}`);
  }
  return v;
}

function optStr(op, field) {
  const v = op[field];
  return typeof v === "string" ? v : "";
}

/**
 * 全局序列作用域：所有业务表的 id 是全局 TEXT PRIMARY KEY（0001 DDL），凡编号
 * 形如 `PREFIX-nnnn`（不内嵌项目编号）的实体必须从全局序列取号，否则第二个项目
 * 首写即与第一个项目撞全局主键（UNIQUE constraint failed）。仅编号内嵌项目编号
 * （EVT-<PRJ>-nnnn）或按 DDL 以 (project_id, …) 为唯一域的序列（fencing）才用
 * 项目作用域。
 */
export const GLOBAL_SEQ_SCOPE = "_global";

/**
 * 事务内分配稳定编号（§6.1：id_sequences，序列只保证单调，允许有空洞）。
 *
 * 外观说明（终审视核，非缺陷）：首个分配值从 2 起（INSERT…VALUES(…,2) 后读取），
 * 1 号永不发放——即首个项目是 PRJ-0002、首个资产是 A-0002。编号的唯一性、
 * 单调性与稳定性不受影响；规范 §6.1 只要求程序分配的稳定 ID，未规定起始值。
 * 保持该历史行为的原因：既有部署/测试已固化 2 起始的编号流，改动会使全部
 * 存量编号与新编号错位（迁移价值为零、回归面大）；1 号事实上成为每个序列的
 * 保留空洞。见 docs/modules/A1.md 偏差 7。
 */
function allocateSeq(db, projectId, kind) {
  db.prepare(
    "INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, ?, 2) ON CONFLICT DO NOTHING",
  ).run(projectId, kind);
  const row = db
    .prepare("SELECT next_val AS n FROM id_sequences WHERE project_id = ? AND kind = ?")
    .get(projectId, kind);
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = ? AND kind = ?").run(
    row.n + 1,
    projectId,
    kind,
  );
  return row.n;
}

function formatSeqId(prefix, n, width = 4) {
  return `${prefix}-${String(n).padStart(width, "0")}`;
}

/** 项目级 commit_seq：事务内取出并推进（§14.1：形成稳定提交顺序）。 */
function allocateCommitSeq(db, projectId) {
  const row = db.prepare("SELECT next_commit_seq AS n FROM projects WHERE id = ?").get(projectId);
  // 防御：分配器绝不能落后于 outbox 的高水位。
  // feed 投影只消费 commit_seq > cursor 的事件，一旦分配器发出去的号 <= cursor，
  // 那些事件就永久投影不到（实测：一次手工回填把 outbox 推到 287822 却没同步
  // projects.next_commit_seq=287797，导致之后 26 个事件全部不可见）。
  const high = db.prepare("SELECT COALESCE(MAX(commit_seq), 0) AS n FROM outbox WHERE project_id = ?")
    .get(projectId).n;
  const next = Math.max(row.n, high + 1);
  db.prepare("UPDATE projects SET next_commit_seq = ? WHERE id = ?").run(next + 1, projectId);
  return next;
}

/** 多态引用存在性定位（§6.2：由 Record Service 校验，返回表名或 null）。 */
function locateRecord(db, projectId, ref) {
  if (typeof ref !== "string" || !ref) return null;
  const m = /^([A-Za-z]+)-\d+$/.exec(ref);
  if (m) {
    const table = PREFIX_TABLES[m[1]];
    if (table) return existsInTable(db, table, ref, projectId) ? { table } : null;
  }
  for (const table of FALLBACK_TABLES) {
    if (existsInTable(db, table, ref, projectId)) return { table };
  }
  return null;
}

function existsInTable(db, table, ref, projectId) {
  if (table === "projects") {
    return Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(ref));
  }
  return Boolean(
    db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND project_id = ?`).get(ref, projectId),
  );
}

/* ── Outbox：业务记录与事件同事务（§2 约束 10 / §13 / §14.1） ───────── */

function makeEventSink() {
  const events = [];
  return {
    events,
    emit(event_type, { subject_ids = [], changed_fields = [], cause_refs = [], payload = {} } = {}) {
      events.push({ event_type, subject_ids, changed_fields, cause_refs, payload });
    },
  };
}

/** 将本次提交的事件写入 outbox：event_id 唯一、commit_seq 事务内分配、event_index 区分。 */
function flushEvents(db, { projectId, actor, commitSeq, causeRef, events, now }) {
  events.forEach((ev, i) => {
    // event_id 形如 EVT-<projectId>-nnnn，编号内嵌项目 → 项目作用域序列即可全局唯一
    const n = allocateSeq(db, projectId, "event");
    db.prepare(
      `INSERT INTO outbox (event_id, project_id, commit_seq, event_index, event_type,
         subject_ids, changed_fields, cause_refs, producer_id, schema_version, payload,
         delivery_status, delivery_attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
    ).run(
      `EVT-${projectId}-${String(n).padStart(6, "0")}`,
      projectId,
      commitSeq,
      i + 1,
      ev.event_type,
      JSON.stringify(ev.subject_ids),
      JSON.stringify(ev.changed_fields),
      JSON.stringify(ev.cause_refs.length ? ev.cause_refs : [causeRef]),
      actor,
      EVENT_SCHEMA_VERSION,
      JSON.stringify(ev.payload),
      now,
    );
  });
}

/* ── 提交操作注册表（后续模块经 registerSubmissionOps 扩展） ────────── */

const opRegistry = new Map();

/**
 * 注册提交操作。ops: [{ name, kind: "append"|"modify", roles: string[], handler(ctx, op) }]
 * - append：不查节点状态版本（§11.3 追加型）；
 * - modify：handler 必须校验 expected_* 版本，不匹配抛 STALE_STATE（§11.3 修改型）；
 * - roles：允许执行该操作的角色（蓝图 §8.2 权限矩阵），越权由引擎拒绝；
 * - handler 必须同步，事务由引擎统一包裹（§5.1）。
 */
export function registerSubmissionOps(owner, ops) {
  if (!Array.isArray(ops)) throw new Error("registerSubmissionOps 需要 ops 数组");
  for (const op of ops) {
    if (!op || typeof op.name !== "string" || !op.name) {
      throw new Error("提交操作缺少 name");
    }
    if (typeof op.handler !== "function") {
      throw new Error(`提交操作 ${op.name} 缺少 handler`);
    }
    if (opRegistry.has(op.name)) {
      throw new Error(`提交操作已注册：${op.name}`);
    }
    opRegistry.set(op.name, {
      owner: owner || "unknown",
      name: op.name,
      kind: op.kind === "modify" ? "modify" : "append",
      roles: Object.freeze([...(Array.isArray(op.roles) ? op.roles : [])]),
      handler: op.handler,
    });
  }
}

export function listSubmissionOps() {
  return [...opRegistry.values()].map(({ name, kind, roles, owner }) => ({ name, kind, roles, owner }));
}

/* ── 操作执行上下文 ───────────────────────────────────────────────── */

function makeOpContext(db, session, submissionId, commitSeq) {
  const sink = makeEventSink();
  const ctx = {
    db,
    projectId: session.project_id,
    actor: session.actor,
    role: session.role,
    submissionId,
    commitSeq,
    now: new Date().toISOString(),
    ids: {}, // local_ref → 正式 ID（§11.1）
    warnings: [],
    events: sink.events,
    emit: sink.emit,
    resolveRef(v) {
      return typeof v === "string" && Object.prototype.hasOwnProperty.call(ctx.ids, v)
        ? ctx.ids[v]
        : v;
    },
    assertExists(ref, field) {
      const hit = locateRecord(db, ctx.projectId, ref);
      if (!hit) {
        throw apiError("INVALID_REFERENCE", `操作引用的对象不存在（${field}）：${ref}`, {
          detail: { field, ref },
          next_requirements: [`先创建被引用对象，或修正 ${field} 引用`],
        });
      }
      return hit;
    },
  };
  return ctx;
}

/* ── 共享写入辅助 ─────────────────────────────────────────────────── */

/** 插入关系边：无通用去重键（§6.3：条件与历史版本不被去重键忽略）。 */
function insertRelation(ctx, { from, to, relation_type, conditions = "", requires_state = "", source = "" }) {
  // R-nnnn 为全局主键编号 → 全局序列（C1 的 R-<PRJ>-nnnn 格式仍走项目作用域）
  const id = formatSeqId("R", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "relation"));
  ctx.db
    .prepare(
      `INSERT INTO relations (id, project_id, from_id, to_id, relation_type, conditions,
         requires_state, source, valid_from_seq, created_at, created_by, created_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.projectId,
      from,
      to,
      relation_type,
      conditions,
      requires_state,
      source,
      ctx.commitSeq,
      ctx.now,
      ctx.actor,
      ctx.commitSeq,
    );
  // 新边事件（§15.5 要求新边事件包含端点信息；蓝图 §6 事件目录表格遗漏，见竣工记录偏差）
  ctx.emit("relation.added", {
    subject_ids: [from, to],
    payload: { relation_id: id, from, to, relation_type, endpoints: { from, to } },
  });
  if (relation_type === "requires") {
    // §9.2：前提变更产生依赖变化事件（执行门槛的关闭由执行侧在动作前重查实现）
    ctx.emit("dependency.changed", {
      subject_ids: [to],
      changed_fields: ["requires"],
      payload: { relation_id: id, from, to, change: "added" },
    });
  }
  return id;
}

/** 判断对象的 evidence_revision 推进（§11.3/§12.1）；confirmed 遇新证据置复核（§12.3/§8.4）。 */
function advanceEvidenceRevision(ctx, { subjectId, subjectTable, reason }) {
  const row = ctx.db
    .prepare(`SELECT * FROM ${subjectTable} WHERE id = ? AND project_id = ?`)
    .get(subjectId, ctx.projectId);
  if (!row) {
    ctx.warnings.push(`证据集变更的目标 ${subjectId} 不再存在，仅记录关系边`);
    return;
  }
  const changed = ["evidence_revision"];
  const sets = ["evidence_revision = ?", "updated_seq = ?"];
  const args = [row.evidence_revision + 1, ctx.commitSeq];
  // 收到新相关证据 → 置 review=pending，保留确认历史（§8.4/§12.3）。
  // 该标记由用户在结果页手动复核后清除（PATCH /vulnerabilities/:id/review），
  // 因此不会像旧版那样永久卡住：有明确的复位路径。
  if (
    subjectTable === "vulnerabilities" &&
    row.status === "confirmed" &&
    row.review === "clear"
  ) {
    sets.push("review = 'pending'");
    changed.push("review");
    ctx.warnings.push(
      `确认状态的对象 ${subjectId} 收到新相关证据（${reason}），置 review=pending，等待复核确认`,
    );
  }
  args.push(subjectId, ctx.projectId);
  ctx.db.prepare(`UPDATE ${subjectTable} SET ${sets.join(", ")} WHERE id = ? AND project_id = ?`).run(...args);
  ctx.emit("evidence_set.revised", {
    subject_ids: [subjectId],
    changed_fields: changed,
    payload: {
      subject_id: subjectId,
      evidence_revision: row.evidence_revision + 1,
      reason,
      review: changed.includes("review") ? "pending" : row.review,
    },
  });
}

/** supports/contradicts 到达判断对象时的证据集成员维护（§6.3/§12.1/§12.3）。 */
function applyEvidenceMembership(ctx, { subjectId, subjectTable, fromId, relation_type }) {
  const stance = relation_type === "supports" ? "supports" : "contradicts";
  const located = locateRecord(ctx.db, ctx.projectId, fromId);
  if (!located) {
    ctx.warnings.push(`无法定位证据成员 ${fromId} 的对象类型，仅记录关系边，不改证据集`);
    return;
  }
  const memberKind = located.table;
  const existing = ctx.db
    .prepare(
      `SELECT * FROM evidence_memberships
        WHERE project_id = ? AND subject_id = ? AND member_kind = ? AND member_id = ?`,
    )
    .get(ctx.projectId, subjectId, memberKind, fromId);
  if (!existing) {
    ctx.db
      .prepare(
        `INSERT INTO evidence_memberships (id, project_id, subject_id, member_kind, member_id,
           stance, status, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        formatSeqId("EM", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "membership")),
        ctx.projectId,
        subjectId,
        memberKind,
        fromId,
        stance,
        ctx.now,
        ctx.actor,
        ctx.commitSeq,
      );
    advanceEvidenceRevision(ctx, {
      subjectId,
      subjectTable,
      reason: `证据成员加入（${fromId} ${stance}）`,
    });
    return;
  }
  if (existing.status !== "active" || existing.stance !== stance) {
    // §6.3：反对关系或条件变化仍算证据集变更（经更新行实现）
    ctx.db
      .prepare("UPDATE evidence_memberships SET stance = ?, status = 'active' WHERE id = ?")
      .run(stance, existing.id);
    advanceEvidenceRevision(ctx, {
      subjectId,
      subjectTable,
      reason: `证据成员变化（${fromId} ${existing.stance}/${existing.status} → ${stance}/active）`,
    });
    return;
  }
  // §12.3：新提交和旧证据完全重复且可确定 → 返回去重结果，不无故触发复核
  ctx.warnings.push(
    `证据成员 ${fromId} 对 ${subjectId} 的 ${stance} 关系已存在，按去重处理，不推进 evidence_revision（§12.3）`,
  );
}

/* ── 内置提交操作（阶段 A；其余模块经 registerSubmissionOps 增补） ──── */

/**
 * 从入口的键名与 facts 里认出「这里提到了某个框架/组件」，用于提示 worker 补建 component。
 *
 * 只在两种明确形态上命中，不做语义猜测：
 *   1. 名字里直接带框架词（Yii / Laravel / ThinkPHP / CodeIgniter / Spring / Django…）；
 *   2. facts 里出现「X framework」「X 应用/框架」，且 X 是已知框架词。
 * 命中返回框架名（原样片段，供提示文案引用），否则返回 null。
 */
const FRAMEWORK_PATTERN = /\b(yii2?|laravel|symfony|codeigniter|thinkphp|django|flask|spring(?:\s*boot)?|express|rails|asp\.net|zend|phalcon|slim|koa|nestjs)\b/i;
const FRAMEWORK_SUFFIX = /(?:^|[\s(（])([A-Za-z][A-Za-z0-9.+#_-]{1,24})\s*(?:framework|框架)/i;

function detectFrameworkHint(canonicalKey, facts) {
  const key = String(canonicalKey ?? "");
  const direct = FRAMEWORK_PATTERN.exec(key);
  if (direct) return direct[1];

  if (!Array.isArray(facts)) return null;
  for (const fact of facts) {
    const value = typeof fact?.value === "string" ? fact.value : "";
    if (!value) continue;
    const byName = FRAMEWORK_PATTERN.exec(value);
    if (byName) return byName[1];
    const bySuffix = FRAMEWORK_SUFFIX.exec(value);
    if (bySuffix) return bySuffix[1];
  }
  return null;
}

function opRegisterAsset(ctx, op) {
  const asset_type = reqStr(op, "asset_type");
  const canonicalization_version = reqStr(op, "canonicalization_version");
  const rawKey = reqStr(op, "canonical_key");
  // 身份规范化在域层完成：任何写入路径都得到同一个产品族身份（v1.6）。
  const canonical_key = normalizeAssetKey(rawKey, asset_type);
  const original_input =
    typeof op.original_input === "string" && op.original_input ? op.original_input : rawKey;
  // 同一提交内允许先用 local_ref 建父节点、再把子节点挂上去（MemWalker 先建产品再挂版本）。
  if (op.facts !== undefined && op.facts !== null && !Array.isArray(op.facts)) {
    throw apiError("BAD_REQUEST", "操作 register_asset 的 facts 必须是数组");
  }
  const parent_asset_id = typeof op.parent_asset_id === "string" && op.parent_asset_id
    ? ctx.resolveRef(op.parent_asset_id)
    : null;
  const parent = parent_asset_id
    ? ctx.db.prepare("SELECT id, asset_type, merged_into FROM assets WHERE id = ? AND project_id = ?").get(parent_asset_id, ctx.projectId)
    : null;
  if (parent_asset_id && !parent) {
    throw apiError("INVALID_REFERENCE", `parent_asset_id 指向的资产不存在：${parent_asset_id}`);
  }
  if (parent?.merged_into) {
    throw apiError("PRECONDITION_INVALID", `父资产 ${parent_asset_id} 已合并到 ${parent.merged_into}`);
  }
  if (!isValidAssetParentType(asset_type, parent?.asset_type ?? null)) {
    throw apiError("BAD_REQUEST", parent
      ? `资产 ${asset_type} 不能挂在 ${parent.asset_type} 下`
      : `资产 ${asset_type} 需要合法的 parent_asset_id`);
  }

  const main = ensureAssetRow(ctx, {
    asset_type, canonicalization_version, canonical_key, original_input, parent_asset_id,
    facts: Array.isArray(op.facts) ? op.facts : [],
    source_note: optStr(op, "source_note"),
  });
  if (op.local_ref) ctx.ids[op.local_ref] = main.id;

  // 指纹落在入口上、框架没独立成节点 → 提一句。
  //
  // 实测差异：PRJ-0008 的资产测绘意图点名了「技术组件」这一层，worker 建出
  // A-0110 "Yii2 framework"；PRJ-0009 的同类意图只写了「主机、产品、入口」，
  // worker 严格照做，把 11 条 Yii2 指纹全塞进 entry 的 facts 里，前端
  // 「技术栈」只读 component 类型，这些指纹就永远显示不出来。
  //
  // 这里只提示、不改类型：入口本身该保留（entry 回答"这里有个入口"），
  // 框架是另一条并列资产。是否补建由 worker 判断。
  if (asset_type === "entry") {
    const hint = detectFrameworkHint(canonical_key, op.facts);
    if (hint) {
      ctx.warnings.push(
        `资产 ${main.id}（entry）的 facts 里提到了「${hint}」——若这是该入口所用的框架/组件，` +
        `请另建一条 asset_type=component 的并列资产（挂同一 product 下）并在那里记指纹；` +
        `界面「技术栈」只读 component 类型，写在 entry 的 facts 里不会显示。`,
      );
    }
  }

  // 版本是产品的属性分支，不是“另一个通达OA”：产品键里带版本时，产品保持族身份，
  // 版本候选作为 version 子节点落库（显式登记 version 时由调用方给 parent）。
  if (asset_type === "product") {
    const { versionKey } = splitProductVersion(rawKey);
    if (versionKey) {
      ensureAssetRow(ctx, {
        asset_type: "version",
        canonicalization_version,
        canonical_key: versionKey,
        original_input: rawKey,
        parent_asset_id: main.id,
      });
    }
  }

  if (op.discovered_from !== undefined && op.discovered_from !== null && op.discovered_from !== "") {
    const src = ctx.resolveRef(op.discovered_from);
    ctx.assertExists(src, "discovered_from");
    insertRelation(ctx, { from: main.id, to: src, relation_type: "discovered_from", source: "submission" });
  }
  return { id: main.id };
}

/** 单行资产落库：唯一身份复用，并把别名和新事实追加到同一节点。 */
function ensureAssetRow(ctx, { asset_type, canonicalization_version, canonical_key, original_input, parent_asset_id, facts = [], source_note = "" }) {
  const candidateId = formatSeqId("A", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "asset"));
  const res = ctx.db
    .prepare(
      `INSERT OR IGNORE INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
         canonical_key, original_input, created_at, created_by, created_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      candidateId,
      ctx.projectId,
      parent_asset_id,
      asset_type,
      canonicalization_version,
      canonical_key,
      original_input,
      ctx.now,
      ctx.actor,
      ctx.commitSeq,
    );
  let assetId = candidateId;
  const first = res.changes === 1;
  let factsAdded = [];
  if (!first) {
    const row = ctx.db
      .prepare(
        `SELECT id, original_input FROM assets WHERE project_id = ? AND COALESCE(parent_asset_id, '') = ?
           AND asset_type = ? AND canonicalization_version = ? AND canonical_key = ? AND merged_into IS NULL`,
      )
      .get(ctx.projectId, parent_asset_id || "", asset_type, canonicalization_version, canonical_key);
    assetId = row.id;
    if (original_input && original_input !== row.original_input) {
      factsAdded.push(appendAssetFact(ctx, assetId, { kind: "alias", value: original_input }));
    }
    ctx.warnings.push(
      `资产身份已存在（${asset_type}/${canonical_key}），归并为同一节点 ${assetId} 并追加本次新事实，不覆盖历史记录`,
    );
  }
  for (const fact of facts) factsAdded.push(appendAssetFact(ctx, assetId, fact));
  factsAdded = factsAdded.filter(Boolean);
  if (first) {
    const candidates = ctx.db
      .prepare(
        `SELECT id, parent_asset_id FROM assets
          WHERE project_id = ? AND asset_type = ? AND canonical_key = ? AND id <> ?
          ORDER BY created_seq LIMIT 5`,
      )
      .all(ctx.projectId, asset_type, canonical_key, assetId);
    if (candidates.length > 0) {
      ctx.warnings.push(
        `同名资产已存在：${candidates.map((row) => row.id).join("、")}；如需复用请改用 parent_asset_id 或关系关联，禁止重复建顶层（本节点保留为独立发现）`,
      );
    }
    if (!parent_asset_id && !["service", "host", "domain"].includes(asset_type)) {
      ctx.warnings.push(
        `资产 ${assetId}（${asset_type}）当前是顶层节点；建议先用 read_asset_tree 找到 host/product 父节点，再用 parent_asset_id 挂接`,
      );
    }
  }
  ctx.emit("asset.discovered", {
    subject_ids: [assetId],
    payload: {
      asset_id: assetId,
      asset_type,
      canonicalization_version,
      canonical_key,
      parent_asset_id: parent_asset_id ?? null,
      first_discovery: first,
      source_note: source_note ?? "",
      facts_added: factsAdded,
    },
  });
  return { id: assetId, first, facts_added: factsAdded };
}

const ASSET_FACT_KINDS = new Set([
  "alias", "attribute", "version", "entry", "stack", "fingerprint", "evidence", "note",
]);

/** Append a non-sensitive asset fact without replacing earlier source values.
 * @param {object} ctx - Active record-service submission context.
 * @param {string} assetId - Existing asset ID in the current project.
 * @param {{kind: string, value: string, source_ref?: string}} fact - Append-only fact and optional existing source ID.
 * @returns {{id: string, kind: string, value: string, source_ref: string|null}|null} Added fact, or null when identical evidence is already recorded.
 */
export function appendAssetFact(ctx, assetId, fact) {
  if (fact === null || typeof fact !== "object" || Array.isArray(fact)) {
    throw apiError("BAD_REQUEST", "资产事实必须是对象");
  }
  const kind = fact.kind;
  const value = fact.value;
  const sourceRef = typeof fact.source_ref === "string" && fact.source_ref !== "" ? ctx.resolveRef(fact.source_ref) : null;
  if (typeof kind !== "string" || !ASSET_FACT_KINDS.has(kind)) {
    throw apiError("BAD_REQUEST", `资产事实类型无效：${String(kind)}`);
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw apiError("BAD_REQUEST", "资产事实 value 必须是非空字符串");
  }
  if (sourceRef) ctx.assertExists(sourceRef, "facts.source_ref");
  const id = formatSeqId("AF", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "asset_fact"));
  const result = ctx.db.prepare(`INSERT OR IGNORE INTO asset_facts
    (id, project_id, asset_id, fact_kind, fact_value, source_ref, created_at, created_by, created_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, ctx.projectId, assetId, kind, value, sourceRef, ctx.now, ctx.actor, ctx.commitSeq);
  return result.changes === 1 ? { id, kind, value, source_ref: sourceRef } : null;
}

function opAppendObservation(ctx, op) {
  const statement = reqStr(op, "statement");
  let captureId = null;
  if (op.capture_id !== undefined && op.capture_id !== null && op.capture_id !== "") {
    captureId = ctx.resolveRef(op.capture_id);
    ctx.assertExists(captureId, "capture_id");
  }
  const anchor =
    op.anchor === undefined || op.anchor === null
      ? "{}"
      : typeof op.anchor === "string"
        ? op.anchor
        : JSON.stringify(op.anchor);
  const id = formatSeqId("O", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "observation"));
  ctx.db
    .prepare(
      `INSERT INTO observations (id, project_id, capture_id, anchor, statement, conditions,
         created_at, created_by, created_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.projectId, captureId, anchor, statement, toJsonArr(op.conditions, "conditions", op.op), ctx.now, ctx.actor, ctx.commitSeq);
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  // 观察不可变、独立保留：追加不等于集合并集（§11.3）；不推进任何 evidence_revision
  ctx.emit("observation.appended", {
    subject_ids: [id],
    payload: { observation_id: id, statement: truncate(statement), capture_id: captureId },
  });
  return { id };
}

function opProposeHypothesis(ctx, op) {
  const statement = reqStr(op, "statement");
  const id = formatSeqId("H", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "hypothesis"));
  ctx.db
    .prepare(
      `INSERT INTO hypotheses (id, project_id, statement, conditions, status, created_at,
         created_by, created_seq, updated_seq, state_version, claim_revision, evidence_revision, assessment_epoch)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, 1, 1, 1, 1)`,
    )
    .run(id, ctx.projectId, statement, toJsonArr(op.conditions, "conditions", op.op), ctx.now, ctx.actor, ctx.commitSeq, ctx.commitSeq);
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  ctx.emit("hypothesis.proposed", {
    subject_ids: [id],
    payload: { hypothesis_id: id, statement: truncate(statement), status: "open" },
  });
  return { id };
}

const VULN_SEVERITY_RANK = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 });

/** 提取漏洞位置中的规范化端点路径，用于同项目重复漏洞归并。 */
function normalizeVulnLocationPath(location) {
  const raw = String(location ?? "").trim();
  if (!raw) return "";
  const urlMatch = /https?:\/\/[^\s"'<>（()，,；;]+/i.exec(raw);
  if (urlMatch) {
    try {
      const p = new URL(urlMatch[0]).pathname.replace(/\/+$/, "").toLowerCase();
      return p || "/";
    } catch { /* fall through */ }
  }
  const pathMatch = /(\/[A-Za-z0-9._~/%-]+)/.exec(raw);
  if (pathMatch) {
    return pathMatch[1].replace(/\/+$/, "").toLowerCase() || "/";
  }
  return raw.toLowerCase();
}

/** 把中英文漏洞类别归并到同一根因族，避免同一端点因措辞不同重复入库。 */
function classifyVulnFamily(category) {
  const text = String(category ?? "").trim().toLowerCase();
  if (!text) return "";
  if (/sql\s*注|sqli|sql_injection|盲注|任意\s*sql/.test(text)) return "sqli";
  if (/会话固定|session[\s_-]*fixation/.test(text)) return "session_fixation";
  if (/用户名枚举|user[\s_-]*enum/.test(text)) return "user_enum";
  if (/路径遍历|目录穿越|path[\s_-]*traversal/.test(text)) return "path_traversal";
  if (/任意文件写|文件上传|file[\s_-]*(write|upload)/.test(text)) return "file_write";
  if (/越权赋值|权限提升|提权|priv[\s_-]*esc/.test(text)) return "priv_esc";
  if (/水平越权|纵向越权|idor/.test(text)) return "idor";
  if (/未授权访问|broken[\s_-]*access[\s_-]*control|unauth/.test(text)) return "unauth_access";
  if (/命令执行|代码执行|\brce\b/.test(text)) return "rce";
  if (/\bxss\b|跨站脚本/.test(text)) return "xss";
  if (/\bssrf\b|服务端请求伪造/.test(text)) return "ssrf";
  return text;
}

function opReportVulnerability(ctx, op) {
  // ARTEX 语义：worker 上报即确认。worker 只有真实触发并拿到可复现证据才允许上报
  // （提示词硬约束），因此这里直接写 confirmed/clear，不再经过独立复核角色。
  const category = reqStr(op, "category");
  // 无复核语义下这是唯一的准入闸门：拒绝「none/空」这类没有实质内容的上报，
  // 否则占位记录会以 confirmed 身份污染漏洞台账。
  const PLACEHOLDER = /^(none|null|n\/a|无|未知|unknown)$/i;
  if (PLACEHOLDER.test(category.trim())) {
    throw apiError("BAD_REQUEST", `category 是占位符（"${category}"），不是真实漏洞类别；没有把握就不要上报`);
  }
  const impact = optStr(op, "impact");
  if (impact && PLACEHOLDER.test(impact.trim())) {
    throw apiError("BAD_REQUEST", `impact 是占位符（"${impact}"）；必须写清匿名/低权限能实际拿到什么数据或权限`);
  }
  let assetId = null;
  if (op.asset_id !== undefined && op.asset_id !== null && op.asset_id !== "") {
    assetId = ctx.resolveRef(op.asset_id);
    const hit = ctx.assertExists(assetId, "asset_id");
    if (hit.table !== "assets") {
      throw apiError("INVALID_REFERENCE", `asset_id 引用的不是资产：${assetId}`);
    }
  }
  const location = optStr(op, "location");
  const SEVERITIES = ["critical", "high", "medium", "low"];
  const rawSeverity = optStr(op, "severity");
  const severity = rawSeverity && SEVERITIES.includes(rawSeverity) ? rawSeverity : "medium";

  // 同项目根因去重：同一规范化端点路径 + 同一漏洞族复用已有记录，
  // 并把 local_ref 绑定到已有 V-ID，使本批提交的 supports 证据自动挂到原漏洞，避免并行 worker 刷出多条重复漏洞。
  // 缺少具体 location 路径时不做跨端点合并，避免把同一域名下不同漏洞误合并。
  const normPath = normalizeVulnLocationPath(location);
  const family = classifyVulnFamily(category);
  const matched = normPath
    ? ctx.db
      .prepare(
        `SELECT id, asset_id, location, category, impact, conditions, severity
           FROM vulnerabilities
          WHERE project_id = ? AND status != 'falsified'
          ORDER BY created_seq ASC`,
      )
      .all(ctx.projectId)
      .find((row) => {
        if (classifyVulnFamily(row.category) !== family) return false;
        const existingPath = normalizeVulnLocationPath(row.location);
        return Boolean(existingPath) && existingPath === normPath;
      })
    : undefined;
  if (matched) {
    let mergedConditions = [];
    try {
      const prev = JSON.parse(matched.conditions || "[]");
      if (Array.isArray(prev)) mergedConditions = [...prev];
    } catch { mergedConditions = []; }
    const incomingConditions = Array.isArray(op.conditions) ? op.conditions : [];
    for (const item of incomingConditions) {
      if (typeof item === "string" && item.trim() && !mergedConditions.includes(item)) {
        mergedConditions.push(item);
      }
    }
    const nextSeverity = (VULN_SEVERITY_RANK[severity] ?? 2) > (VULN_SEVERITY_RANK[matched.severity] ?? 2)
      ? severity
      : matched.severity;
    const nextImpact = impact && impact.length > String(matched.impact ?? "").length ? impact : matched.impact;
    ctx.db
      .prepare(
        `UPDATE vulnerabilities
            SET severity = ?, impact = ?, conditions = ?, updated_seq = ?, state_version = state_version + 1
          WHERE id = ? AND project_id = ?`,
      )
      .run(nextSeverity, nextImpact, JSON.stringify(mergedConditions), ctx.commitSeq, matched.id, ctx.projectId);
    if (op.local_ref) ctx.ids[op.local_ref] = matched.id;
    return { id: matched.id, deduplicated: true, matched_vulnerability_id: matched.id };
  }

  const id = formatSeqId("V", allocateSeq(ctx.db, GLOBAL_SEQ_SCOPE, "vulnerability"));
  // confirmed_version：确认时就把「凭什么判定这个版本」钉在记录里。
  // 旧实现只在 applyJudgement(confirm) 里写，而该动作在生产路径从未被调用，
  // 导致所有漏洞的确认版本恒为空——用户看不出漏洞是在哪个版本上确认的。
  // 这里与 judgements.mjs 的 JSON 形状保持一致（对象），读取端无需分支。
  const confirmedVersionNote = optStr(op, "confirmed_version");
  ctx.db
    .prepare(
      `INSERT INTO vulnerabilities (id, project_id, asset_id, location, category, status, review,
         impact, conditions, confirmed_version, severity, created_at, created_by, created_seq, updated_seq, state_version,
         claim_revision, evidence_revision, assessment_epoch)
       VALUES (?, ?, ?, ?, ?, 'confirmed', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1)`,
    )
    .run(
      id,
      ctx.projectId,
      assetId,
      location,
      category,
      impact,
      toJsonArr(op.conditions, "conditions", op.op),
      confirmedVersionNote
        ? JSON.stringify({ note: confirmedVersionNote, confirmed_at: ctx.now, confirmed_by: ctx.actor })
        : null,
      severity,
      ctx.now,
      ctx.actor,
      ctx.commitSeq,
      ctx.commitSeq,
    );
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  ctx.emit("vulnerability.state_changed", {
    subject_ids: [id],
    changed_fields: ["status", "review"],
    payload: { vulnerability_id: id, from: null, to: "confirmed", category, location, confirmed_by: ctx.actor },
  });
  return { id };
}

function opAddRelation(ctx, op) {
  const type = reqStr(op, "type");
  if (!RELATION_TYPES.includes(type)) {
    throw apiError("BAD_REQUEST", `关系类型不在 §9.1/§7.3 目录：${type}`, {
      detail: { allowed: RELATION_TYPES },
    });
  }
  const from = ctx.resolveRef(reqStr(op, "from"));
  const to = ctx.resolveRef(reqStr(op, "to"));
  ctx.assertExists(from, "from");
  const toHit = ctx.assertExists(to, "to");
  const conditions =
    typeof op.conditions === "string" ? op.conditions : JSON.stringify(op.conditions ?? "");
  const id = insertRelation(ctx, {
    from,
    to,
    relation_type: type,
    conditions,
    requires_state: optStr(op, "requires_state"),
    source: optStr(op, "source"),
  });
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  if ((type === "supports" || type === "contradicts") && JUDGEMENT_TABLES.has(toHit.table)) {
    applyEvidenceMembership(ctx, { subjectId: to, subjectTable: toHit.table, fromId: from, relation_type: type });
  }
  return { id };
}

function opRetractRelation(ctx, op) {
  // §11.3 修改型：关系撤回检查期望版本；关系行无 state_version，以创建边界
  // valid_from_seq 作为该边的可校验版本（竣工记录中说明该映射）
  const id = ctx.resolveRef(reqStr(op, "id"));
  const row = ctx.db
    .prepare("SELECT * FROM relations WHERE id = ? AND project_id = ?")
    .get(id, ctx.projectId);
  if (!row) {
    throw apiError("INVALID_REFERENCE", `关系不存在：${id}`);
  }
  if (row.retracted_at) {
    throw apiError("PRECONDITION_INVALID", `关系已撤回：${id}`);
  }
  const expected = op.expected_valid_from_seq;
  if (typeof expected !== "number" || !Number.isInteger(expected)) {
    throw apiError("BAD_REQUEST", "操作 retract_relation 需要整数字段 expected_valid_from_seq（§11.3）");
  }
  if (row.valid_from_seq !== expected) {
    throw apiError("STALE_STATE", `关系 ${id} 的创建边界已变化，拒绝撤回（§11.3）`, {
      detail: { current_valid_from_seq: row.valid_from_seq, expected_valid_from_seq: expected },
      next_requirements: [`以 expected_valid_from_seq=${row.valid_from_seq} 重试`],
    });
  }
  ctx.db.prepare("UPDATE relations SET retracted_at = ? WHERE id = ?").run(ctx.now, id);
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  if (row.relation_type === "requires") {
    ctx.emit("dependency.changed", {
      subject_ids: [row.to_id],
      changed_fields: ["requires"],
      payload: { relation_id: id, from: row.from_id, to: row.to_id, change: "retracted" },
    });
  }
  if (
    (row.relation_type === "supports" || row.relation_type === "contradicts") &&
    JUDGEMENT_TABLES.has(locateRecord(ctx.db, ctx.projectId, row.to_id)?.table || "")
  ) {
    // §12.1：证据撤回推进 evidence_revision
    const membership = ctx.db
      .prepare(
        `SELECT id FROM evidence_memberships WHERE project_id = ? AND subject_id = ? AND member_id = ?`,
      )
      .get(ctx.projectId, row.to_id, row.from_id);
    if (membership) {
      ctx.db
        .prepare("UPDATE evidence_memberships SET status = 'withdrawn' WHERE id = ?")
        .run(membership.id);
    }
    advanceEvidenceRevision(ctx, {
      subjectId: row.to_id,
      subjectTable: locateRecord(ctx.db, ctx.projectId, row.to_id).table,
      reason: `证据成员撤回（${row.from_id} ${row.relation_type}）`,
    });
  }
  return { id };
}

function opReviseHypothesis(ctx, op) {
  // §11.3 修改型：判断内容修改检查 expected_state_version；更改核心判断推进 claim_revision
  const id = ctx.resolveRef(reqStr(op, "id"));
  const row = ctx.db
    .prepare("SELECT * FROM hypotheses WHERE id = ? AND project_id = ?")
    .get(id, ctx.projectId);
  if (!row) {
    throw apiError("INVALID_REFERENCE", `假设不存在：${id}`);
  }
  const expected = op.expected_state_version;
  if (typeof expected !== "number" || !Number.isInteger(expected)) {
    throw apiError("BAD_REQUEST", "操作 revise_hypothesis 需要整数字段 expected_state_version（§11.3）");
  }
  if (row.state_version !== expected) {
    throw apiError("STALE_STATE", `假设 ${id} 的 state_version 已变化，拒绝修改（§11.3）`, {
      detail: { current_state_version: row.state_version, expected_state_version: expected },
      next_requirements: [`以 expected_state_version=${row.state_version} 重试`],
    });
  }
  const hasStatement = typeof op.statement === "string" && op.statement.trim();
  const hasConditions = op.conditions !== undefined;
  if (!hasStatement && !hasConditions) {
    throw apiError("BAD_REQUEST", "操作 revise_hypothesis 至少提供 statement 或 conditions 之一");
  }
  const changedFields = [];
  if (hasStatement) changedFields.push("statement");
  if (hasConditions) changedFields.push("conditions");
  changedFields.push("claim_revision", "state_version");
  ctx.db
    .prepare(
      `UPDATE hypotheses SET statement = ?, conditions = ?, state_version = ?, claim_revision = ?,
         updated_seq = ? WHERE id = ? AND project_id = ?`,
    )
    .run(
      hasStatement ? op.statement : row.statement,
      hasConditions ? toJsonArr(op.conditions, "conditions", op.op) : row.conditions,
      row.state_version + 1,
      row.claim_revision + 1,
      ctx.commitSeq,
      id,
      ctx.projectId,
    );
  if (op.local_ref) ctx.ids[op.local_ref] = id;
  // 事件目录：hypothesis.proposed 覆盖「Hypothesis 建立/修订」（蓝图 §6）
  ctx.emit("hypothesis.proposed", {
    subject_ids: [id],
    changed_fields: changedFields,
    payload: {
      hypothesis_id: id,
      revised: true,
      claim_revision: row.claim_revision + 1,
      statement: truncate(hasStatement ? op.statement : row.statement),
    },
  });
  return { id };
}

registerSubmissionOps("A1/record-service", [
  { name: "register_asset", kind: "append", roles: ["worker"], handler: opRegisterAsset },
  { name: "append_observation", kind: "append", roles: ["worker"], handler: opAppendObservation },
  { name: "propose_hypothesis", kind: "append", roles: ["worker"], handler: opProposeHypothesis },
  { name: "report_vulnerability", kind: "append", roles: ["worker"], handler: opReportVulnerability },
  { name: "add_relation", kind: "append", roles: ["worker"], handler: opAddRelation },
  { name: "retract_relation", kind: "modify", roles: ["worker"], handler: opRetractRelation },
  { name: "revise_hypothesis", kind: "modify", roles: ["worker"], handler: opReviseHypothesis },
]);

/* ── 统一提交信封（§11.1/§11.3） ──────────────────────────────────── */

const SUBMISSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORMAL_ID_RE = /^[A-Z]{1,4}-\d+$/;

function validateEnvelopeShape(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw apiError("BAD_REQUEST", "提交信封必须是 JSON 对象");
  }
  for (const forbidden of ["project_id", "actor", "role"]) {
    if (forbidden in envelope) {
      throw apiError("BAD_REQUEST", `信封不得携带 ${forbidden}：由服务端会话决定，不信任模型自报（§11.1）`);
    }
  }
  if (typeof envelope.submission_id !== "string" || !SUBMISSION_ID_RE.test(envelope.submission_id)) {
    throw apiError("BAD_REQUEST", "submission_id 必须是 1..128 位的 [A-Za-z0-9._:-] 编号（首字符为字母或数字）");
  }
  if (
    envelope.attempt_id !== undefined &&
    envelope.attempt_id !== null &&
    (typeof envelope.attempt_id !== "string" || !SUBMISSION_ID_RE.test(envelope.attempt_id))
  ) {
    throw apiError("BAD_REQUEST", "attempt_id 必须是与 submission_id 同形的编号");
  }
  if (!Array.isArray(envelope.operations)) {
    throw apiError("BAD_REQUEST", "operations 必须是数组");
  }
  const seenRefs = new Set();
  for (const op of envelope.operations) {
    if (!op || typeof op !== "object" || typeof op.op !== "string" || !op.op) {
      throw apiError("BAD_REQUEST", "每个操作必须是含 op 字符段的对象");
    }
    if (op.local_ref !== undefined && op.local_ref !== null) {
      if (typeof op.local_ref !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(op.local_ref)) {
        throw apiError("BAD_REQUEST", `local_ref 格式非法：${op.local_ref}`);
      }
      if (FORMAL_ID_RE.test(op.local_ref)) {
        throw apiError("BAD_REQUEST", `local_ref 不得使用正式编号形态（${op.local_ref}），避免与持久 ID 混淆`);
      }
      if (seenRefs.has(op.local_ref)) {
        throw apiError("BAD_REQUEST", `local_ref 在同一提交内重复：${op.local_ref}`);
      }
      seenRefs.add(op.local_ref);
    }
  }
}

function precheckOps(session, envelope) {
  for (const op of envelope.operations) {
    const def = opRegistry.get(op.op);
    if (!def) {
      throw apiError("BAD_REQUEST", `未知操作：${op.op}`, {
        detail: { registered: [...opRegistry.keys()] },
      });
    }
    if (!def.roles.includes(session.role)) {
      throw apiError("TRUST_DENIED", `会话角色 ${session.role}（actor=${session.actor}）无权执行操作 ${op.op}（蓝图 §8.2 权限矩阵）`, {
        detail: { op: op.op, allowed_roles: def.roles },
      });
    }
  }
  // ARTEX report_finding 的 evidence 必填语义（本模型的对等物）：漏洞上报必须
  // 同批携带观察作为证据（程序自动生成 supports 关系绑定）。无证据的漏洞
  // 上报一律拒绝——这是无复核模式下唯一可靠的机械防伪闸门。
  const hasVuln = envelope.operations.some((op) => op.op === "report_vulnerability");
  if (hasVuln) {
    const hasObs = envelope.operations.some((op) => op.op === "append_observation");
    if (!hasObs) {
      throw apiError("BAD_REQUEST", "漏洞上报必须同批携带 append_observation 作为证据（PoC/请求/响应摘要）；无证据不上报", {
        detail: { rule: "vulnerability_requires_evidence" },
        next_requirements: ["先在同批提交里用 append_observation 写清触发步骤与响应证据，再报 report_vulnerability"],
      });
    }
  }
}

/**
 * 幂等统一提交（§11.1/§11.3/§13/§14.1）：
 * 同一 (project_id, submitter_id, submission_id) + 相同请求摘要 → 原回执；
 * 同 ID 不同内容 → IDEMPOTENCY_KEY_REUSED（不覆盖原提交）。
 * 业务记录、submissions 回执与 Outbox 事件在同一 runSerial 事务内提交；
 * 逻辑依赖组全部成功或全部失败（§11.3）。
 */
export async function submit(pctx, { session, envelope }) {
  const store = await getStore(pctx);
  validateEnvelopeShape(envelope);
  const requestDigest = sha256Hex(
    canonicalJson({
      submission_id: envelope.submission_id,
      attempt_id: envelope.attempt_id ?? null,
      operations: envelope.operations,
    }),
  );
  // 预检操作与角色：失败快速返回，不进入事务、不消耗 commit_seq
  precheckOps(session, envelope);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(session.project_id);
    if (!project) {
      throw apiError("NOT_FOUND", `会话绑定的项目不存在：${session.project_id}`);
    }
    const dup = db
      .prepare("SELECT * FROM submissions WHERE project_id = ? AND submitter_id = ? AND id = ?")
      .get(session.project_id, session.actor, envelope.submission_id);
    if (dup) {
      if (dup.request_digest === requestDigest) {
        return JSON.parse(dup.receipt); // 原回执原样返回（§11.1：同摘要返回原回执）
      }
      throw apiError("IDEMPOTENCY_KEY_REUSED", `submission_id ${envelope.submission_id} 已用于不同内容，拒绝覆盖原提交（§11.1）`, {
        receipt: { submission_id: dup.id, commit_seq: dup.commit_seq, result_hash: dup.result_hash },
        next_requirements: ["重试原内容必须原样重发同一提交；不同内容必须使用新的 submission_id"],
      });
    }
    let attempt = null;
    if (envelope.attempt_id != null) {
      attempt = db
        .prepare("SELECT id, intent_id FROM attempts WHERE project_id = ? AND id = ?")
        .get(session.project_id, envelope.attempt_id);
      if (!attempt) {
        throw apiError("INVALID_REFERENCE", `attempt_id 不存在：${envelope.attempt_id}`, {
          next_requirements: ["先创建执行尝试（POST /attempts），或去掉 attempt_id"],
        });
      }
    }
    // §16.4：用户停止禁止的是新派发；已产生证据的保存不因项目 paused/stopped 被拒
    const commitSeq = allocateCommitSeq(db, session.project_id);
    const ctx = makeOpContext(db, session, envelope.submission_id, commitSeq);
    const accepted = [];
    for (const op of envelope.operations) {
      const def = opRegistry.get(op.op);
      const out = def.handler(ctx, op);
      accepted.push({ op: op.op, local_ref: op.local_ref ?? null, id: (out && out.id) || null });
    }
    const receipt = {
      submission_id: envelope.submission_id,
      commit_seq: commitSeq,
      ids: ctx.ids,
      accepted_operations: accepted,
      warnings: ctx.warnings,
      result_hash: null,
    };
    receipt.result_hash = sha256Hex(
      canonicalJson({
        submission_id: receipt.submission_id,
        commit_seq: receipt.commit_seq,
        ids: receipt.ids,
        accepted_operations: receipt.accepted_operations,
      }),
    );
    // 任务链：Worker 提交产生的每条事件都带上 attempt/intent 引用，主群卡片
    // 才能从「阶段交付」直接回到任务；历史提交（attempt=null）不回溯补挂。
    if (attempt) {
      for (const event of ctx.events) {
        event.subject_ids = [...new Set([...(event.subject_ids ?? []), attempt.id, attempt.intent_id])];
        if (event.payload && typeof event.payload === "object") {
          if (event.payload.intent_id === undefined) event.payload.intent_id = attempt.intent_id;
          if (event.payload.role === undefined && typeof session.role === "string") event.payload.role = session.role;
          if (event.payload.actor_id === undefined) event.payload.actor_id = session.actor;
        }
      }
    }
    flushEvents(db, {
      projectId: session.project_id,
      actor: session.actor,
      commitSeq,
      causeRef: envelope.submission_id,
      events: ctx.events,
      now: ctx.now,
    });
    // 自动标记受影响的分支摘要为 stale（§十三：新内容写入后由程序触发，不在每条写入时重写摘要）
    const staleTriggerTypes = new Set([
      "observation.appended", "hypothesis.proposed", "hypothesis.revised",
      "vulnerability.state_changed", "fact.recorded",
    ]);
    const hasStaleTrigger = ctx.events.some((e) => staleTriggerTypes.has(e.event_type));
    if (hasStaleTrigger) {
      db.prepare(
        `UPDATE branch_summaries SET refresh_status = 'stale', updated_at = ?
         WHERE project_id = ? AND refresh_status = 'current'`,
      ).run(ctx.now, session.project_id);
    }
    db.prepare(
      `INSERT INTO submissions (id, project_id, submitter_id, request_digest, receipt, commit_seq,
         status, accepted_operations, warnings, result_hash, created_at, attempt_id)
       VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?)`,
    ).run(
      envelope.submission_id,
      session.project_id,
      session.actor,
      requestDigest,
      JSON.stringify(receipt),
      commitSeq,
      JSON.stringify(accepted),
      JSON.stringify(ctx.warnings),
      receipt.result_hash,
      ctx.now,
      attempt?.id ?? null,
    );
    return receipt;
  });
}

/* ── 项目与范围（§16.4/§17） ──────────────────────────────────────── */

/**
 * 统一解析项目目标与补充说明（阶段 1：task 优先；task 为空回退 description；
 * 均为空时显式标记 goal_missing=true，不混用、不静默伪造默认目标）。
 */
export function resolveProjectGoal(row) {
  const task = typeof row?.task === "string" ? row.task.trim() : "";
  const description = typeof row?.description === "string" ? row.description.trim() : "";
  if (task) {
    return {
      task,
      description,
      goal: task,
      goal_source: "task",
      goal_missing: false,
      goal_note: null,
    };
  }
  if (description) {
    return {
      task: "",
      description,
      goal: description,
      goal_source: "description_fallback",
      goal_missing: false,
      goal_note: "task 字段为空，回退使用项目 description 作为有效探索目标",
    };
  }
  return {
    task: "",
    description: "",
    goal: "",
    goal_source: "missing",
    goal_missing: true,
    goal_note: "项目 task 与 description 均为空，探索目标缺失（goal_missing=true），不得假定固定默认目标",
  };
}

function projectView(row) {
  const goalInfo = resolveProjectGoal(row);
  let resourcePolicy = {};
  try {
    resourcePolicy = row.resource_policy ? JSON.parse(row.resource_policy) : {};
  } catch {
    resourcePolicy = {};
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    task: row.task ?? "",
    goal: goalInfo.goal,
    goal_source: goalInfo.goal_source,
    goal_missing: goalInfo.goal_missing,
    goal_note: goalInfo.goal_note,
    status: row.status,
    archived_at: row.archived_at ?? null,
    archived_from_status: row.archived_from_status ?? null,
    current_scope_revision: row.current_scope_revision,
    resource_policy: resourcePolicy,
    created_at: row.created_at,
    created_by: row.created_by,
    created_seq: row.created_seq,
    updated_seq: row.updated_seq,
    state_version: row.state_version,
  };
}

/**
 * 组装单项目的统一项目上下文（Planner / Orchestrator / Worker / Verifier 共用口径）：
 * 含主目标（task/description/goal/goal_source/goal_missing）、当前范围版本（allow/deny/pending）
 * 与资源限制（resource_policy）。
 */
export function buildProjectContext(db, projectId) {
  const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
  if (!project) {
    throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
  }
  const goalInfo = resolveProjectGoal(project);
  const scopeRow = project.current_scope_revision
    ? db
        .prepare("SELECT * FROM scope_revisions WHERE project_id = ? AND id = ?")
        .get(projectId, project.current_scope_revision)
    : null;
  let scopeRules = null;
  if (scopeRow) {
    try {
      scopeRules = JSON.parse(scopeRow.rules);
    } catch {
      scopeRules = { allow: [], deny: [], pending: [] };
    }
  }
  let resourcePolicy = {};
  try {
    resourcePolicy = project.resource_policy ? JSON.parse(project.resource_policy) : {};
  } catch {
    resourcePolicy = {};
  }
  return {
    project_id: project.id,
    name: project.name,
    status: project.status,
    state_version: project.state_version,
    task: goalInfo.task,
    description: goalInfo.description,
    goal: goalInfo.goal,
    goal_source: goalInfo.goal_source,
    goal_missing: goalInfo.goal_missing,
    goal_note: goalInfo.goal_note,
    scope: scopeRow
      ? {
          configured: true,
          scope_revision_id: scopeRow.id,
          revision: scopeRow.revision,
          rules: scopeRules,
          summary: scopeRow.summary || "",
          created_at: scopeRow.created_at,
        }
      : {
          configured: false,
          scope_revision_id: null,
          revision: null,
          rules: null,
          summary: "",
          note: "尚未配置任何范围版本；缺少目标范围时不得默认任意目标均可操作（§17）",
        },
    resource_policy: resourcePolicy,
  };
}

export async function getProjectContext(pctx, projectId) {
  const store = await getStore(pctx);
  return buildProjectContext(store.db, projectId);
}

export async function listProjects(pctx) {
  const store = await getStore(pctx);
  return {
    projects: store.db
      .prepare("SELECT * FROM projects ORDER BY created_at, rowid")
      .all()
      .map(projectView),
  };
}

export async function getProjectDetail(pctx, projectId) {
  const store = await getStore(pctx);
  const db = store.db;
  const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
  if (!project) {
    throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
  }
  const scope = project.current_scope_revision
    ? db.prepare("SELECT * FROM scope_revisions WHERE id = ?").get(project.current_scope_revision)
    : null;
  const counts = {};
  for (const [key, table] of [
    ["assets", "assets"],
    ["observations", "observations"],
    ["hypotheses", "hypotheses"],
    ["vulnerabilities", "vulnerabilities"],
    ["submissions", "submissions"],
  ]) {
    counts[key] = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE project_id = ?`).get(projectId).c;
  }
  counts.outbox_pending = db
    .prepare("SELECT COUNT(*) AS c FROM outbox WHERE project_id = ? AND delivery_status = 'pending'")
    .get(projectId).c;
  return {
    project: projectView(project),
    scope: scope ? scopeView(scope) : null,
    counts,
  };
}

function scopeView(row) {
  return {
    id: row.id,
    project_id: row.project_id,
    revision: row.revision,
    rules: JSON.parse(row.rules),
    summary: row.summary,
    created_at: row.created_at,
    created_by: row.created_by,
    created_seq: row.created_seq,
  };
}

function validateScopeRules(rules) {
  if (rules === undefined || rules === null) return { allow: [], deny: [], pending: [] };
  if (typeof rules !== "object" || Array.isArray(rules)) {
    throw apiError("BAD_REQUEST", "scope rules 必须是 { allow, deny, pending } 对象（§17）");
  }
  const out = { allow: [], deny: [], pending: [] };
  for (const key of ["allow", "deny", "pending"]) {
    const v = rules[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) {
      throw apiError("BAD_REQUEST", `scope rules.${key} 必须是数组（§17）`);
    }
    for (const entry of v) {
      if (typeof entry !== "string" && (entry === null || typeof entry !== "object")) {
        throw apiError("BAD_REQUEST", `scope rules.${key} 的成员必须是字符串或对象`);
      }
    }
    out[key] = v;
  }
  return out;
}

function insertScopeRevision(db, { projectId, revision, rules, summary, actor, commitSeq, now, sink }) {
  // SR-nnnn 为全局主键编号 → 全局序列
  const id = formatSeqId("SR", allocateSeq(db, GLOBAL_SEQ_SCOPE, "scope_revision"));
  db.prepare(
    `INSERT INTO scope_revisions (id, project_id, revision, rules, summary, created_at, created_by, created_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, projectId, revision, JSON.stringify(rules), summary || "", now, actor, commitSeq);
  db.prepare("UPDATE projects SET current_scope_revision = ?, updated_seq = ? WHERE id = ?").run(
    id,
    commitSeq,
    projectId,
  );
  sink.emit("scope.revised", {
    subject_ids: [projectId],
    payload: { scope_revision_id: id, revision, summary: summary || "" },
  });
  return { id, revision, rules };
}

/** 创建项目（§16.4：active 起步；运行状态与探索进展分开）。可选携带初始范围版本（§17）。 */
export async function createProject(pctx, { actor, name, description = "", task = "", scopeRules = null, requirement = null, requestId = null }) {
  if (typeof name !== "string" || !name.trim() || name.length > 200) {
    throw apiError("BAD_REQUEST", "项目 name 必填（1..200 字符）");
  }
  const rules = scopeRules == null ? null : validateScopeRules(scopeRules);
  // v1.2 建项四字段：目标/范围/交付分别保存；老调用只给 task/description 时仍可建项。
  const requirementGoal = typeof requirement?.goal === "string" && requirement.goal.trim() !== ""
    ? requirement.goal.trim()
    : (typeof task === "string" ? task : "");
  const requirementScope = typeof requirement?.scope === "string" ? requirement.scope.trim() : "";
  const requirementDeliverables = typeof requirement?.deliverables === "string" ? requirement.deliverables.trim() : "";
  const hasRequirement = requirementGoal !== "" || requirementScope !== "" || requirementDeliverables !== "";
  // 显式给了 scopeRules 就用它；否则从「范围与约束」（退化到目标）里的目标文本生成
  // allow 规则。否则用户在建项时写清范围、程序却判为未授权，Worker 无法执行。
  const effectiveScopeRules = rules ?? (() => {
    const targets = extractScopeTargets(requirementScope || requirementGoal);
    return targets.length > 0 ? { allow: targets, deny: [], pending: [] } : null;
  })();
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const requestKey = typeof requestId === "string" && requestId.trim() !== "" ? requestId.trim() : null;
    if (requestKey) {
      const receipt = db.prepare("SELECT project_id FROM project_create_receipts WHERE request_id = ?").get(requestKey);
      if (receipt) {
        const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(receipt.project_id);
        if (existing) {
          return {
            project: projectView(existing),
            scope: null,
            requirement: db.prepare("SELECT * FROM requirement_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1")
              .get(existing.id) ?? null,
            idempotent: true,
          };
        }
      }
    }
    const projectId = formatSeqId("PRJ", allocateSeq(db, GLOBAL_SEQ_SCOPE, "project"));
    const now = new Date().toISOString();
    // 项目创建本身消耗首个 commit_seq（created_seq=1，next_commit_seq 推进到 2）
    db.prepare(
      `INSERT INTO projects (id, name, description, task, status, current_scope_revision, resource_policy,
         next_commit_seq, created_at, created_by, created_seq, updated_seq, state_version)
       VALUES (?, ?, ?, ?, 'active', NULL, ?, 2, ?, ?, 1, 0, 1)`,
    // 默认并发 8（上限仍是 16）：此前写 '{}'，各处回退值不一致（调度器 1 / 驱动器 1），
    // 表现为"新建项目只有一个 worker 在跑"，与设置页显示的默认预期不符。
    ).run(projectId, name, description || "", requirementGoal, JSON.stringify({ max_active_attempts: DEFAULT_MAX_ACTIVE_ATTEMPTS }), now, actor);
    const sink = makeEventSink();
    let scope = null;
    if (effectiveScopeRules) {
      const created = insertScopeRevision(db, {
        projectId,
        revision: "1",
        rules: effectiveScopeRules,
        summary: rules ? "初始范围版本" : "从建项范围文本自动提取",
        actor,
        commitSeq: 1,
        now,
        sink,
      });
      flushEvents(db, { projectId, actor, commitSeq: 1, causeRef: `project:${projectId}`, events: sink.events, now });
      scope = scopeView(db.prepare("SELECT * FROM scope_revisions WHERE id = ?").get(created.id));
    }
    // 需求版本与项目同事务落库（created_seq 同为 1）；Worker 上下文引用此编号。
    const requirementRow = hasRequirement
      ? insertRequirementVersion(db, {
        projectId,
        goal: requirementGoal,
        scope: requirementScope,
        deliverables: requirementDeliverables,
        note: "建项需求",
        actor,
        commitSeq: 1,
        now,
      })
      : null;
    // 建项四字段同时落成首条用户消息：需求就是用户第一次交代，必须直接触发协调/规划，
    // 不能要求用户再补发一条（否则建项与开工之间断裂）。幂等重试走上方 receipt 分支。
    if (hasRequirement) {
      const content = [
        requirementGoal ? `目标：${requirementGoal}` : "",
        requirementScope ? `范围与约束：${requirementScope}` : "",
        requirementDeliverables ? `交付与验收：${requirementDeliverables}` : "",
      ].filter(Boolean).join("\n");
      const messageId = `MSG-${projectId}-${String(allocateSeq(db, projectId, "message")).padStart(4, "0")}`;
      db.prepare(
        `INSERT INTO messages (id, project_id, direction, content, status, reply_to, source_decision_id,
           created_at, created_by, created_seq)
         VALUES (?, ?, 'user', ?, 'received', NULL, NULL, ?, ?, 2)`,
      ).run(messageId, projectId, content, now, actor);
      db.prepare("UPDATE projects SET next_commit_seq = 3 WHERE id = ?").run(projectId);
      const messageSink = makeEventSink();
      messageSink.emit("message.received", {
        subject_ids: [messageId],
        changed_fields: ["status", "review"],
        payload: { message_id: messageId, direction: "user", source: "project_create" },
      });
      flushEvents(db, {
        projectId, actor, commitSeq: 2, causeRef: `project:${projectId}`,
        events: messageSink.events, now,
      });
    }
    const project = projectView(db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId));
    if (requirementRow) project.requirement_version_id = requirementRow.id;
    if (requestKey) {
      db.prepare("INSERT OR IGNORE INTO project_create_receipts (request_id, project_id, created_at) VALUES (?, ?, ?)")
        .run(requestKey, projectId, now);
    }
    return { project, scope, requirement: requirementRow, idempotent: false };
  });
}

/**
 * 删除项目：清空该项目在所有持久表中的记录、消费回执/消息链接、进程内会话与
 * projects/<id>/ 文件目录（M3 删除接口；「删除干净」由程序保证，不靠 UI）。
 * 删除是不可逆操作；调用方必须显式确认（路由层校验 confirm）。
 */
export async function deleteProject(pctx, { projectId, actor }) {
  if (typeof projectId !== "string" || !projectId.trim()) {
    throw apiError("BAD_REQUEST", "缺少 projectId");
  }
  const store = await getStore(pctx);

  // 阶段一（只读快速事务）：摸清表结构与外键图谱，不删任何行。
  //
  // 过去这里把全项目 ~15 万行删除放进单个同步事务，事件循环被整体堵死——
  // 实测删 PRJ-0009（3.4 万 feed 卡片 + 2.2 万采集 + 2.7 万工具调用）时
  // HTTP 完全无响应、CPU 70% 烧 1 小时未完成，进程只能 kill -9 才能救回。
  // 现在改为分批删除：每批一个独立小事务，批间 setImmediate 让出事件循环，
  // 删除期间界面与调度器照常可用。
  const plan = await store.runSerial((db) => {
    const project = db.prepare("SELECT id, name, status FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    const tables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    const byName = new Map(tables.map(({ name }) => [name, db.prepare(`PRAGMA table_info(${name})`).all()]));
    const hasProjectId = (name) => (byName.get(name) ?? []).some((col) => col.name === "project_id");
    const fks = [];
    for (const { name: child } of tables) {
      for (const fk of db.prepare(`PRAGMA foreign_key_list(${child})`).all()) {
        // fk.table = 父表；fk.from = 子表列；fk.to = 父表列
        fks.push({ child, column: fk.from, parent: fk.table, parentColumn: fk.to });
      }
    }
    // child(无 project_id) → parent(项目内表)（如 feed_read_positions → project_channels）。
    const indirect = fks.filter((fk) =>
      fk.child !== "projects" && !hasProjectId(fk.child) &&
      (fk.parent === "projects" || hasProjectId(fk.parent)));
    // 深层子表先删（最多 8 层，防御异常图谱）。
    const orderedIndirect = [];
    const seen = new Set();
    const walk = (fk, depth) => {
      if (depth > 8) return;
      const key = `${fk.child}:${fk.column}`;
      if (seen.has(key)) return;
      for (const deeper of indirect) {
        if (deeper.parent === fk.child) walk(deeper, depth + 1);
      }
      seen.add(key);
      orderedIndirect.push(fk);
    };
    for (const fk of indirect) walk(fk, 0);
    const direct = tables
      .map(({ name }) => name)
      .filter((name) => name !== "projects" && name !== "schema_version" && hasProjectId(name));
    const withoutRowid = new Set(
      tables
        .filter(({ sql }) => typeof sql === "string" && /WITHOUT\s+ROWID/i.test(sql))
        .map(({ name }) => name),
    );
    return { project, orderedIndirect, direct, withoutRowid };
  });

  const counts = {};
  const CHUNK = 5000;
  const breathe = () => new Promise((resolve) => setImmediate(resolve));
  // 每批独立事务并关闭该事务的外键即时校验（删除顺序由图谱排序保证：子表先于父表，
  // projects 最后）。跨批无法再用 defer_foreign_keys，只能逐事务关闭。
  const chunkedDelete = async (sql, label) => {
    let total = 0;
    while (true) {
      const changed = await store.runSerial(
        (db) => db.prepare(sql).run(projectId).changes,
        { rebuildsReferencedTable: true },
      );
      total += changed;
      if (changed < CHUNK) break;
      await breathe();
    }
    if (total) counts[label] = (counts[label] || 0) + total;
  };

  for (const fk of plan.orderedIndirect) {
    if (plan.withoutRowid.has(fk.child)) {
      // 无 rowid 的表无法按 rowid 分批：退回整表单事务删除（此类表极少且行数小）。
      await store.runSerial((db) => {
        const childCols = db.prepare(`PRAGMA table_info(${fk.child})`).all().map((col) => col.name);
        const parentCols = db.prepare(`PRAGMA table_info(${fk.parent})`).all().map((col) => col.name);
        if (!childCols.includes(fk.column) || !parentCols.includes(fk.parentColumn)) return;
        const res = db.prepare(
          `DELETE FROM ${fk.child}
            WHERE ${fk.column} IN (SELECT ${fk.parentColumn} FROM ${fk.parent} WHERE project_id = ?)`,
        ).run(projectId);
        if (res.changes) counts[fk.child] = (counts[fk.child] || 0) + res.changes;
      }, { rebuildsReferencedTable: true });
      continue;
    }
    await chunkedDelete(
      `DELETE FROM ${fk.child} WHERE rowid IN (
         SELECT ${fk.child}.rowid FROM ${fk.child}
          WHERE ${fk.column} IN (SELECT ${fk.parentColumn} FROM ${fk.parent} WHERE project_id = ?)
          LIMIT ${CHUNK})`,
      fk.child,
    );
  }
  for (const table of plan.direct) {
    if (plan.withoutRowid.has(table)) {
      await store.runSerial((db) => {
        const res = db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
        if (res.changes) counts[table] = (counts[table] || 0) + res.changes;
      }, { rebuildsReferencedTable: true });
      continue;
    }
    await chunkedDelete(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE project_id = ? LIMIT ${CHUNK})`,
      table,
    );
  }
  // projects 行最后删（所有子表已清空）。
  const result = await store.runSerial((db) => {
    const project = db.prepare("SELECT id, name, status FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    const del = db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    counts.projects = del.changes;
    return { project, counts };
  }, { rebuildsReferencedTable: true });
  const sessions_revoked = revokeSessionsForProject(projectId);
  let files_removed = false;
  let file_error = null;
  try {
    await rm(join(pctx.dataDir, "projects", projectId), { recursive: true, force: true });
    files_removed = true;
  } catch (error) {
    file_error = String(error?.message ?? error);
  }
  return {
    deleted_project_id: projectId,
    deleted_project_name: result.project.name,
    deleted: result.counts,
    sessions_revoked,
    files_removed,
    file_error,
    actor,
  };
}

/**
 * 合并语义重复的资产（v1.5）：保留 target，source 记 merged_into 并迁移子节点。
 * 不删除任何 ID/观察/关系；source→target 写 equivalent_to 供审计。
 */
export async function mergeAssets(pctx, { projectId, targetId, sourceIds, actor = "user" } = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "合并资产需要 projectId");
  if (typeof targetId !== "string" || !targetId) throw apiError("BAD_REQUEST", "合并资产需要 targetId");
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) throw apiError("BAD_REQUEST", "合并资产需要 sourceIds 数组");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const target = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, targetId);
    if (!target) throw apiError("INVALID_REFERENCE", `目标资产不存在：${targetId}`);
    if (target.merged_into) throw apiError("PRECONDITION_INVALID", `目标资产已被合并到 ${target.merged_into}`);
    const sources = [...new Set(sourceIds.map(String))].filter((id) => id !== targetId);
    for (const id of sources) {
      const row = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, id);
      if (!row) throw apiError("INVALID_REFERENCE", `待合并资产不存在：${id}`);
      if (row.merged_into) throw apiError("PRECONDITION_INVALID", `资产 ${id} 已被合并到 ${row.merged_into}`);
      const sameFamily = row.asset_type === target.asset_type
        || (["host", "service"].includes(row.asset_type) && ["host", "service"].includes(target.asset_type))
        || (["component", "technology"].includes(row.asset_type) && ["component", "technology"].includes(target.asset_type));
      if (!sameFamily) {
        throw apiError("BAD_REQUEST", `不能合并不同类型资产：${row.asset_type} → ${target.asset_type}`);
      }
      const children = db.prepare(`SELECT id, asset_type FROM assets
        WHERE project_id = ? AND parent_asset_id = ? AND merged_into IS NULL`).all(projectId, id);
      const invalidChild = children.find((child) => !isValidAssetParentType(child.asset_type, target.asset_type));
      if (invalidChild) {
        throw apiError("PRECONDITION_INVALID", `合并会使子资产 ${invalidChild.id}（${invalidChild.asset_type}）无法挂在目标节点下`);
      }
    }
    // 防止把 target 的祖先合并进 target（会形成环）。
    const ancestors = new Set();
    let cursor = target;
    while (cursor.parent_asset_id) {
      if (ancestors.has(cursor.parent_asset_id)) break;
      ancestors.add(cursor.parent_asset_id);
      cursor = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, cursor.parent_asset_id);
      if (!cursor) break;
    }
    const cyclic = sources.find((id) => ancestors.has(id));
    if (cyclic) throw apiError("PRECONDITION_INVALID", `资产 ${cyclic} 是目标节点的祖先，不能合并（会形成环）`);

    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    let reparented = 0;
    const sink = makeEventSink();
    for (const id of sources) {
      const moved = db.prepare(
        "UPDATE assets SET parent_asset_id = ? WHERE project_id = ? AND parent_asset_id = ? AND merged_into IS NULL",
      ).run(targetId, projectId, id).changes;
      reparented += moved;
      db.prepare("UPDATE assets SET merged_into = ? WHERE project_id = ? AND id = ?").run(targetId, projectId, id);
      const existing = db.prepare(
        `SELECT 1 FROM relations WHERE project_id = ? AND from_id = ? AND to_id = ?
           AND relation_type = 'equivalent_to' AND retracted_at IS NULL`,
      ).get(projectId, id, targetId);
      if (!existing) {
        db.prepare(
          `INSERT INTO relations (id, project_id, from_id, to_id, relation_type, conditions,
             requires_state, source, valid_from_seq, retracted_at, created_at, created_by, created_seq)
           VALUES (?, ?, ?, ?, 'equivalent_to', '', '', 'asset_merge', ?, NULL, ?, ?, ?)`,
        ).run(formatSeqId("R", allocateSeq(db, GLOBAL_SEQ_SCOPE, "relation")), projectId, id, targetId, commitSeq, now, actor, commitSeq);
      }
    }
    sink.emit("resource_state.changed", {
      subject_ids: [targetId, ...sources],
      changed_fields: ["merged_into"],
      payload: { kind: "assets_merged", target_id: targetId, source_ids: sources, reparented },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `asset:${targetId}`, events: sink.events, now });
    return { target_id: targetId, merged: sources, reparented, commit_seq: commitSeq };
  });
}

/**
 * 调整资产层级/类型（v1.5 分类纠偏）：把历史资产挂到正确父节点、
 * 把 technology 归为 component、把版本/入口改成对应类型。禁止成环。
 */
export async function updateAsset(pctx, { projectId, assetId, parentAssetId, assetType, actor = "user" } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, assetId);
    if (!row) throw apiError("INVALID_REFERENCE", `资产不存在：${assetId}`);
    if (row.merged_into) throw apiError("PRECONDITION_INVALID", `资产 ${assetId} 已合并到 ${row.merged_into}`);
    const nextType = typeof assetType === "string" && assetType.trim() ? assetType.trim() : row.asset_type;
    const nextParent = parentAssetId === undefined ? row.parent_asset_id : (parentAssetId ? String(parentAssetId) : null);
    if (nextParent === assetId) throw apiError("PRECONDITION_INVALID", "资产不能以自身为父节点");
    let parent = null;
    if (nextParent) {
      parent = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, nextParent);
      if (!parent) throw apiError("INVALID_REFERENCE", `父资产不存在：${nextParent}`);
      if (parent.merged_into) throw apiError("PRECONDITION_INVALID", `父资产 ${nextParent} 已合并`);
      let cursor = parent;
      while (cursor && cursor.parent_asset_id) {
        if (cursor.parent_asset_id === assetId) throw apiError("PRECONDITION_INVALID", "调整父节点会形成环");
        cursor = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, cursor.parent_asset_id);
      }
    }
    if (!isValidAssetParentType(nextType, parent?.asset_type ?? null)) {
      throw apiError("BAD_REQUEST", parent
        ? `资产 ${nextType} 不能挂在 ${parent.asset_type} 下`
        : `资产 ${nextType} 需要合法的 parent_asset_id`);
    }
    const duplicate = db.prepare(`SELECT id FROM assets WHERE project_id = ? AND id <> ?
      AND COALESCE(parent_asset_id, '') = COALESCE(?, '') AND asset_type = ?
      AND canonicalization_version = ? AND canonical_key = ? AND merged_into IS NULL`)
      .get(projectId, assetId, nextParent, nextType, row.canonicalization_version, row.canonical_key);
    if (duplicate) {
      throw apiError("PRECONDITION_INVALID", `同一父节点下已存在资产 ${duplicate.id}；请保留该节点并通过合并操作归并历史编号`);
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare("UPDATE assets SET parent_asset_id = ?, asset_type = ? WHERE project_id = ? AND id = ?")
      .run(nextParent, nextType, projectId, assetId);
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [assetId, ...(nextParent ? [nextParent] : [])],
      changed_fields: ["parent_asset_id", "asset_type"],
      payload: { kind: "asset_updated", asset_id: assetId, parent_asset_id: nextParent, asset_type: nextType },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `asset:${assetId}`, events: sink.events, now });
    return { asset: { ...db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, assetId) }, commit_seq: commitSeq };
  });
}

/** 项目生命周期（§16.4）：active/waiting_for_change/paused/stopped；可选 expected_state_version（§11.3 修改型语义）。 */
export async function updateProjectLifecycle(pctx, { projectId, actor, action, expectedStateVersion }) {
  const transition = LIFECYCLE_TRANSITIONS[action];
  if (!transition) {
    throw apiError("BAD_REQUEST", `未知生命周期动作：${action}（允许：pause / wait / resume / stop）`);
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    if (!project) {
      throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    }
    if (expectedStateVersion !== undefined && expectedStateVersion !== null) {
      if (typeof expectedStateVersion !== "number" || !Number.isInteger(expectedStateVersion)) {
        throw apiError("BAD_REQUEST", "expected_state_version 必须是整数");
      }
      if (project.state_version !== expectedStateVersion) {
        throw apiError("STALE_STATE", `项目 ${projectId} 的 state_version 已变化，拒绝生命周期变更（§11.3）`, {
          detail: { current_state_version: project.state_version, expected_state_version: expectedStateVersion },
          next_requirements: [`以 expected_state_version=${project.state_version} 重试`],
        });
      }
    }
    if (!transition.from.includes(project.status)) {
      throw apiError("PRECONDITION_INVALID", `项目状态 ${project.status} 不允许执行 ${action}（→ ${transition.to}）`, {
        detail: { current_status: project.status, action, target: transition.to },
        next_requirements: [`合法迁移：${Object.entries(LIFECYCLE_TRANSITIONS)
          .map(([a, t]) => `${a}: ${t.from.join("|")} → ${t.to}`)
          .join("；")}`],
      });
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare("UPDATE projects SET status = ?, state_version = ?, updated_seq = ? WHERE id = ?").run(
      transition.to,
      project.state_version + 1,
      commitSeq,
      projectId,
    );
    // 事件映射说明：生命周期影响全部资源可用性，以 resource_state.changed 承载（蓝图 §6 目录；竣工记录有说明）
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["status", "review"],
      payload: { kind: "project_lifecycle", from: project.status, to: transition.to, action },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    const updated = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    return { project: projectView(updated), commit_seq: commitSeq };
  });
}

/* ── 归档（v1.3）：停稳后可归档；取消归档恢复到归档前状态 ─────────── */

/** 项目改名（M01）：标题/侧栏/结果页共用同一 projects.name，改后即时一致。 */
export async function renameProject(pctx, { projectId, actor = "user", name }) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 200) {
    throw apiError("BAD_REQUEST", "项目名称必填（1..200 字符）");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    const nextName = name.trim();
    if (nextName === project.name) return { project: projectView(project), idempotent: true };
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare("UPDATE projects SET name = ?, updated_seq = ?, state_version = state_version + 1 WHERE id = ?")
      .run(nextName, commitSeq, projectId);
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["name"],
      payload: { kind: "project_renamed", from: project.name, to: nextName },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    return { project: projectView(db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId)), commit_seq: commitSeq };
  });
}

/** 归档项目：要求 paused/stopped（运行中的停止与取消由运行层先完成）。 */
export async function archiveProject(pctx, { projectId, actor = "user" }) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    if (project.archived_at) {
      return { project: projectView(project), idempotent: true };
    }
    if (project.status !== "paused" && project.status !== "stopped") {
      throw apiError("PRECONDITION_INVALID", `项目状态 ${project.status} 不能归档：请先停止（→ stopped）再归档`, {
        detail: { current_status: project.status },
        next_requirements: ["先执行 stop，确认运行已收尾，再归档"],
      });
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE projects SET archived_at = ?, archived_from_status = ?, updated_seq = ?,
         state_version = state_version + 1 WHERE id = ?`,
    ).run(now, project.status, commitSeq, projectId);
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["archived_at"],
      payload: { kind: "project_archived", from: project.status, archived_at: now },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    return { project: projectView(db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId)), commit_seq: commitSeq };
  });
}

/** 取消归档：恢复归档前状态（缺省 paused，避免直接重新开始派发）。 */
export async function unarchiveProject(pctx, { projectId, actor = "user" }) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    if (!project.archived_at) {
      return { project: projectView(project), idempotent: true };
    }
    const restore = project.archived_from_status === "paused" ? "paused" : "stopped";
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE projects SET archived_at = NULL, archived_from_status = NULL, status = ?,
         updated_seq = ?, state_version = state_version + 1 WHERE id = ?`,
    ).run(restore, commitSeq, projectId);
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["archived_at", "status"],
      payload: { kind: "project_unarchived", to: restore },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    return { project: projectView(db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId)), commit_seq: commitSeq };
  });
}

/**
 * 重试清理项目文件目录（删除流程在数据库删除之后清理文件；失败可单独重试）。
 * 项目行可能已经不存在，因此只按 projectId 处理目录。
 */
export async function purgeProjectFiles(pctx, { projectId }) {
  if (typeof projectId !== "string" || !projectId.trim()) {
    throw apiError("BAD_REQUEST", "缺少 projectId");
  }
  try {
    await rm(join(pctx.dataDir, "projects", projectId), { recursive: true, force: true });
    return { project_id: projectId, files_removed: true, file_error: null };
  } catch (error) {
    return { project_id: projectId, files_removed: false, file_error: String(error?.message ?? error) };
  }
}

/** 新范围版本（§17：版本化配置，区分允许/拒绝/待判断；立即生效于新动作的判定属 C2）。 */
export async function createScopeRevision(pctx, { projectId, actor, rules, summary = "" }) {
  const normalized = validateScopeRules(rules);
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    if (!project) {
      throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    }
    const revisionNum =
      db.prepare("SELECT COUNT(*) AS c FROM scope_revisions WHERE project_id = ?").get(projectId).c + 1;
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    const sink = makeEventSink();
    const scope = insertScopeRevision(db, {
      projectId,
      revision: String(revisionNum),
      rules: normalized,
      summary,
      actor,
      commitSeq,
      now,
      sink,
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    const row = db.prepare("SELECT * FROM scope_revisions WHERE id = ?").get(scope.id);
    return { scope_revision: scopeView(row), commit_seq: commitSeq };
  });
}

/** 用户直连的范围闸门开关（ARTEX 拦截规则同构：内置强制以数据行表达，用户可停用；审计不受影响）。 */
export async function setProjectScopeEnforcement(pctx, { projectId, actor, enabled }) {
  if (typeof enabled !== "boolean") {
    throw apiError("BAD_REQUEST", "scopeEnforcement 必须是布尔值");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT resource_policy FROM projects WHERE id = ?").get(projectId);
    if (!project) {
      throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    }
    const policy = project.resource_policy ? JSON.parse(project.resource_policy) : {};
    const previous = policy.scope_enforcement !== false;
    if (previous === enabled) {
      return { project_id: projectId, scope_enforcement: enabled, previous, changed: false };
    }
    if (enabled) {
      delete policy.scope_enforcement;
    } else {
      policy.scope_enforcement = false;
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["resource_policy.scope_enforcement"],
      payload: { kind: "scope_enforcement_set", scope_enforcement: enabled, previous, source: "user" },
    });
    db.prepare("UPDATE projects SET resource_policy = ? WHERE id = ?").run(JSON.stringify(policy), projectId);
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    return { project_id: projectId, scope_enforcement: enabled, previous, changed: true };
  });
}

/** 用户直连的执行并发上限修订（与编排 set_execution_limits 同一落点，供设置界面使用）。 */
export async function setProjectExecutionLimits(pctx, { projectId, actor, maxActiveAttempts }) {
  if (!Number.isInteger(maxActiveAttempts) || maxActiveAttempts < 1 || maxActiveAttempts > MAX_ACTIVE_ATTEMPTS_LIMIT) {
    throw apiError("BAD_REQUEST", `并发执行上限必须是 1–${MAX_ACTIVE_ATTEMPTS_LIMIT} 的整数`);
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT resource_policy FROM projects WHERE id = ?").get(projectId);
    if (!project) {
      throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
    }
    const policy = project.resource_policy ? JSON.parse(project.resource_policy) : {};
    const previous = Number.isInteger(policy.max_active_attempts) ? policy.max_active_attempts : null;
    if (previous === maxActiveAttempts) {
      return { project_id: projectId, max_active_attempts: maxActiveAttempts, previous, changed: false };
    }
    policy.max_active_attempts = maxActiveAttempts;
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    const sink = makeEventSink();
    sink.emit("resource_state.changed", {
      subject_ids: [projectId],
      changed_fields: ["resource_policy.max_active_attempts"],
      payload: { kind: "execution_limits_set", max_active_attempts: maxActiveAttempts, previous, source: "user" },
    });
    db.prepare("UPDATE projects SET resource_policy = ? WHERE id = ?").run(JSON.stringify(policy), projectId);
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `project:${projectId}`, events: sink.events, now });
    return { project_id: projectId, max_active_attempts: maxActiveAttempts, previous, changed: true };
  });
}

/**
 * 人工复核复位：把已确认漏洞的 review 标回 clear（或显式标为 pending/disputed）。
 *
 * 背景：新增证据会把 confirmed+clear 打回 pending（§8.4/§12.3 的「有新料就重看」），
 * 但本系统没有任何复核角色——用户明确要求不要复核 agent——所以必须留一个
 * 人工出口，否则漏洞会永久停在 pending、从「已确认」结果列表里消失。
 *
 * 只动 review，不动 status/evidence_revision/confirmed_version：
 * 复核是对「当前证据是否仍支持该结论」的表态，不改变漏洞本身是否成立。
 */
/** 新建项目与未显式配置时的默认并发上限；硬上限 16 不变。 */
export const DEFAULT_MAX_ACTIVE_ATTEMPTS = 8
export const MAX_ACTIVE_ATTEMPTS_LIMIT = 16

/** 复核态取值与 judgements.mjs 的 REVIEW_STATUSES 保持一致（内联避免循环依赖）。 */
const REVIEW_VALUES = ["clear", "pending", "disputed"];

/**
 * 处置状态（lifecycle）取值：与 ARTEX findings 的 9 档对齐。
 * 与 status（是否成立）/ review（是否复核过）三者正交，互不覆盖。
 */
export const LIFECYCLE_VALUES = Object.freeze([
  "pending", "in_progress", "confirmed", "resolved", "fixed",
  "false_positive", "ignored", "duplicate", "risk_accepted",
]);

/**
 * 人工复核复位：改 review（clear / pending / disputed），不动 lifecycle。
 * 只允许已确认漏洞——未确认的漏洞谈不上「复核通过」。
 */
export async function setVulnerabilityReview(pctx, { projectId, vulnerabilityId, review, actor, note = "" }) {
  if (typeof projectId !== "string" || !projectId) throw apiError("BAD_REQUEST", "缺少 project");
  if (!REVIEW_VALUES.includes(review)) {
    throw apiError("BAD_REQUEST", `review 只能是 ${REVIEW_VALUES.join(" / ")}`);
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db
      .prepare("SELECT id, status, review, state_version FROM vulnerabilities WHERE project_id = ? AND id = ?")
      .get(projectId, vulnerabilityId);
    if (!row) throw apiError("NOT_FOUND", `漏洞不存在：${vulnerabilityId}`);
    if (row.status !== "confirmed") {
      throw apiError("PRECONDITION_INVALID", `漏洞 ${vulnerabilityId} 状态为 ${row.status}，只有已确认漏洞需要复核`, {
        detail: { status: row.status },
      });
    }
    if (row.review === review) {
      return { vulnerability_id: vulnerabilityId, review, previous: row.review, changed: false };
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE vulnerabilities
          SET review = ?, updated_seq = ?, state_version = state_version + 1
        WHERE project_id = ? AND id = ?`,
    ).run(review, commitSeq, projectId, vulnerabilityId);

    const sink = makeEventSink();
    sink.emit("vulnerability.state_changed", {
      subject_ids: [vulnerabilityId],
      changed_fields: ["review"],
      payload: {
        vulnerability_id: vulnerabilityId,
        review_from: row.review,
        review_to: review,
        reviewed_by: actor,
        note,
      },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `vulnerability:${vulnerabilityId}`, events: sink.events, now });
    return { vulnerability_id: vulnerabilityId, review, previous: row.review, changed: true };
  });
}

/**
 * 处置状态变更：改 lifecycle（待处理 / 处理中 / 已确认 / 已处理 / 已修复 /
 * 误报 / 忽略 / 重复 / 风险接受），不动 status 与 review。
 *
 * 与「复核」分开的理由：复核回答「结论是否还站得住」，处置回答「这件事故障
 * 打算怎么收场」。把两者挤进同一个下拉，会出现「标了已修复、复核态仍待复核」
 * 这类自相矛盾的组合，而实际它们本来就该各自演进。
 * 任何状态的漏洞都可以被处置（包括 suspected —— 可以先标成「忽略」）。
 */
export async function setVulnerabilityLifecycle(pctx, { projectId, vulnerabilityId, lifecycle, actor, note = "" }) {
  if (typeof projectId !== "string" || !projectId) throw apiError("BAD_REQUEST", "缺少 project");
  if (!LIFECYCLE_VALUES.includes(lifecycle)) {
    throw apiError("BAD_REQUEST", `lifecycle 只能是 ${LIFECYCLE_VALUES.join(" / ")}`);
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db
      .prepare("SELECT id, status, review, lifecycle, state_version FROM vulnerabilities WHERE project_id = ? AND id = ?")
      .get(projectId, vulnerabilityId);
    if (!row) throw apiError("NOT_FOUND", `漏洞不存在：${vulnerabilityId}`);
    if (row.lifecycle === lifecycle) {
      return { vulnerability_id: vulnerabilityId, lifecycle, previous: row.lifecycle, changed: false };
    }
    const commitSeq = allocateCommitSeq(db, projectId);
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE vulnerabilities
          SET lifecycle = ?, updated_seq = ?, state_version = state_version + 1
        WHERE project_id = ? AND id = ?`,
    ).run(lifecycle, commitSeq, projectId, vulnerabilityId);

    const sink = makeEventSink();
    sink.emit("vulnerability.state_changed", {
      subject_ids: [vulnerabilityId],
      changed_fields: ["lifecycle"],
      payload: {
        vulnerability_id: vulnerabilityId,
        lifecycle_from: row.lifecycle,
        lifecycle_to: lifecycle,
        status: row.status,
        review: row.review,
        actor,
        note,
      },
    });
    flushEvents(db, { projectId, actor, commitSeq, causeRef: `vulnerability:${vulnerabilityId}`, events: sink.events, now });
    return { vulnerability_id: vulnerabilityId, lifecycle, previous: row.lifecycle, changed: true };
  });
}

/** 当前范围与历史（§17：缺少目标范围不得默认任意目标可操作——以 configured=false 显式表达）。 */
export async function getProjectScope(pctx, projectId) {
  const store = await getStore(pctx);
  const db = store.db;
  const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
  if (!project) {
    throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
  }
  const history = db
    .prepare("SELECT * FROM scope_revisions WHERE project_id = ? ORDER BY CAST(revision AS INTEGER), rowid")
    .all(projectId)
    .map(scopeView);
  const current = project.current_scope_revision
    ? history.find((s) => s.id === project.current_scope_revision) || null
    : null;
  return {
    project_id: projectId,
    current,
    history,
    configured: Boolean(current),
    note: current
      ? null
      : "尚未配置任何范围版本；缺少目标范围时不得默认任意目标均可操作（§17）",
  };
}
